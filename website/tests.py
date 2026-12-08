from unittest import mock

from django.core.cache import cache
from django.test import TestCase, override_settings

from . import views

STATIC = {"STORAGES": {
    "default": {"BACKEND": "django.core.files.storage.InMemoryStorage"},
    "staticfiles": {"BACKEND": "django.contrib.staticfiles.storage.StaticFilesStorage"},
}}

FAKE_RELEASE = {
    "version": "1.0.0",
    "published": "2026-12-08",
    "page": "https://github.com/Ayoub005/django-finance-tracker-exe/releases/tag/v1.0.0",
    "assets": {
        "FinanceTracker-Windows-Setup.exe": {"url": "https://example.com/win.exe", "size_mb": 9.4},
        "FinanceTracker-macOS-AppleSilicon.dmg": {"url": "https://example.com/arm.dmg", "size_mb": 11.2},
        "FinanceTracker-Android.apk": {"url": "https://example.com/app.apk", "size_mb": 14.8},
    },
}


@override_settings(**STATIC)
class WebsiteTests(TestCase):
    def setUp(self):
        cache.clear()

    @mock.patch.object(views, "latest_release", return_value=None)
    def test_pages_render(self, _):
        for url in ("/", "/about/", "/download/"):
            self.assertEqual(self.client.get(url).status_code, 200, url)

    @mock.patch.object(views, "latest_release", return_value=None)
    def test_download_without_release_says_coming_soon(self, _):
        html = self.client.get("/download/").content.decode()
        self.assertEqual(html.count("Coming soon"), 4)  # Windows, 2 Macs, Android

    @mock.patch.object(views, "latest_release", return_value=FAKE_RELEASE)
    def test_download_links_point_to_release_files(self, _):
        html = self.client.get("/download/").content.decode()
        self.assertIn("https://example.com/win.exe", html)
        self.assertIn("https://example.com/arm.dmg", html)
        self.assertIn("https://example.com/app.apk", html)
        self.assertIn("Download for Android", html)
        self.assertIn("Version 1.0.0", html)
        self.assertEqual(html.count("Coming soon"), 1)  # Intel build missing in this fake release

    def test_demo_opens_on_every_screen_size(self):
        html = self.client.get("/demo/").content.decode()
        self.assertIn('<iframe', html)
        self.assertIn('src="/static/website/demo/index.html?lang=en"', html)
        self.assertNotIn("bigger screen", html)

    def test_demo_includes_phone_layout(self):
        from pathlib import Path
        demo = Path(views.__file__).resolve().parent / "static" / "website" / "demo"
        self.assertTrue((demo / "mobile.js").exists())
        self.assertIn("mobile.css", (demo / "index.html").read_text(encoding="utf-8"))

    def test_old_app_pages_are_gone(self):
        for url in ("/dashboard/", "/vault/", "/settings/", "/login/", "/register/", "/recycle-bin/"):
            self.assertEqual(self.client.get(url).status_code, 404, url)

    def test_github_failure_still_shows_download_buttons(self):
        import requests
        with mock.patch.object(views.requests, "get", side_effect=requests.ConnectionError):
            release = views.latest_release()
            html = self.client.get("/download/").content.decode()
        self.assertTrue(release["fallback"])
        self.assertIn("releases/latest/download/FinanceTracker-Android.apk", html)
        self.assertIn("releases/latest/download/FinanceTracker-Windows-Setup.exe", html)
        self.assertNotIn("Coming soon", html)
        self.assertNotIn("Version .", html)

    def test_github_rate_limit_still_shows_download_buttons(self):
        with mock.patch.object(views.requests, "get", return_value=mock.Mock(status_code=403)):
            release = views.latest_release()
        self.assertIn("FinanceTracker-macOS-Intel.dmg", release["assets"])

    def test_no_release_yet_says_coming_soon(self):
        with mock.patch.object(views.requests, "get", return_value=mock.Mock(status_code=404)):
            self.assertIsNone(views.latest_release())
            html = self.client.get("/download/").content.decode()
        self.assertEqual(html.count("Coming soon"), 4)

    def test_release_is_parsed_from_github(self):
        payload = {
            "tag_name": "v1.2.0", "published_at": "2026-12-08T10:00:00Z", "html_url": "https://github.com/x",
            "assets": [{"name": "FinanceTracker-macOS-Intel.dmg", "browser_download_url": "https://x/intel.dmg",
                        "size": 10 * 1048576}],
        }
        fake = mock.Mock(status_code=200, json=mock.Mock(return_value=payload))
        with mock.patch.object(views.requests, "get", return_value=fake) as get:
            info = views.latest_release()
            views.latest_release()  # second call comes from the cache
        self.assertEqual(get.call_count, 1)
        self.assertEqual(info["version"], "1.2.0")
        self.assertEqual(info["assets"]["FinanceTracker-macOS-Intel.dmg"]["size_mb"], 10.0)


@override_settings(**STATIC)
class LanguageAndPagesTests(TestCase):
    def setUp(self):
        cache.clear()
        patcher = mock.patch.object(views, "latest_release", return_value=None)
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_every_page_in_every_language(self):
        for prefix in ("", "/fr", "/zh-hans", "/ar", "/ary"):
            for page in ("/", "/about/", "/download/", "/demo/"):
                url = f"{prefix}{page}"
                self.assertEqual(self.client.get(url).status_code, 200, url)

    def test_pages_are_translated(self):
        self.assertContains(self.client.get("/"), "Know where every yuan, dirham and euro goes.")
        self.assertContains(self.client.get("/fr/"), "Sachez où part chaque yuan, dirham et euro.")
        self.assertContains(self.client.get("/ar/"), "اعرف أين يذهب كل يوان ودرهم ويورو.")
        self.assertContains(self.client.get("/ary/"), "عرف فين كيمشي كل يوان ودرهم وأورو.")
        self.assertContains(self.client.get("/zh-hans/"), "迪拉姆和欧元的去向")

    def test_arabic_and_darija_are_right_to_left(self):
        for prefix, direction in (("/ar/", "rtl"), ("/ary/", "rtl"), ("/fr/", "ltr"), ("/", "ltr")):
            self.assertContains(self.client.get(prefix), f'dir="{direction}"', msg_prefix=prefix)

    def test_language_switcher_links_to_the_same_page(self):
        html = self.client.get("/about/").content.decode()
        for url in ('href="/fr/about/"', 'href="/zh-hans/about/"', 'href="/ar/about/"', 'href="/ary/about/"'):
            self.assertIn(url, html)

    def test_footer_has_contacts_on_every_page(self):
        for page in ("/", "/about/", "/download/"):
            html = self.client.get(page).content.decode()
            self.assertIn("https://wa.me/8619805425523", html, page)
            self.assertIn("https://www.instagram.com/ayb_n_05/", html, page)
            self.assertIn("mailto:financetracker.security.auth@gmail.com", html, page)

    def test_whatsapp_message_is_in_the_visitors_language(self):
        html = self.client.get("/fr/").content.decode()
        self.assertIn("text=Bonjour%20Ayoub", html)

    def test_tour_video_has_subtitles_in_the_visitors_language(self):
        html = self.client.get("/ar/").content.decode()
        self.assertIn("website/video/tour.mp4", html)
        for code in ("en", "fr", "zh", "ar", "ary"):
            self.assertIn(f"website/video/tour.{code}.vtt", html)
        self.assertRegex(html, r'tour\.ar\.vtt" srclang="ar" label="[^"]+" default')
        self.assertNotRegex(html, r'tour\.en\.vtt" srclang="en" label="[^"]+" default')

    def test_no_engineering_link_left(self):
        for page in ("/", "/about/", "/download/"):
            self.assertNotContains(self.client.get(page), "/engineering/")

    def test_old_engineering_link_goes_home(self):
        self.assertRedirects(self.client.get("/engineering/"), "/", status_code=301)

    def test_demo_opens_the_app_in_the_visitors_language(self):
        self.assertContains(self.client.get("/ary/demo/"), "?lang=dar")
        self.assertContains(self.client.get("/zh-hans/demo/"), "?lang=zh")
        self.assertContains(self.client.get("/demo/"), "?lang=en")

    def test_api_is_not_language_prefixed(self):
        self.assertEqual(self.client.get("/api/health/").status_code, 200)
        self.assertEqual(self.client.get("/fr/api/health/").status_code, 404)
