/**
 * Netlify Function v2: On-Demand Real-Time Convertible Bond Refresh
 * Endpoint: GET /.netlify/functions/refresh
 * Zero external npm dependencies — uses Node.js 22 built-in fetch().
 *
 * Fetches in parallel (~2-3s total):
 * 1. Full-market quotes + main net inflow + underlying stock change% (Eastmoney push2 w/ Sina+Tencent fallback)
 * 2. Jisilu redeem_list (redemption trigger days, remaining scale, convert date, maturity)
 * 3. Jisilu adjust_list (downward-revision trigger days, trigger price, cooling days, PB)
 * 4. Eastmoney RPT_BOND_CB_LIST (credit rating, listing date, convert date fallback)
 * 5. Eastmoney KZZ announcements (latest 100 notices with event/risk classification)
 */

const BASE_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
  Accept: "application/json, text/plain, */*",
  "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
};

const ANNOUNCEMENT_RULES = [
  ["强赎公告", "high", ["提前赎回", "实施赎回", "停止交易", "最后交易日", "强赎"]],
  ["预计强赎", "high", ["预计触发赎回", "可能满足赎回", "预计满足赎回", "赎回条件提示"]],
  ["信用/退市风险", "high", ["退市风险", "终止上市", "债务逾期", "立案", "评级下调", "违约", "冻结", "破产", "重整"]],
  ["不下修提示", "medium", ["不向下修正", "暂不修正"]],
  ["下修动议", "opportunity", ["向下修正转股价格", "提议向下修正", "修正转股价格"]],
  ["大股东减持", "medium", ["减持可转", "持有可转", "减持公司可转", "配售可转", "变动达10%"]],
  ["异动/风险提示", "medium", ["异常波动", "风险提示", "严重异常波动", "交易风险"]],
  ["回售/到期", "medium", ["回售", "到期兑付", "付息公告"]],
  ["暂不强赎", "info", ["不行使", "不提前赎回"]],
];

const LOW_RATINGS = new Set([
  "A-", "BBB+", "BBB", "BBB-", "BB+", "BB", "BB-", "B+", "B", "B-", "CCC", "CC", "C", "D",
]);

const CN_NUM = { 五: 5, 十: 10, 十五: 15, 二十: 20, 二十五: 25, 三十: 30 };

// Soft 15s in-memory cache per warm function instance to prevent accidental double-click spam
let lastCache = { ts: 0, payload: null };

function nowBeijing() {
  const d = new Date(Date.now() + 8 * 3600 * 1000);
  const iso = d.toISOString();
  return {
    date: iso.slice(0, 10),
    datetime: `${iso.slice(0, 10)} ${iso.slice(11, 19)}`,
  };
}

function toFloat(v) {
  if (v === null || v === undefined || v === "" || v === "-" || v === "member") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function toInt(v, fb = 0) {
  const n = toFloat(v);
  return n === null ? fb : Math.trunc(n);
}

function stripHtml(s) {
  if (!s) return "";
  return String(s).replace(/<br\s*\/?>/gi, " ").replace(/<[^>]+>/g, "").trim();
}

function daysFromToday(dateStr, todayStr) {
  if (!dateStr || dateStr.length < 10) return null;
  const t1 = Date.parse(`${dateStr.slice(0, 10)}T00:00:00Z`);
  const t0 = Date.parse(`${todayStr}T00:00:00Z`);
  if (Number.isNaN(t1) || Number.isNaN(t0)) return null;
  return Math.round((t1 - t0) / 86400000);
}

function parseAdjustClause(tc) {
  if (!tc) return [15, 30];
  let win = 30;
  let need = 15;
  const mw = tc.match(/连续\s*(\d+|三十|二十|十五|十)\s*个?交易日/);
  if (mw) win = /^\d+$/.test(mw[1]) ? Number(mw[1]) : (CN_NUM[mw[1]] || 30);
  const mn = tc.match(/至少有?\s*(\d+|二十五|二十|十五|十|五)\s*个?交易日/);
  if (mn) need = /^\d+$/.test(mn[1]) ? Number(mn[1]) : (CN_NUM[mn[1]] || 15);
  return [need, win];
}

function classifyAnnouncement(title) {
  const tags = [];
  const rank = { info: 0, opportunity: 1, medium: 2, high: 3 };
  let best = "info";
  for (const [tag, lvl, kws] of ANNOUNCEMENT_RULES) {
    if (kws.some((k) => title.includes(k))) {
      tags.push(tag);
      if (rank[lvl] > rank[best]) best = lvl;
    }
  }
  if (!tags.length) {
    tags.push(/转股|可转债|转债/.test(title) ? "转债常规" : "正股动态");
  }
  return [tags, best];
}

async function fetchJson(url, opts = {}, timeoutMs = 8000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      ...opts,
      headers: { ...BASE_HEADERS, ...(opts.headers || {}) },
      signal: ctrl.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const txt = (await res.text()).replace(/^\uFEFF/, "");
    return JSON.parse(txt);
  } finally {
    clearTimeout(timer);
  }
}

async function fetchTextGBK(url, extraHeaders = {}, timeoutMs = 7000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: { ...BASE_HEADERS, ...extraHeaders },
      signal: ctrl.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const buf = await res.arrayBuffer();
    return new TextDecoder("gbk", { fatal: false }).decode(buf);
  } finally {
    clearTimeout(timer);
  }
}

// 1. Realtime Quotes (Race Eastmoney push2 + Sina in parallel; merge partial EM inflow if needed)
async function fetchEastmoneyPush2() {
  const fields =
    "f2,f3,f5,f6,f8,f12,f13,f14,f20,f62,f184,f227,f229,f230,f232,f234,f235,f236,f237";
  const hosts = ["push2.eastmoney.com", "82.push2.eastmoney.com"];
  const deadline = Date.now() + 6500;
  let lastErr = "";
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const fetchEmPage = async (pn, host) => {
    const left = deadline - Date.now();
    if (left < 700) return null;
    try {
      return await fetchJson(
        `https://${host}/api/qt/clist/get?pn=${pn}&pz=100&po=1&np=1&ut=bd1d9ddb04089700cf9c27f6f7426281&fltt=2&invt=2&fid=f6&fs=b:MK0354&fields=${fields}`,
        { headers: { Referer: "https://quote.eastmoney.com/" } },
        Math.min(4000, left)
      );
    } catch (e) {
      lastErr = `${host}:p${pn}:${e?.name || "err"}:${String(e?.message || "").slice(0, 40)}`;
      return null;
    }
  };

  let activeHost = hosts[0];
  let p1 = await fetchEmPage(1, hosts[0]);
  if (!p1?.data?.diff?.length && deadline - Date.now() >= 1800) {
    activeHost = hosts[1];
    p1 = await fetchEmPage(1, hosts[1]);
  }
  if (!p1?.data?.diff?.length) {
    return { bonds: [], total: 0, err: lastErr || "p1_empty" };
  }

  const total = toInt(p1.data.total, 0);
  const totalPages = Math.min(5, Math.max(1, Math.ceil((total || 320) / 100)));
  const pageResults = new Map([[1, p1]]);

  const restPages = [];
  for (let pn = 2; pn <= totalPages; pn++) restPages.push(pn);
  if (restPages.length && deadline - Date.now() >= 1000) {
    const restRes = await Promise.all(
      restPages.map(async (pn, i) => {
        if (i > 0) await sleep(i * 180);
        return [pn, await fetchEmPage(pn, activeHost)];
      })
    );
    const altHost = activeHost === hosts[0] ? hosts[1] : hosts[0];
    const failedPages = [];
    for (const [pn, res] of restRes) {
      if (res?.data?.diff?.length) pageResults.set(pn, res);
      else failedPages.push(pn);
    }
    for (const pn of failedPages) {
      if (deadline - Date.now() < 1000) break;
      const retryRes = await fetchEmPage(pn, altHost);
      if (retryRes?.data?.diff?.length) pageResults.set(pn, retryRes);
    }
  }

  const seen = new Set();
  const bonds = [];
  for (let pn = 1; pn <= totalPages; pn++) {
    const res = pageResults.get(pn);
    if (!res?.data?.diff?.length) continue;
    for (const r of res.data.diff) {
      const code = String(r.f12 || "").trim();
      if (!code || seen.has(code)) continue;
      seen.add(code);
      const price = toFloat(r.f2);
      const fmv = toFloat(r.f20);
      const netInf = toFloat(r.f62);
      bonds.push({
        bond_code: code,
        market: toInt(r.f13, 0),
        bond_name: String(r.f14 || "").trim(),
        price,
        change_pct: toFloat(r.f3),
        volume: toInt(r.f5, 0),
        amount_wan: Math.round(((toFloat(r.f6) || 0) / 1e4) * 100) / 100,
        turnover_rt: toFloat(r.f8),
        net_inflow_wan: netInf !== null ? Math.round((netInf / 1e4) * 100) / 100 : null,
        net_inflow_ratio: toFloat(r.f184),
        convert_price: toFloat(r.f235),
        convert_value: toFloat(r.f236),
        premium_rt: toFloat(r.f237),
        stock_price_em: toFloat(r.f229),
        stock_change_pct: toFloat(r.f230),
        stock_code_em: String(r.f232 || "").trim(),
        stock_name_em: String(r.f234 || "").trim(),
        est_remaining_em:
          fmv && price && price > 0 ? Math.round(((fmv / price) * 100) / 1e5) / 1e3 : null,
      });
    }
  }
  return { bonds, total: total || bonds.length, err: lastErr };
}

async function fetchSinaQuotes() {
  const pages = await Promise.all(
    [1, 2, 3, 4, 5].map((pg) =>
      fetchJson(
        `https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/Market_Center.getHQNodeDataSimple?page=${pg}&num=80&sort=amount&asc=0&node=hskzz_z`,
        { headers: { Referer: "https://vip.stock.finance.sina.com.cn/" } },
        6000
      ).catch(() => [])
    )
  );
  const seen = new Set();
  const bonds = [];
  for (const rows of pages) {
    if (!Array.isArray(rows)) continue;
    for (const r of rows) {
      const code = String(r.code || "").trim();
      if (!code || seen.has(code)) continue;
      seen.add(code);
      const sym = String(r.symbol || "").toLowerCase();
      bonds.push({
        bond_code: code,
        market: sym.startsWith("sh") || code.startsWith("11") ? 1 : 0,
        bond_name: String(r.name || "").trim(),
        price: toFloat(r.trade),
        change_pct: toFloat(r.changepercent),
        volume: Math.floor(toInt(r.volume, 0) / 10),
        amount_wan: Math.round(((toFloat(r.amount) || 0) / 1e4) * 100) / 100,
        turnover_rt: null,
        net_inflow_wan: null,
        net_inflow_ratio: null,
        convert_price: null,
        convert_value: null,
        premium_rt: null,
        stock_price_em: null,
        stock_change_pct: null,
        stock_code_em: "",
        stock_name_em: "",
        est_remaining_em: null,
      });
    }
  }
  return bonds;
}

async function fetchQuotes() {
  // Run Eastmoney push2 and Sina in parallel: zero sequential fallback delay!
  const [emRes, sinaBonds] = await Promise.all([
    fetchEastmoneyPush2().catch((e) => ({ bonds: [], total: 0, err: String(e?.message || e) })),
    fetchSinaQuotes().catch(() => []),
  ]);

  if (emRes.bonds.length >= 250) {
    emRes.bonds.sort((a, b) => (b.amount_wan || 0) - (a.amount_wan || 0) || (b.volume || 0) - (a.volume || 0));
    return { bonds: emRes.bonds, total: emRes.total || emRes.bonds.length, source: "eastmoney", emErr: "" };
  }

  // If Eastmoney returned partial pages (e.g., Top 100-200 by turnover amount), merge rich EM fields into Sina full list
  if (emRes.bonds.length > 0 && sinaBonds.length > 0) {
    const emMap = new Map(emRes.bonds.map((b) => [b.bond_code, b]));
    const merged = sinaBonds.map((sb) => emMap.get(sb.bond_code) || sb);
    merged.sort((a, b) => (b.amount_wan || 0) - (a.amount_wan || 0) || (b.volume || 0) - (a.volume || 0));
    return { bonds: merged, total: merged.length, source: "eastmoney+sina", emErr: emRes.err };
  }

  if (emRes.bonds.length > 0) {
    emRes.bonds.sort((a, b) => (b.amount_wan || 0) - (a.amount_wan || 0) || (b.volume || 0) - (a.volume || 0));
    return { bonds: emRes.bonds, total: emRes.total || emRes.bonds.length, source: "eastmoney_partial", emErr: emRes.err };
  }

  sinaBonds.sort((a, b) => (b.amount_wan || 0) - (a.amount_wan || 0) || (b.volume || 0) - (a.volume || 0));
  return { bonds: sinaBonds, total: sinaBonds.length, source: "sina_fallback", emErr: emRes.err };
}

// 2. Batch stock price & change% via Tencent Finance (when Sina fallback used)
async function fetchStockQuotesBatch(stockCodes) {
  const unique = Array.from(new Set(stockCodes.filter(Boolean)));
  if (!unique.length) return {};
  const chunks = [];
  for (let i = 0; i < unique.length; i += 65) chunks.push(unique.slice(i, i + 65));

  const out = {};
  await Promise.all(
    chunks.map(async (ch) => {
      const syms = ch.map((c) => (/^[69]/.test(c) ? `sh${c}` : `sz${c}`)).join(",");
      try {
        const txt = await fetchTextGBK(`https://qt.gtimg.cn/q=${syms}`);
        for (const line of txt.split("\n")) {
          const p = line.split("~");
          if (p.length > 32) {
            const sc = p[2]?.trim();
            const cur = toFloat(p[3]);
            const pct = toFloat(p[32]);
            if (sc && (cur !== null || pct !== null)) out[sc] = [cur, pct];
          }
        }
      } catch {
        // Ignore single batch error
      }
    })
  );
  return out;
}

// 3. Jisilu redeem_list
async function fetchJisiluRedeem(todayStr) {
  const res = await fetchJson(
    "https://www.jisilu.cn/data/cbnew/redeem_list/",
    {
      method: "POST",
      body: "rp=600",
      headers: {
        Origin: "https://www.jisilu.cn",
        Referer: "https://www.jisilu.cn/data/cbnew/redeem/",
        "X-Requested-With": "XMLHttpRequest",
        "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
      },
    },
    7500
  );
  const out = {};
  for (const item of res?.rows || []) {
    const c = item?.cell || {};
    const bid = String(c.bond_id || "").trim();
    if (!bid) continue;
    const realDays = toInt(c.redeem_real_days, 0);
    const needDays = toInt(c.redeem_count_days, 15) || 15;
    const totalDays = toInt(c.redeem_total_days, 30) || 30;
    const flag = String(c.redeem_flag || "").toUpperCase();
    const rawCount = stripHtml(c.redeem_count || "");
    const convertDt = String(c.convert_dt || "").trim().slice(0, 10);

    let status = "未触发";
    let satisfied = false;
    if (flag === "Y") { status = "已公告强赎"; satisfied = true; }
    else if (flag === "N") { status = "暂不行使强赎"; }
    else if (rawCount.includes("临近到期")) { status = "临近到期"; }
    else if (realDays >= needDays || rawCount.includes("已满足强赎")) { status = "已满足强赎条件"; satisfied = true; }
    else if (realDays > 0) { status = `计数中(${realDays}/${needDays})`; }
    else if (convertDt && convertDt > todayStr) { status = "未到转股期"; }

    out[bid] = {
      stock_code: String(c.stock_id || "").trim(),
      stock_name: String(c.stock_nm || "").trim(),
      stock_price: toFloat(c.sprice),
      convert_price: toFloat(c.convert_price),
      orig_iss_amt: toFloat(c.orig_iss_amt),
      curr_iss_amt: toFloat(c.curr_iss_amt),
      redeem_flag: flag,
      redeem_real_days: realDays,
      redeem_count_days: needDays,
      redeem_total_days: totalDays,
      redeem_satisfied: satisfied,
      redeem_status: status,
      redeem_count_text: rawCount,
      force_redeem_price: toFloat(c.force_redeem_price),
      redeem_dt: String(c.redeem_dt || "").trim(),
      recount_dt: String(c.recount_dt || "").trim(),
      maturity_dt: String(c.maturity_dt || "").trim(),
      convert_dt: convertDt,
      redeem_source: "集思录实时",
    };
  }
  return out;
}

// 4. Jisilu adjust_list (downward revision days)
async function fetchJisiluAdjust() {
  const res = await fetchJson(
    "https://www.jisilu.cn/data/cbnew/adjust_list/",
    {
      method: "POST",
      body: "rp=600",
      headers: {
        Origin: "https://www.jisilu.cn",
        Referer: "https://www.jisilu.cn/data/cbnew/",
        "X-Requested-With": "XMLHttpRequest",
        "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
      },
    },
    7500
  );
  const out = {};
  for (const item of res?.rows || []) {
    const c = item?.cell || {};
    const bid = String(c.bond_id || "").trim();
    if (!bid) continue;
    const tc = String(c.adjust_tc || "");
    const [needDays, totalDays] = parseAdjustClause(tc);
    const remDays = toInt(c.adjust_remain_days, -1);
    const drdays = toInt(c.drdays, 0);

    let realDays = 0;
    let satisfied = false;
    let cooling = false;
    let status = "未触发";

    if (remDays === 0) {
      realDays = needDays;
      satisfied = true;
      status = "已满足下修";
    } else if (remDays > 0 && remDays < needDays) {
      realDays = Math.max(0, needDays - remDays);
      status = `下修计数(${realDays}/${needDays})`;
    } else if (remDays === -1 && drdays > 0) {
      cooling = true;
      status = `暂不下修(${drdays}天)`;
    }

    out[bid] = {
      adjust_real_days: realDays,
      adjust_count_days: needDays,
      adjust_total_days: totalDays,
      adjust_satisfied: satisfied,
      adjust_cooling: cooling,
      adjust_cooling_days: cooling ? drdays : 0,
      adjust_status: status,
      adjust_trig_price: toFloat(c.threshold_value),
      adjust_ratio: toInt(c.adjust_price_ratio, 85) || 85,
      pb: toFloat(c.pb),
      adjust_source: "集思录实时",
    };
  }
  return out;
}

// 5. Eastmoney CB metadata (ratings, convert start date)
async function fetchEastmoneyMeta() {
  const cols =
    "SECURITY_CODE,RATING,ACTUAL_ISSUE_SCALE,LISTING_DATE,EXPIRE_DATE,CONVERT_STOCK_CODE,SECURITY_SHORT_NAME,TRANSFER_START_DATE,REDEEM_TRIG_PRICE,TRANSFER_PRICE,TRANSFER_VALUE,TRANSFER_PREMIUM_RATIO";
  const pages = await Promise.all(
    [1, 2].map((pg) =>
      fetchJson(
        `https://datacenter-web.eastmoney.com/api/data/v1/get?reportName=RPT_BOND_CB_LIST&columns=${cols}&pageNumber=${pg}&pageSize=500&sortColumns=LISTING_DATE&sortTypes=-1`,
        { headers: { Referer: "https://data.eastmoney.com/" } },
        7000
      ).catch(() => null)
    )
  );
  const meta = {};
  for (const res of pages) {
    for (const r of res?.result?.data || []) {
      const code = String(r.SECURITY_CODE || "").trim();
      if (!code || meta[code]) continue;
      meta[code] = {
        rating: String(r.RATING || "").trim(),
        listing_date: String(r.LISTING_DATE || "").slice(0, 10),
        expire_date: String(r.EXPIRE_DATE || "").slice(0, 10),
        transfer_start_date: String(r.TRANSFER_START_DATE || "").slice(0, 10),
        stock_code: String(r.CONVERT_STOCK_CODE || "").trim(),
        stock_name: String(r.SECURITY_SHORT_NAME || "").trim(),
        issue_scale: toFloat(r.ACTUAL_ISSUE_SCALE),
        redeem_trig_price: toFloat(r.REDEEM_TRIG_PRICE),
        transfer_price: toFloat(r.TRANSFER_PRICE),
        transfer_value: toFloat(r.TRANSFER_VALUE),
        premium_rt: toFloat(r.TRANSFER_PREMIUM_RATIO),
      };
    }
  }
  return meta;
}

// 6. Eastmoney Announcements (latest 100 KZZ notices)
async function fetchAnnouncements(bondToStock) {
  const stockToBond = {};
  for (const [bCode, [sCode, bName]] of Object.entries(bondToStock)) {
    if (sCode) stockToBond[sCode] = [bCode, bName];
  }
  const pages = await Promise.all(
    [1, 2].map((pg) =>
      fetchJson(
        `https://np-anotice-stock.eastmoney.com/api/security/ann?sr=-1&page_size=50&page_index=${pg}&ann_type=KZZ&client_source=web&f_node=0&s_node=0`,
        { headers: { Referer: "https://data.eastmoney.com/" } },
        7000
      ).catch(() => null)
    )
  );
  const seen = new Set();
  const items = [];
  for (const res of pages) {
    for (const row of res?.data?.list || []) {
      const artCode = String(row.art_code || "").trim();
      if (!artCode || seen.has(artCode)) continue;
      seen.add(artCode);
      const title = String(row.title || "").trim();
      const noticeDate = String(row.notice_date || "").slice(0, 10);
      const category = row.columns?.[0]?.column_name || "转债公告";

      let bondCode = "", bondName = "", stockCode = "", stockName = "";
      for (const c of row.codes || []) {
        const at = String(c.ann_type || "");
        const sc = String(c.stock_code || "").trim();
        const sn = String(c.short_name || "").trim();
        if (at.includes("KZZ") || at.includes("Bond") || sc.startsWith("11") || sc.startsWith("12")) {
          bondCode = sc; bondName = sn;
        } else {
          stockCode = sc; stockName = sn;
        }
      }
      if (!bondCode && stockCode && stockToBond[stockCode]) [bondCode, bondName] = stockToBond[stockCode];
      if (!stockCode && bondCode && bondToStock[bondCode]) {
        stockCode = bondToStock[bondCode][0];
        stockName = bondToStock[bondCode][2];
      }
      const linkCode = stockCode || bondCode;
      const [eventTags, riskLevel] = classifyAnnouncement(title);
      items.push({
        art_code: artCode,
        notice_date: noticeDate,
        bond_code: bondCode,
        bond_name: bondName,
        stock_code: stockCode,
        stock_name: stockName,
        title,
        category,
        url: linkCode
          ? `https://data.eastmoney.com/notices/detail/${linkCode}/${artCode}.html`
          : "https://data.eastmoney.com/notices/kzz.html",
        event_tags: eventTags,
        risk_level: riskLevel,
        ai_summary: "",
        ai_sentiment: "",
      });
    }
  }
  return items;
}

// 7. Risk evaluation (mirrors Python risk_engine.py)
function evaluateRisks(b, recentAnns, todayStr) {
  const flags = [];
  const price = b.price || 0;
  const prem = b.premium_rt;
  const rating = (b.rating || "").toUpperCase();
  const sName = (b.stock_name || "").toUpperCase();
  const rFlag = (b.redeem_flag || "").toUpperCase();
  const rDays = b.redeem_real_days || 0;
  const rNeed = b.redeem_count_days || 15;

  if (rFlag === "Y" || (b.redeem_status || "").includes("已公告强赎") || (b.redeem_dt && rFlag !== "N")) {
    flags.push({ level: "high", tag: "已公告强赎", detail: `已公告强赎（参考日：${b.redeem_dt || "见公告"}），警惕高溢价杀跌` });
  } else if (rFlag !== "N") {
    if (rDays >= rNeed && rNeed > 0) flags.push({ level: "high", tag: `已满足强赎(${rDays}/${rNeed})`, detail: `已满足强赎条件 ${rDays}/${rNeed} 天，随时可能公告赎回` });
    else if (rDays >= Math.max(rNeed - 4, 10)) flags.push({ level: "high", tag: `强赎临近(${rDays}/${rNeed})`, detail: `强赎计数已达 ${rDays}/${rNeed} 天` });
    else if (rDays >= 5) flags.push({ level: "medium", tag: `强赎计数(${rDays}/${rNeed})`, detail: `强赎计数区间（${rDays}/${rNeed} 天）` });
  }

  const daysLeft = daysFromToday(b.maturity_dt, todayStr);
  if (daysLeft !== null && daysLeft <= 180) {
    flags.push({
      level: price >= 115 ? "high" : "medium",
      tag: `临近到期(${Math.max(0, daysLeft)}天)`,
      detail: `到期日 ${b.maturity_dt.slice(0, 10)}，注意到期溢价回归风险`,
    });
  }

  if (sName.includes("ST")) flags.push({ level: "high", tag: "正股ST风险", detail: `正股 ${b.stock_name} 存在退市或信用风险` });

  if (prem !== null) {
    if (price >= 130 && prem >= 30) flags.push({ level: "medium", tag: "双高风险", detail: `现价 ${price.toFixed(2)} 且溢价率 ${prem.toFixed(2)}%` });
    else if (prem >= 80) flags.push({ level: "medium", tag: "高溢价率", detail: `转股溢价率高达 ${prem.toFixed(2)}%` });
    else if (price >= 200) flags.push({ level: "medium", tag: "超高价波动", detail: `现价 ${price.toFixed(2)} 元，债底保护失效` });
  }

  if (rating && LOW_RATINGS.has(rating)) {
    flags.push({ level: /^[BCD]/.test(rating) ? "high" : "medium", tag: `低评级(${rating})`, detail: `信用评级 ${rating}` });
  } else if (price > 0 && price < 90) {
    flags.push({ level: "high", tag: "破面信用预警", detail: `现价 ${price.toFixed(2)} 元低于 90 元` });
  }

  if (b.pb !== null && b.pb < 1.0 && (b.adjust_real_days || 0) > 0) {
    flags.push({ level: "low", tag: `破净下修受限(PB ${b.pb.toFixed(2)})`, detail: `正股市净率 ${b.pb.toFixed(2)}，下修空间受净资产限制` });
  }

  const effScale = b.remaining_scale;
  if (effScale && effScale < 3.0 && (b.turnover_rt || 0) >= 150) {
    flags.push({ level: "low", tag: "迷你盘高换手", detail: `规模 ${effScale.toFixed(2)} 亿，换手率 ${(b.turnover_rt || 0).toFixed(1)}%` });
  }

  const hiAnn = new Set(), mdAnn = new Set();
  for (const a of recentAnns) {
    for (const t of a.event_tags || []) {
      if (a.risk_level === "high") hiAnn.add(t);
      else if (a.risk_level === "medium") mdAnn.add(t);
    }
  }
  if (hiAnn.size) flags.push({ level: "high", tag: `公告:${Array.from(hiAnn).slice(0, 2).join("/")}`, detail: "近10日发布高风险公告" });
  else if (mdAnn.size) flags.push({ level: "low", tag: `公告:${Array.from(mdAnn).slice(0, 2).join("/")}`, detail: "近10日发布关注公告" });

  const weights = { high: 40, medium: 18, low: 8 };
  const score = Math.min(100, flags.reduce((s, f) => s + (weights[f.level] || 0), 0));
  const lvls = flags.map((f) => f.level);
  const overall = lvls.includes("high") ? "high" : lvls.includes("medium") ? "medium" : lvls.includes("low") ? "low" : "safe";
  return { risk_level: overall, risk_score: score, risk_flags: flags };
}

export async function runLiveRefresh() {
  const { date: todayStr, datetime: nowStr } = nowBeijing();
  const t0 = Date.now();

  // Run all 5 upstream sources in parallel to stay comfortably under Netlify's 10s limit (~3-4s total)
  const [quotesRes, redeemRes, adjustRes, metaRes, annRes] = await Promise.allSettled([
    fetchQuotes(),
    fetchJisiluRedeem(todayStr),
    fetchJisiluAdjust(),
    fetchEastmoneyMeta(),
    fetchAnnouncements({}),
  ]);

  if (quotesRes.status !== "fulfilled" || !quotesRes.value.bonds.length) {
    throw new Error("行情接口暂时不可用，请稍后重试");
  }

  const { bonds: rawBonds, total: totalMarket, source: quoteSource, emErr } = quotesRes.value;
  const redeemMap = redeemRes.status === "fulfilled" ? redeemRes.value : {};
  const adjustMap = adjustRes.status === "fulfilled" ? adjustRes.value : {};
  const metaMap = metaRes.status === "fulfilled" ? metaRes.value : {};
  const anns = annRes.status === "fulfilled" ? annRes.value : [];

  const active = rawBonds.filter((b) => b.price !== null && b.price > 0);
  const stockToBond = {};
  const missingStkCodes = [];
  for (const b of active) {
    const rd = redeemMap[b.bond_code] || {};
    const mt = metaMap[b.bond_code] || {};
    const sc = b.stock_code_em || rd.stock_code || mt.stock_code || "";
    if (sc) stockToBond[sc] = [b.bond_code, b.bond_name];
    if (sc && b.stock_change_pct === null) missingStkCodes.push(sc);
  }
  // Backfill bond_code on announcements if Eastmoney only returned stock_code
  for (const a of anns) {
    if (!a.bond_code && a.stock_code && stockToBond[a.stock_code]) {
      [a.bond_code, a.bond_name] = stockToBond[a.stock_code];
    }
  }

  const stockMap = missingStkCodes.length ? await fetchStockQuotesBatch(missingStkCodes) : {};

  const cutoffMs = Date.parse(`${todayStr}T00:00:00Z`) - 10 * 86400000;
  const cutoffStr = new Date(cutoffMs).toISOString().slice(0, 10);
  const recentByBond = {};
  for (const a of anns) {
    if (a.bond_code && a.notice_date >= cutoffStr) {
      (recentByBond[a.bond_code] ||= []).push(a);
    }
  }

  const enriched = active.map((b, idx) => {
    const code = b.bond_code;
    const rd = redeemMap[code] || {};
    const ad = adjustMap[code] || {};
    const mt = metaMap[code] || {};
    const stockCode = b.stock_code_em || rd.stock_code || mt.stock_code || "";
    const stockName = b.stock_name_em || rd.stock_name || mt.stock_name || "";

    const [sqP, sqPct] = stockMap[stockCode] || [null, null];
    const sprice = b.stock_price_em ?? sqP ?? rd.stock_price ?? null;
    const stkPct = b.stock_change_pct ?? sqPct ?? null;

    const remaining = rd.curr_iss_amt ?? b.est_remaining_em ?? null;
    const origScale = rd.orig_iss_amt ?? mt.issue_scale ?? null;
    const convPrice = b.convert_price ?? rd.convert_price ?? mt.transfer_price ?? null;

    let convVal = b.convert_value;
    if (convVal === null) {
      convVal = sprice && convPrice && convPrice > 0
        ? Math.round((sprice / convPrice) * 10000) / 100
        : (mt.transfer_value ?? null);
    }
    let premRt = b.premium_rt;
    if (premRt === null) {
      premRt = convVal && convVal > 0 && b.price !== null
        ? Math.round(((b.price / convVal) - 1) * 10000) / 100
        : (mt.premium_rt ?? null);
    }
    let turnoverRt = b.turnover_rt;
    if (turnoverRt === null && remaining && remaining > 0 && b.price && b.amount_wan) {
      const mvWan = remaining * 10000 * (b.price / 100);
      if (mvWan > 0) turnoverRt = Math.round((b.amount_wan / mvWan) * 10000) / 100;
    }

    const dblow = b.price !== null && premRt !== null ? Math.round((b.price + premRt) * 100) / 100 : null;
    const convertDt = rd.convert_dt || mt.transfer_start_date || "";
    const daysToConvert = daysFromToday(convertDt, todayStr);
    const bondAnns = recentByBond[code] || [];

    const rec = {
      rank: idx + 1,
      volume_rank: idx + 1,
      bond_code: code,
      bond_name: b.bond_name,
      market: b.market === 1 ? "SH" : "SZ",
      stock_code: stockCode,
      stock_name: stockName,
      stock_price: sprice,
      stock_change_pct: stkPct !== null ? Math.round(stkPct * 100) / 100 : null,
      price: b.price,
      change_pct: b.change_pct,
      volume: b.volume,
      amount_wan: b.amount_wan,
      turnover_rt: turnoverRt,
      net_inflow_wan: b.net_inflow_wan,
      net_inflow_ratio: b.net_inflow_ratio,
      premium_rt: premRt,
      dblow,
      convert_price: convPrice,
      convert_value: convVal,
      convert_dt: convertDt,
      days_to_convert: daysToConvert,
      in_convert_period: daysToConvert !== null && daysToConvert <= 0,
      remaining_scale: remaining !== null ? Math.round(remaining * 1000) / 1000 : null,
      orig_scale: origScale !== null ? Math.round(origScale * 1000) / 1000 : null,
      actual_float_scale: remaining !== null ? Math.round(remaining * 1000) / 1000 : null,
      non_top10_float_scale: remaining !== null ? Math.round(remaining * 1000) / 1000 : null,
      actual_float_source: "实时刷新",
      redeem_satisfied: Boolean(rd.redeem_satisfied),
      redeem_real_days: rd.redeem_real_days || 0,
      redeem_count_days: rd.redeem_count_days || 15,
      redeem_total_days: rd.redeem_total_days || 30,
      redeem_flag: rd.redeem_flag || "",
      redeem_status: rd.redeem_status || "暂无数据",
      redeem_count_text: rd.redeem_count_text || "",
      redeem_source: rd.redeem_source || "",
      force_redeem_price: rd.force_redeem_price ?? mt.redeem_trig_price ?? null,
      redeem_dt: rd.redeem_dt || "",
      recount_dt: rd.recount_dt || "",
      adjust_real_days: ad.adjust_real_days || 0,
      adjust_count_days: ad.adjust_count_days || 15,
      adjust_total_days: ad.adjust_total_days || 30,
      adjust_satisfied: Boolean(ad.adjust_satisfied),
      adjust_cooling: Boolean(ad.adjust_cooling),
      adjust_cooling_days: ad.adjust_cooling_days || 0,
      adjust_status: ad.adjust_status || "暂无数据",
      adjust_trig_price: ad.adjust_trig_price ?? null,
      adjust_ratio: ad.adjust_ratio || 85,
      adjust_source: ad.adjust_source || "",
      pb: ad.pb ?? null,
      maturity_dt: rd.maturity_dt || mt.expire_date || "",
      listing_date: mt.listing_date || "",
      rating: mt.rating || "",
      recent_ann_count: bondAnns.length,
    };
    Object.assign(rec, evaluateRisks(rec, bondAnns, todayStr));
    return rec;
  });

  return {
    ok: true,
    elapsed_ms: Date.now() - t0,
    snapshot: {
      trade_date: todayStr,
      fetched_at: nowStr,
      total_market_count: totalMarket,
      source_meta: {
        quote_source: quoteSource,
        em_err: emErr || "",
        jisilu_redeem_ok: redeemRes.status === "fulfilled",
        jisilu_adjust_ok: adjustRes.status === "fulfilled",
        announcements_fetched: anns.length,
        live_function: true,
      },
      bonds: enriched,
    },
    announcements: anns,
  };
}

export default async (req) => {
  const secHeaders = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  };

  if (req.method !== "GET" && req.method !== "POST") {
    return new Response(JSON.stringify({ ok: false, error: "Method not allowed" }), {
      status: 405,
      headers: secHeaders,
    });
  }

  const now = Date.now();
  if (lastCache.payload && now - lastCache.ts < 15000) {
    return new Response(
      JSON.stringify({ ...lastCache.payload, cached: true }),
      { status: 200, headers: secHeaders }
    );
  }

  try {
    const payload = await runLiveRefresh();
    lastCache = { ts: Date.now(), payload };
    return new Response(JSON.stringify(payload), { status: 200, headers: secHeaders });
  } catch (err) {
    return new Response(
      JSON.stringify({ ok: false, error: String(err?.message || err || "刷新失败") }),
      { status: 502, headers: secHeaders }
    );
  }
};
