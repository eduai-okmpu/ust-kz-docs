#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Решает, нужно ли сегодня пересобирать каталог.

Правила:
  • до 2026-12-22 (Asia/Almaty) сборка не запускается;
  • в сутки каталог собирается не больше одного раза;
  • если сегодня уже есть готовый каталог — парсинг пропускается.

Пишет run=true/false в $GITHUB_OUTPUT (для GitHub Actions).
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import sys
from zoneinfo import ZoneInfo

TZ = ZoneInfo("Asia/Almaty")
MIN_DATE = "2026-12-22"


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
    if today < MIN_DATE:
        reason = f"before_start: {today} < {MIN_DATE} (Asia/Almaty)"
    elif meta.get("status") == "ready" and meta.get("catalog_date_almaty") == today:
        reason = f"already_updated_today: {today}"
    else:
        run = True
        reason = f"need_update: {today}"

    print(reason)
    out_path = os.environ.get("GITHUB_OUTPUT")
    if out_path:
        with open(out_path, "a", encoding="utf-8") as f:
            f.write(f"run={'true' if run else 'false'}\n")
            f.write(f"today={today}\n")
            f.write(f"reason={reason}\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
