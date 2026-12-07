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
        self.assertEqual(html.count("Coming soon"), 3)

    @mock.patch.object(views, "latest_release", return_value=FAKE_RELEASE)
    def test_download_links_point_to_release_files(self, _):
        html = self.client.get("/download/").content.decode()
        self.assertIn("https://example.com/win.exe", html)
        self.assertIn("https://example.com/arm.dmg", html)
        self.assertIn("Version 1.0.0", html)
        self.assertEqual(html.count("Coming soon"), 1)  # Intel build missing in this fake release

    def test_old_app_pages_are_gone(self):
        for url in ("/dashboard/", "/vault/", "/settings/", "/login/", "/register/", "/recycle-bin/"):
            self.assertEqual(self.client.get(url).status_code, 404, url)

    def test_github_failure_does_not_break_the_page(self):
        import requests
        with mock.patch.object(views.requests, "get", side_effect=requests.ConnectionError):
            self.assertIsNone(views.latest_release())
            self.assertEqual(self.client.get("/download/").status_code, 200)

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
