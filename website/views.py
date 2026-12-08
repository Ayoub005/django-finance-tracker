"""Public welcome website: Home, About and Download."""
import logging

import requests
from django.conf import settings
from django.core.cache import cache
from django.shortcuts import redirect, render
from django.urls import reverse
from django.utils.translation import get_language, gettext_lazy as _

logger = logging.getLogger(__name__)

RELEASE_CACHE_KEY = "website_latest_desktop_release"

# File names produced by the desktop repo's GitHub Actions release workflow.
PLATFORMS = [
    {
        "id": "windows",
        "name": _("Windows"),
        "detail": _("Windows 10 and 11, 64-bit"),
        "asset": "FinanceTracker-Windows-Setup.exe",
        "button": _("Download for Windows"),
    },
    {
        "id": "mac-arm",
        "name": _("Mac with Apple chip"),
        "detail": _("M1, M2, M3 or M4, macOS 11 or later"),
        "asset": "FinanceTracker-macOS-AppleSilicon.dmg",
        "button": _("Download for Apple chip"),
    },
    {
        "id": "mac-intel",
        "name": _("Mac with Intel chip"),
        "detail": _("Older Macs, macOS 10.15 or later"),
        "asset": "FinanceTracker-macOS-Intel.dmg",
        "button": _("Download for Intel Mac"),
    },
    {
        "id": "android",
        "name": _("Android"),
        "detail": _("Phones and tablets, Android 7 or later"),
        "asset": "FinanceTracker-Android.apk",
        "button": _("Download for Android"),
    },
]


def latest_release():
    """Latest desktop release from GitHub, cached so visitors never wait on GitHub."""
    cached = cache.get(RELEASE_CACHE_KEY)
    if cached is not None:
        return cached or None

    info = None
    repo = settings.DESKTOP_RELEASES_REPO
    status = None
    try:
        res = requests.get(
            f"https://api.github.com/repos/{repo}/releases/latest",
            timeout=4,
            headers={"Accept": "application/vnd.github+json", "User-Agent": "FinanceTracker-Website"},
        )
        status = res.status_code
        if res.status_code == 200:
            data = res.json()
            info = {
                "version": (data.get("tag_name") or "").lstrip("v"),
                "published": (data.get("published_at") or "")[:10],
                "page": data.get("html_url"),
                "assets": {
                    a["name"]: {"url": a["browser_download_url"], "size_mb": round(a.get("size", 0) / 1048576, 1)}
                    for a in data.get("assets", [])
                },
            }
        elif res.status_code != 404:
            # 403/429 = GitHub's limit for unsigned requests (Render's servers are shared).
            logger.warning("GitHub answered %s for the latest desktop release", res.status_code)
    except (requests.RequestException, ValueError, KeyError) as exc:
        logger.warning("Could not load the latest desktop release: %s", exc)

    if info is None and status != 404:
        # GitHub didn't answer (limit reached, or down). 404 means "no release yet";
        # anything else we treat as "a release exists": GitHub's permanent
        # "latest version" links always point to the newest files.
        info = {
            "version": "",
            "published": "",
            "page": f"https://github.com/{repo}/releases/latest",
            "assets": {
                p["asset"]: {"url": f"https://github.com/{repo}/releases/latest/download/{p['asset']}", "size_mb": None}
                for p in PLATFORMS
            },
            "fallback": True,
        }
        cache.set(RELEASE_CACHE_KEY, info, 600)
        return info

    # Cache misses briefly ("" = no release yet) so a new release shows up soon.
    cache.set(RELEASE_CACHE_KEY, info or "", 1800 if info else 300)
    return info


def _downloads():
    release = latest_release()
    platforms = []
    for p in PLATFORMS:
        asset = (release or {}).get("assets", {}).get(p["asset"])
        platforms.append({**p, "url": asset["url"] if asset else None, "size_mb": asset["size_mb"] if asset else None})
    return release, platforms


# The 14 currencies the desktop app supports.
CURRENCIES = ["CNY", "USD", "EUR", "MAD", "SGD", "GBP", "JPY", "TRY", "AED", "SAR", "CAD", "AUD", "CHF", "KRW"]


# Subtitles of the tour video: (site language, file suffix, name shown in the player).
VIDEO_TRACKS = [
    ("en", "en", "English"),
    ("fr", "fr", "Français"),
    ("zh-hans", "zh", "中文"),
    ("ar", "ar", "العربية"),
    ("ary", "ary", "الدارجة"),
]


def _video_tracks(language):
    """Subtitle tracks for the tour video; the visitor's language is switched on."""
    return [
        {"code": code, "name": name, "src": f"website/video/tour.{suffix}.vtt", "default": code == language}
        for code, suffix, name in VIDEO_TRACKS
    ]


def home(request):
    release, platforms = _downloads()
    return render(request, "website/home.html", {
        "release": release, "platforms": platforms, "currencies": CURRENCIES, "page": "home",
        "video_tracks": _video_tracks(get_language()),
    })


def engineering(request):
    # The Engineering page was removed; old links land on the home page.
    return redirect("home", permanent=True)


def about(request):
    return render(request, "website/about.html", {"page": "about"})


DEMO_LANGS = {"en": "en", "fr": "fr", "zh-hans": "zh", "ar": "ar", "ary": "dar"}


def demo(request):
    """The real desktop app, running in the browser with example data."""
    app_lang = DEMO_LANGS.get(getattr(request, "LANGUAGE_CODE", "en"), "en")
    return render(request, "website/demo.html", {"page": "demo", "app_lang": app_lang})


def download(request):
    release, platforms = _downloads()
    return render(request, "website/download.html", {
        "release": release,
        "platforms": platforms,
        "releases_url": f"https://github.com/{settings.DESKTOP_RELEASES_REPO}/releases",
        "demo_url": reverse("demo"),
        "page": "download",
    })
