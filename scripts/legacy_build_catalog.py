#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Старый парсер ust.kz/qmg из предыдущего репозитория (ust2tg-bot).

Используется только 2026-12-21 по времени Алматы: в этот день каталог
собирается старой логикой из ust2tg.py. Начиная с 2026-12-22 расписание
автоматически переключается на обновлённый scripts/build_catalog.py.

Telegram-часть старого скрипта сюда не переносилась — только извлечение
каталога. Результат приводится к формату data/catalog.json версии 2,
который читает статический сайт.
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request
from collections import Counter
from zoneinfo import ZoneInfo

from build_catalog import (
    FILE_API,
    FORMAT_ORDER,
    SITE,
    TZ,
    _QMG_RE,
    _doc_title,
    _grade_label,
    _grade_num,
    _parse_js_args,
    _resolve,
    write_json_atomic,
)

# ─────────────────────────────────────────────────────────────
# Старый парсер (перенесён из ust2tg.py предыдущего репозитория)
# ─────────────────────────────────────────────────────────────
LEGACY_UA = {"User-Agent": "Mozilla/5.0 (ust2tg universal script)"}
LEGACY_RETRY_COUNT = 3
LEGACY_RETRY_WAIT = 3


def legacy_http_get(url: str, timeout: int = 40, retries: int = LEGACY_RETRY_COUNT) -> bytes:
    """GET-запрос с повторами — как в старом ust2tg.py."""
    last_err = None
    for attempt in range(1, retries + 1):
        try:
            req = urllib.request.Request(url, headers=LEGACY_UA)
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return r.read()
        except Exception as e:  # noqa: BLE001
            last_err = e
            if attempt < retries:
                time.sleep(LEGACY_RETRY_WAIT * attempt)
    raise RuntimeError(f"Сұраныс сәтсіз ({url}): {last_err}")


def legacy_extract_subject_page(url: str) -> dict:
    """Старое извлечение страницы предмета: {subject, grades_text, video, qmgs:[...]}."""
    html = legacy_http_get(url).decode("utf-8", errors="replace")
    pm = re.search(r"window\.__NUXT__=(.*?)</script>", html, re.S)
    if not pm:
        raise RuntimeError(f"Payload табылмады: {url}")
    payload = pm.group(1)
    fm = re.search(r"\(function\(([^)]*)\)", payload)
    am = re.search(r"\}\((.*)\)\);?\s*$", payload, re.S)
    args = _parse_js_args(am.group(1), fm.group(1) if fm else None) if am else {}

    bm = re.search(r"bolim:\{(.*?)\},subject:", payload, re.S)
    bolim = {}
    if bm:
        for bfm in re.finditer(r'(\w+):(".*?"|[^,]+)', bm.group(1)):
            bolim[bfm.group(1)] = _resolve(bfm.group(2), args)

    sm = re.search(r"subject:\{[^}]*name:(\".*?\"|[A-Za-z0-9]+)\}", payload)
    subject = _resolve(sm.group(1), args) if sm else bolim.get("title", url)

    qmgs = []
    for qm in _QMG_RE.finditer(payload):
        d = {k: _resolve(v, args) for k, v in qm.groupdict().items()}
        path = (d.get("path") or "").replace("\\u002F", "/")
        d["path"] = path
        d["format"] = path.rsplit(".", 1)[-1].lower() if "." in path else ""
        d["subject"] = subject
        d["url"] = url
        qmgs.append(d)
    return {
        "subject": subject,
        "grades_text": bolim.get("synyp_text"),
        "year": bolim.get("date"),
        "video": (bolim.get("video") or "").replace("\\u002F", "/") or None,
        "url": url,
        "qmgs": qmgs,
    }


def build_legacy_catalog() -> dict:
    """Собирает старый формат каталога: обходит /qmg и все страницы предметов."""
    listing = legacy_http_get(SITE + "/qmg").decode("utf-8", errors="replace")
    links: list[str] = []
    for m in re.finditer(r'href="(/qmg/[^"]+\.html)"', listing):
        if m.group(1) not in links:
            links.append(m.group(1))
    if not links:
        raise RuntimeError("ҚМЖ пән сілтемелері табылмады — сайт құрылымы өзгерген болуы мүмкін")

    print(f"  Пән беттері табылды: {len(links)}", file=sys.stderr)
    subjects: list[dict] = []
    failed: list[str] = []
    for i, link in enumerate(links, 1):
        url = SITE + link
        try:
            s = legacy_extract_subject_page(url)
            subjects.append(s)
            print(f"  [{i}/{len(links)}] {s['subject']}: {len(s['qmgs'])} ҚМЖ", file=sys.stderr)
        except Exception as e:  # noqa: BLE001
            failed.append(f"{url}: {e}")
            print(f"  [{i}/{len(links)}] ҚАТЕ {url}: {e}", file=sys.stderr)

    if failed:
        raise RuntimeError("Старый парсер не смог разобрать часть страниц:\n" + "\n".join(failed))
    if not subjects:
        raise RuntimeError("Каталог пуст — обновление отменено")
    return {
        "source": SITE + "/qmg",
        "collected_at": time.strftime("%Y-%m-%d %H:%M"),
        "subjects": subjects,
    }


# ─────────────────────────────────────────────────────────────
# Приведение старого формата к data/catalog.json v2
# ─────────────────────────────────────────────────────────────
def legacy_to_v2(old: dict, now: dt.datetime | None = None) -> dict:
    now = now or dt.datetime.now(TZ)
    subjects: list[dict] = []

    for old_subject in old.get("subjects", []):
        docs: list[dict] = []
        qmgs = old_subject.get("qmgs") or []
        for q in qmgs:
            path = (q.get("path") or "").replace("\\u002F", "/").strip()
            if not path:
                continue
            doc_id = q.get("id")
            try:
                doc_id = int(doc_id)
            except (TypeError, ValueError):
                pass
            label = _grade_label(q)
            quarter = q.get("toksan")
            try:
                quarter = int(quarter)
            except (TypeError, ValueError):
                quarter = quarter if quarter not in (None, "") else None
            fmt = path.rsplit(".", 1)[-1].lower() if "." in path else ""
            docs.append({
                "id": doc_id,
                "name": os.path.basename(path),
                "title": _doc_title(path),
                "path": path,
                "format": fmt,
                "grade": label,
                "grade_num": _grade_num(label, q),
                "quarter": quarter,
                "file_url": FILE_API + urllib.parse.quote(path),
                "page_url": old_subject.get("url"),
            })

        docs.sort(key=lambda x: (
            x["grade_num"],
            x["grade"],
            x["quarter"] if isinstance(x["quarter"], int) else 99,
            FORMAT_ORDER.get(x["format"], 9),
            x["title"].lower(),
            str(x["id"]),
        ))

        subject_id = old_subject.get("id")
        if subject_id is None:
            for q in qmgs:
                try:
                    subject_id = int(q.get("bolim_id"))
                    break
                except (TypeError, ValueError):
                    continue

        subjects.append({
            "id": subject_id,
            "name": str(old_subject.get("subject") or "Без названия").strip() or "Без названия",
            "url": old_subject.get("url"),
            "grades_text": old_subject.get("grades_text"),
            "year": old_subject.get("year"),
            "video": old_subject.get("video"),
            "total": len(docs),
            "docs": docs,
        })

    used_ids: set = set()
    for i, s in enumerate(subjects, 1):
        if s.get("id") is None or s["id"] in used_ids:
            s["id"] = f"subject-{i}"
        used_ids.add(s["id"])

    all_docs = [d for s in subjects for d in s["docs"]]
    seen_ids: set = set()
    for d in all_docs:
        if d["id"] in seen_ids:
            d["id"] = f"{d['id']}-{len(seen_ids)}"
        seen_ids.add(d["id"])

    grades = Counter(d["grade"] for d in all_docs)
    quarters = Counter(str(d["quarter"]) for d in all_docs)
    formats = Counter(d["format"] for d in all_docs)

    return {
        "version": 2,
        "status": "ready",
        "parser": "legacy",
        "source": SITE + "/qmg",
        "timezone": "Asia/Almaty",
        "generated_at": now.isoformat(timespec="seconds"),
        "generated_date": now.strftime("%Y-%m-%d"),
        "stats": {
            "subjects": len(subjects),
            "docs": len(all_docs),
            "grades": dict(sorted(grades.items(), key=lambda kv: kv[0])),
            "quarters": dict(sorted(quarters.items())),
            "formats": dict(sorted(formats.items(), key=lambda kv: FORMAT_ORDER.get(kv[0], 9))),
        },
        "subjects": subjects,
    }


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Старый парсер ust.kz/qmg → data/catalog.json (только на 2026-12-21)")
    ap.add_argument("--out", default="data/catalog.json")
    ap.add_argument("--meta", default="data/meta.json")
    ap.add_argument("--from-old-cache", help="только для офлайн-проверки: конвертировать готовый ust2tg_cache.json без сети")
    args = ap.parse_args(argv)

    started = dt.datetime.now(TZ)
    try:
        if args.from_old_cache:
            with open(args.from_old_cache, encoding="utf-8") as f:
                old = json.load(f)
        else:
            old = build_legacy_catalog()
        catalog = legacy_to_v2(old)
    except Exception as e:  # noqa: BLE001
        print(f"ОШИБКА: {e}", file=sys.stderr)
        try:
            meta = {}
            if os.path.exists(args.meta):
                with open(args.meta, encoding="utf-8") as f:
                    meta = json.load(f)
            meta.update({
                "last_attempt_at": started.isoformat(timespec="seconds"),
                "last_error": str(e)[:1000],
            })
            write_json_atomic(args.meta, meta)
        except OSError:
            pass
        return 1

    now = dt.datetime.now(TZ)
    write_json_atomic(args.out, catalog)
    meta = {
        "status": "ready",
        "parser": "legacy",
        "catalog_date_almaty": catalog["generated_date"],
        "generated_at": catalog["generated_at"],
        "last_attempt_at": now.isoformat(timespec="seconds"),
        "last_error": None,
        "subjects": catalog["stats"]["subjects"],
        "total_docs": catalog["stats"]["docs"],
        "source": catalog["source"],
        "timezone": catalog["timezone"],
    }
    write_json_atomic(args.meta, meta)
    print(json.dumps({"ok": True, "parser": "legacy", "subjects": meta["subjects"],
                      "docs": meta["total_docs"], "generated_at": catalog["generated_at"]},
                     ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
