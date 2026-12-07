"""Copy the desktop app's interface into the website's live demo.

Run this after changing the desktop app, so the demo on the website matches it:

    python scripts/update_demo.py ../django-finance-tracker-exe

It copies the app's src/ folder into website/static/website/demo/, replaces the
SQLite database module with an in-memory one (website/demo_overrides/db.js), and
loads demo-shim.js first, which provides example data and a fake server.
"""
import re
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OVERRIDES = ROOT / "website" / "demo_overrides"
DEST = ROOT / "website" / "static" / "website" / "demo"
SKIP = re.compile(r"^old-|\.map$")


def main(exe_repo):
    src = Path(exe_repo).resolve() / "src"
    if not (src / "index.html").exists():
        sys.exit(f"Can't find {src / 'index.html'}. Pass the path to the desktop app repo.")

    if DEST.exists():
        shutil.rmtree(DEST)
    shutil.copytree(src, DEST, ignore=lambda d, names: [n for n in names if SKIP.search(n)])

    # In-memory database instead of SQLite, plus the demo setup script.
    shutil.copy(OVERRIDES / "db.js", DEST / "db.js")
    shutil.copy(OVERRIDES / "demo-shim.js", DEST / "demo-shim.js")

    index = (DEST / "index.html").read_text(encoding="utf-8")
    index = index.replace("<head>", '<head>\n    <script src="./demo-shim.js"></script>', 1)
    index = index.replace("<title>Premium Finance Tracker</title>", "<title>Finance Tracker — live demo</title>")
    (DEST / "index.html").write_text(index, encoding="utf-8")

    try:
        commit = subprocess.check_output(["git", "-C", str(src.parent), "rev-parse", "--short", "HEAD"], text=True).strip()
    except (OSError, subprocess.CalledProcessError):
        commit = "unknown"
    (DEST / "VERSION.txt").write_text(f"Copied from the desktop app at commit {commit}.\n", encoding="utf-8")
    print(f"Demo updated from {src} (commit {commit}).")


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else "../django-finance-tracker-exe")
