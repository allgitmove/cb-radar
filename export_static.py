"""
Export CB Radar SQLite data + minimalist frontend into a 100% static site (`dist/`)
ready for 0-cost hosting on Netlify / Cloudflare Pages / GitHub Pages!
Zero secrets are ever written to `dist/`.
"""
from __future__ import annotations

import json
import os
import shutil
import sys
from datetime import datetime

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
if BASE_DIR not in sys.path:
    sys.path.insert(0, BASE_DIR)

from storage import Storage

WEB_DIR = os.path.join(BASE_DIR, "web")
DIST_DIR = os.path.join(BASE_DIR, "dist")
DIST_DATA = os.path.join(DIST_DIR, "data")
DIST_SNAPS = os.path.join(DIST_DATA, "snapshots")


def export_static() -> None:
    storage = Storage()

    # Preserve existing historical snapshot JSONs (important in stateless GitHub Actions runs!)
    preserved_snaps: dict[str, dict] = {}
    if os.path.isdir(DIST_SNAPS):
        for fn in os.listdir(DIST_SNAPS):
            if fn.endswith(".json"):
                fp = os.path.join(DIST_SNAPS, fn)
                try:
                    with open(fp, "r", encoding="utf-8") as f:
                        obj = json.load(f)
                    td = obj.get("trade_date") or fn[:-5]
                    preserved_snaps[td] = obj
                except Exception:
                    pass

    if os.path.exists(DIST_DIR):
        shutil.rmtree(DIST_DIR)
    os.makedirs(DIST_SNAPS, exist_ok=True)

    # 1. Copy static frontend assets (HTML / CSS / JS)
    for fname in ("index.html", "styles.css", "app.js"):
        src = os.path.join(WEB_DIR, fname)
        if os.path.isfile(src):
            shutil.copy2(src, os.path.join(DIST_DIR, fname))

    # 2. Write strict Netlify/Cloudflare security headers (_headers)
    headers_content = """/*
  X-Frame-Options: DENY
  X-Content-Type-Options: nosniff
  Referrer-Policy: no-referrer
  Permissions-Policy: camera=(), microphone=(), geolocation=()
  Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'

/data/*
  Cache-Control: public, max-age=120, must-revalidate
"""
    with open(os.path.join(DIST_DIR, "_headers"), "w", encoding="utf-8", newline="\n") as f:
        f.write(headers_content)

    # 3. Export public-safe meta.json (NEVER includes API keys or cookies!)
    pub_meta = storage.get_public_meta()
    pub_meta["static_exported_at"] = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    with open(os.path.join(DIST_DATA, "meta.json"), "w", encoding="utf-8") as f:
        json.dump(pub_meta, f, ensure_ascii=False)

    # 4. Merge SQLite snapshots with preserved historical snapshots (keep newest 60 trading days)
    all_snaps = dict(preserved_snaps)
    for d in storage.list_dates()[:60]:
        snap = storage.get_snapshot(d["trade_date"])
        if snap:
            all_snaps[d["trade_date"]] = snap

    sorted_dates = sorted(all_snaps.keys(), reverse=True)[:60]
    dates_index = []
    latest_snap = None
    for idx, td in enumerate(sorted_dates):
        snap = all_snaps[td]
        if idx == 0:
            latest_snap = snap
        dates_index.append({
            "trade_date": td,
            "fetched_at": snap.get("fetched_at", ""),
            "total_market_count": snap.get("total_market_count", len(snap.get("bonds", []))),
        })
        with open(os.path.join(DIST_SNAPS, f"{td}.json"), "w", encoding="utf-8") as f:
            json.dump(snap, f, ensure_ascii=False)

    with open(os.path.join(DIST_DATA, "dates.json"), "w", encoding="utf-8") as f:
        json.dump(dates_index, f, ensure_ascii=False)

    if latest_snap:
        with open(os.path.join(DIST_DATA, "latest.json"), "w", encoding="utf-8") as f:
            json.dump(latest_snap, f, ensure_ascii=False)

    # 5. Export announcements
    anns = storage.get_announcements(limit=200)
    with open(os.path.join(DIST_DATA, "announcements.json"), "w", encoding="utf-8") as f:
        json.dump({"items": anns, "count": len(anns)}, f, ensure_ascii=False)

    total_bonds = len(latest_snap["bonds"]) if latest_snap else 0
    print(f"Static site exported -> {DIST_DIR} ({total_bonds} bonds, {len(dates_index)} dates, {len(anns)} announcements)")


if __name__ == "__main__":
    export_static()
