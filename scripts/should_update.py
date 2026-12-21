#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Решает, нужно ли сегодня пересобирать каталог.

Правила:
  • 2026-12-21 (Asia/Almaty) — собирает старый парсер из предыдущего репозитория (parser=legacy);
  • с 2026-12-22 (Asia/Almaty) — обновлённый парсер (parser=new) вместо старого;
  • до 2026-12-21 сборка не запускается;
  • в сутки каталог собирается не больше одного раза;
  • если сегодня уже есть готовый каталог — парсинг пропускается.

Пишет run=true/false, today, parser и reason в $GITHUB_OUTPUT (для GitHub Actions).
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import sys
from zoneinfo import ZoneInfo

TZ = ZoneInfo("Asia/Almaty")
LEGACY_DATE = "2026-12-21"


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--meta", default="data/meta.json")
    ap.add_argument("--date", help="проверочная дата YYYY-MM-DD (для тестов)")
    args = ap.parse_args(argv)

    today = args.date or dt.datetime.now(TZ).strftime("%Y-%m-%d")
    meta: dict = {}
    if os.path.exists(args.meta):
        try:
            with open(args.meta, encoding="utf-8") as f:
                meta = json.load(f)
        except Exception:  # noqa: BLE001
            meta = {}

    run = False
    parser = "none"
    if today < LEGACY_DATE:
        reason = f"before_start: {today} < {LEGACY_DATE} (Asia/Almaty)"
    elif meta.get("status") == "ready" and meta.get("catalog_date_almaty") == today:
        reason = f"already_updated_today: {today}"
    else:
        run = True
        parser = "legacy" if today == LEGACY_DATE else "new"
        reason = f"need_update_{parser}: {today}"

    print(reason)
    out_path = os.environ.get("GITHUB_OUTPUT")
    if out_path:
        with open(out_path, "a", encoding="utf-8") as f:
            f.write(f"run={'true' if run else 'false'}\n")
            f.write(f"today={today}\n")
            f.write(f"parser={parser}\n")
            f.write(f"reason={reason}\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
