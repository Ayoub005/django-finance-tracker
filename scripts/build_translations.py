"""Build the website's translation files (.po and compiled .mo).

Source of truth:
  locale/messages.json      every English sentence (made by extract_messages.py)
  locale/src/<lang>.json    translations, keyed by the sentence's position

Run after changing any text:
  python scripts/extract_messages.py
  python scripts/build_translations.py

Each translation is checked: it must keep the same HTML tags and %(name)s
placeholders as the English sentence, so a translation can never break a link.
Needs: pip install polib
"""
import json
import re
import sys
from collections import Counter
from pathlib import Path

import polib

ROOT = Path(__file__).resolve().parent.parent
LANGS = {"fr": "fr", "zh_Hans": "zh-hans", "ar": "ar", "ary": "ary"}
TAG = re.compile(r"</?[a-z]+[^>]*>")
VAR = re.compile(r"%\([a-z_]+\)s")


def signature(text):
    # <br> and <wbr> may be added freely, e.g. to break a Chinese headline nicely.
    tags = [re.sub(r'\s+href="[^"]*"', "", t) for t in TAG.findall(text) if not re.match(r"</?w?br\b", t)]
    return Counter(tags), Counter(VAR.findall(text))


def main():
    messages = json.loads((ROOT / "locale" / "messages.json").read_text(encoding="utf-8"))
    problems = 0
    for folder, code in LANGS.items():
        src = ROOT / "locale" / "src" / f"{folder}.json"
        table = json.loads(src.read_text(encoding="utf-8"))
        po = polib.POFile()
        po.metadata = {
            "Project-Id-Version": "Finance Tracker website",
            "Language": code,
            "MIME-Version": "1.0",
            "Content-Type": "text/plain; charset=UTF-8",
            "Content-Transfer-Encoding": "8bit",
        }
        missing = 0
        for i, msgid in enumerate(messages):
            msgstr = table.get(str(i), "")
            if not msgstr:
                missing += 1
            elif signature(msgid) != signature(msgstr):
                problems += 1
                print(f"[{folder}] #{i}: tags/placeholders differ\n  en: {msgid}\n  {folder}: {msgstr}")
            po.append(polib.POEntry(msgid=msgid, msgstr=msgstr))
        out = ROOT / "locale" / folder / "LC_MESSAGES"
        out.mkdir(parents=True, exist_ok=True)
        po.save(str(out / "django.po"))
        po.save_as_mofile(str(out / "django.mo"))
        extra = len(table) - len(messages)
        print(f"{folder}: {len(messages) - missing}/{len(messages)} translated" + (f", {missing} missing" if missing else "") + (f" ({extra} extra keys)" if extra > 0 else ""))
    if problems:
        sys.exit(f"{problems} translation(s) need fixing.")


if __name__ == "__main__":
    main()
