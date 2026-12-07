"""Collect every translatable sentence from the website's templates and views.

Writes locale/messages.json (a list of msgids in order). Used together with
scripts/build_translations.py, so the site can be translated without the GNU
gettext tools.
"""
import ast
import json
import os
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
os.environ.setdefault("DJANGO_SETTINGS_MODULE", "core.settings")

import django  # noqa: E402

django.setup()
from django.utils.translation.template import templatize  # noqa: E402

CALL = re.compile(r"""\b(?:gettext|_)\(\s*u?((?:'(?:[^'\\]|\\.)*')|(?:"(?:[^"\\]|\\.)*"))\s*\)""")


def from_template(path):
    out = templatize(path.read_text(encoding="utf-8"), origin=str(path))
    return [ast.literal_eval(m.group(1)) for m in CALL.finditer(out)]


def from_python(path):
    return [ast.literal_eval(m.group(1)) for m in CALL.finditer(path.read_text(encoding="utf-8"))]


def main():
    seen, ordered = set(), []
    files = sorted((ROOT / "website" / "templates").rglob("*.html")) + sorted((ROOT / "templates").rglob("*.html"))
    for f in files:
        for msg in from_template(f):
            if msg not in seen:
                seen.add(msg); ordered.append(msg)
    for msg in from_python(ROOT / "website" / "views.py"):
        if msg not in seen:
            seen.add(msg); ordered.append(msg)
    (ROOT / "locale").mkdir(exist_ok=True)
    (ROOT / "locale" / "messages.json").write_text(json.dumps(ordered, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"{len(ordered)} messages")


if __name__ == "__main__":
    main()
