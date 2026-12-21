#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Собирает структуру каталога ust.kz/qmg в один JSON для статического сайта.

Запускается только в GitHub Actions (раз в сутки) или вручную.
Сайт сам ust.kz не парсит: он читает готовый data/catalog.json.

Для офлайн-проверки без обращения к сети:
    python3 scripts/build_catalog.py --fixtures-dir /path/to/fixtures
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
import urllib.parse
import urllib.request
from collections import Counter
from zoneinfo import ZoneInfo

SITE = "https://ust.kz"
FILE_API = "https://api.ust.kz/storage/files/"
TZ = ZoneInfo("Asia/Almaty")
UA = {"User-Agent": "Mozilla/5.0 (ust-kz-docs catalog builder)"}
RETRY_COUNT = 3
RETRY_WAIT = 3


# ─────────────────────────────────────────────────────────────
# HTTP
# ─────────────────────────────────────────────────────────────
def http_get(url: str, timeout: int = 45) -> bytes:
    last_err: Exception | None = None
    for attempt in range(RETRY_COUNT):
        try:
            req = urllib.request.Request(url, headers=UA)
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return r.read()
        except Exception as e:  # noqa: BLE001
            last_err = e
            if attempt + 1 < RETRY_COUNT:
                time.sleep(RETRY_WAIT * (attempt + 1))
    raise RuntimeError(f"Не удалось получить {url}: {last_err}")


# ─────────────────────────────────────────────────────────────
# Разбор Nuxt payload (как на ust.kz)
# ─────────────────────────────────────────────────────────────
def _parse_js_args(argstr: str, paramstr: str | None = None) -> dict:
    vals: list[str] = []
    cur = ""
    quote: str | None = None
    for ch in argstr:
        if quote:
            cur += ch
            if ch == quote:
                quote = None
        elif ch in ('"', "'"):
            quote = ch
            cur += ch
        elif ch == ",":
            vals.append(cur.strip())
            cur = ""
        else:
            cur += ch
    if cur.strip():
        vals.append(cur.strip())

    if paramstr:
        names = [n.strip() for n in paramstr.split(",") if n.strip()]
    else:
        names = ([chr(c) for c in range(ord("a"), ord("z") + 1)] +
                 [chr(c) for c in range(ord("A"), ord("Z") + 1)])

    out: dict = {}
    for i, v in enumerate(vals):
        if i >= len(names):
            break
        key = names[i]
        if v == "null":
            out[key] = None
        elif v == "true":
            out[key] = True
        elif v == "false":
            out[key] = False
        elif v.startswith('"') and v.endswith('"'):
            out[key] = v[1:-1]
        else:
            try:
                out[key] = int(v)
            except ValueError:
                out[key] = v
    return out


def _resolve(tok: str, args: dict):
    tok = tok.strip()
    if tok in args:
        return args[tok]
    if tok.startswith('"') and tok.endswith('"'):
        return tok[1:-1]
    if tok in ("null", "true", "false"):
        return {"null": None, "true": True, "false": False}[tok]
    try:
        return int(tok)
    except ValueError:
        return tok


_QMG_RE = re.compile(
    r'\{id:(?P<id>\d+),bolim_id:(?P<bolim_id>[^,]+),sub_id:(?P<sub_id>[^,]+),'
    r'synyp:(?P<synyp>[^,]+),synyp_num:(?P<synyp_num>[^,]+),toksan:(?P<toksan>[^,]+),'
    r'path:"(?P<path>[^"]*)",lang:(?P<lang>[^,]+),type:(?P<type>[^,]+),price:(?P<price>[^,]+),'
    r'enable:(?P<enable>[^,]+),converted:(?P<converted>[^,]+),'
    r'synyp_text:"?(?P<synyp_text>[^,"]*)"?,'
    r'has_access:(?P<has_access>[^,]+),access_until:(?P<access_until>[^,]+),'
    r'qmg_order:(?P<qmg_order>[^}]+)\}'
)

FORMAT_ORDER = {"docx": 0, "pptx": 1, "doc": 2, "ppt": 3, "pdf": 4}


def _grade_label(q: dict) -> str:
    if q.get("synyp_text"):
        return str(q["synyp_text"]).strip()
    n = q.get("synyp_num") or q.get("synyp")
    return f"{n}-сынып" if n is not None else "Сынып көрсетілмеген"


def _grade_num(label: str, q: dict) -> int:
    for src in (q.get("synyp_num"), q.get("synyp")):
        try:
            if src is not None and str(src).strip() != "":
                return int(src)
        except (TypeError, ValueError):
            pass
    m = re.match(r"\s*(\d+)", str(label or ""))
    return int(m.group(1)) if m else 99


def _doc_title(path: str) -> str:
    name = os.path.basename(path or "")
    title = name.rsplit(".", 1)[0] if "." in name else name
    return re.sub(r"_\d{9,}$", "", title).strip() or name


def parse_subject_page(html: str, url: str) -> dict:
    pm = re.search(r"window\.__NUXT__=(.*?)</script>", html, re.S)
    if not pm:
        raise RuntimeError(f"Payload табылмады: {url}")
    payload = pm.group(1)
    fm = re.search(r"\(function\(([^)]*)\)", payload)
    am = re.search(r"\}\((.*)\)\);?\s*$", payload, re.S)
    args = _parse_js_args(am.group(1), fm.group(1) if fm else None) if am else {}

    bm = re.search(r"bolim:\{(.*?)\},subject:", payload, re.S)
    bolim: dict = {}
    if bm:
        for bfm in re.finditer(r'(\w+):(".*?"|[^,]+)', bm.group(1)):
            bolim[bfm.group(1)] = _resolve(bfm.group(2), args)

    sm = re.search(r"subject:\{[^}]*name:(\".*?\"|[A-Za-z0-9]+)\}", payload)
    subject = _resolve(sm.group(1), args) if sm else bolim.get("title", url)

    docs: list[dict] = []
    for qm in _QMG_RE.finditer(payload):
        d = {k: _resolve(v, args) for k, v in qm.groupdict().items()}
        path = (d.get("path") or "").replace("\\u002F", "/").strip()
        if not path:
            continue
        try:
            doc_id = int(d.get("id"))
        except (TypeError, ValueError):
            doc_id = d.get("id")
        label = _grade_label(d)
        quarter = d.get("toksan")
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
            "grade_num": _grade_num(label, d),
            "quarter": quarter,
            "file_url": FILE_API + urllib.parse.quote(path),
            "page_url": url,
        })

    # стабильный порядок: класс → четверть → формат → имя
    docs.sort(key=lambda x: (
        x["grade_num"],
        x["grade"],
        x["quarter"] if isinstance(x["quarter"], int) else 99,
        FORMAT_ORDER.get(x["format"], 9),
        x["title"].lower(),
        str(x["id"]),
    ))

    subject_id = None
    try:
        subject_id = int(bolim.get("id"))
    except (TypeError, ValueError):
        if docs:
            # bolim_id первого документа — стабильный ID предмета
            m = _QMG_RE.search(payload)
            if m:
                try:
                    subject_id = int(_resolve(m.group("bolim_id"), args))
                except (TypeError, ValueError):
                    subject_id = None

    return {
        "id": subject_id,
        "name": str(subject).strip() or "Без названия",
        "url": url,
        "grades_text": bolim.get("synyp_text"),
        "year": bolim.get("date"),
        "video": (bolim.get("video") or "").replace("\\u002F", "/") or None,
        "total": len(docs),
        "docs": docs,
    }


def collect_links(index_html: str) -> list[str]:
    links: list[str] = []
    for m in re.finditer(r'href="(/qmg/[^"]+\.html)"', index_html):
        link = m.group(1)
        if link not in links:
            links.append(link)
    return links


def build_catalog(fixtures_dir: str | None = None) -> dict:
    now = dt.datetime.now(TZ)

    if fixtures_dir:
        with open(os.path.join(fixtures_dir, "qmg_index.html"), encoding="utf-8", errors="replace") as f:
            index_html = f.read()
    else:
        index_html = http_get(SITE + "/qmg").decode("utf-8", errors="replace")

    links = collect_links(index_html)
    if not links:
        raise RuntimeError("Ссылки на страницы предметов не найдены — возможно, ust.kz изменил структуру")

    print(f"Найдено страниц предметов: {len(links)}", file=sys.stderr)
    subjects: list[dict] = []
    failed: list[str] = []

    for i, link in enumerate(links, 1):
        url = SITE + link
        try:
            if fixtures_dir:
                page_path = os.path.join(fixtures_dir, "qmg_pages", f"{i:02d}.html")
                with open(page_path, encoding="utf-8", errors="replace") as f:
                    html = f.read()
            else:
                html = http_get(url).decode("utf-8", errors="replace")
            subject = parse_subject_page(html, url)
            subjects.append(subject)
            print(f"  [{i}/{len(links)}] {subject['name']}: {subject['total']} ҚМЖ", file=sys.stderr)
        except Exception as e:  # noqa: BLE001
            failed.append(f"{url}: {e}")
            print(f"  [{i}/{len(links)}] ОШИБКА {url}: {e}", file=sys.stderr)

    if failed:
        raise RuntimeError("Не удалось разобрать часть страниц, каталог не обновлён:\n" + "\n".join(failed))
    if not subjects:
        raise RuntimeError("Каталог пуст — обновление отменено")

    # если id предмета вдруг не распарсился — используем индекс
    used_ids: set = set()
    for i, s in enumerate(subjects, 1):
        if s.get("id") is None or s["id"] in used_ids:
            s["id"] = f"subject-{i}"
        used_ids.add(s["id"])

    all_docs = [d for s in subjects for d in s["docs"]]
    seen_ids: set = set()
    for d in all_docs:
        if d["id"] in seen_ids:
            # крайне маловероятно, но не даём дублю сломать ключи избранного
            d["id"] = f"{d['id']}-{len(seen_ids)}"
        seen_ids.add(d["id"])

    grades = Counter(d["grade"] for d in all_docs)
    quarters = Counter(str(d["quarter"]) for d in all_docs)
    formats = Counter(d["format"] for d in all_docs)

    catalog = {
        "version": 2,
        "status": "ready",
        "parser": "new",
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
    return catalog


def write_json_atomic(path: str, data: dict) -> None:
    os.makedirs(os.path.dirname(os.path.abspath(path)) or ".", exist_ok=True)
    tmp = f"{path}.tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, separators=(",", ":"))
        f.write("\n")
    os.replace(tmp, path)


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Собирает каталог ust.kz/qmg в data/catalog.json")
    ap.add_argument("--out", default="data/catalog.json")
    ap.add_argument("--meta", default="data/meta.json")
    ap.add_argument("--fixtures-dir", help="офлайн-фикстуры (не обращаться к сети)")
    args = ap.parse_args(argv)

    started = dt.datetime.now(TZ)
    try:
        catalog = build_catalog(args.fixtures_dir)
    except Exception as e:  # noqa: BLE001
        print(f"ОШИБКА: {e}", file=sys.stderr)
        # фиксируем факт неудачной попытки, не трогая прошлый каталог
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
        "parser": "new",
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
    print(json.dumps({"ok": True, "subjects": meta["subjects"], "docs": meta["total_docs"],
                      "generated_at": catalog["generated_at"]}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
