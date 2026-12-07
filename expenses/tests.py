from datetime import timedelta
from unittest import mock

from django.contrib.auth.models import User
from django.core import mail
from django.core.cache import cache
from django.test import TestCase, override_settings
from django.utils import timezone
from rest_framework.authtoken.models import Token
from rest_framework.test import APIClient

from .models import Contact, EmailVerificationOTP, Expense, LedgerRepayment, SocialLedger, UserPreference

TEST_SETTINGS = dict(
    EMAIL_BACKEND="django.core.mail.backends.locmem.EmailBackend",
    STORAGES={
        "default": {"BACKEND": "django.core.files.storage.InMemoryStorage"},
        "staticfiles": {"BACKEND": "django.contrib.staticfiles.storage.StaticFilesStorage"},
    },
    REST_FRAMEWORK={
        "DEFAULT_AUTHENTICATION_CLASSES": ["rest_framework.authentication.TokenAuthentication"],
        "DEFAULT_PERMISSION_CLASSES": ["rest_framework.permissions.IsAuthenticated"],
        "DEFAULT_THROTTLE_RATES": {"auth": "1000/hour"},
    },
    CRON_SECRET="test-cron-secret",
)

FIXED_RATES = {"CNY": 1.0, "USD": 7.0, "EUR": 8.0, "MAD": 0.7, "SGD": 5.0}


class no_network_rates:
    """Patch the exchange-rate lookup everywhere it is imported (no HTTP in tests)."""
    def __init__(self):
        self.patchers = [
            mock.patch(target, return_value=dict(FIXED_RATES))
            for target in ("expenses.rates.get_live_exchange_rates", "expenses.views.get_live_exchange_rates")
        ]

    def start(self):
        for p in self.patchers:
            p.start()

    def stop(self):
        for p in self.patchers:
            p.stop()


@override_settings(**TEST_SETTINGS)
class ApiTestCase(TestCase):
    def setUp(self):
        self.rates = no_network_rates()
        self.rates.start()
        self.addCleanup(self.rates.stop)
        self.alice = User.objects.create_user("alice", "alice@example.com", "S3cure-pass-123")
        self.bob = User.objects.create_user("bob", "bob@example.com", "S3cure-pass-456")
        self.client = APIClient()
        self.client.credentials(HTTP_AUTHORIZATION=f"Token {Token.objects.create(user=self.alice).key}")

    def make_expense(self, user=None, **kw):
        data = dict(user=user or self.alice, amount=10, currency="CNY", category="Food & Dining")
        data.update(kw)
        return Expense.objects.create(**data)


class ExpenseSyncTests(ApiTestCase):
    def test_list_hides_recycle_bin_by_default(self):
        self.make_expense()
        self.make_expense(is_deleted=True)
        self.assertEqual(len(self.client.get("/api/expenses/").json()), 1)

    def test_include_deleted_returns_everything(self):
        self.make_expense()
        self.make_expense(is_deleted=True)
        rows = self.client.get("/api/expenses/?include_deleted=1").json()
        self.assertEqual(len(rows), 2)
        self.assertEqual(sorted(r["is_deleted"] for r in rows), [False, True])

    def test_restore_from_recycle_bin_reaches_server(self):
        exp = self.make_expense(is_deleted=True)
        res = self.client.patch(f"/api/expenses/{exp.id}/", {"is_deleted": False}, format="json")
        self.assertEqual(res.status_code, 200)
        exp.refresh_from_db()
        self.assertFalse(exp.is_deleted)

    def test_permanent_delete_of_recycle_bin_row(self):
        exp = self.make_expense(is_deleted=True)
        self.assertEqual(self.client.delete(f"/api/expenses/{exp.id}/").status_code, 204)
        self.assertFalse(Expense.objects.filter(id=exp.id).exists())

    def test_cannot_touch_other_users_expense(self):
        other = self.make_expense(user=self.bob)
        self.assertEqual(self.client.patch(f"/api/expenses/{other.id}/", {"amount": 1}, format="json").status_code, 404)
        self.assertEqual(self.client.delete(f"/api/expenses/{other.id}/").status_code, 404)

    def test_custom_currency_is_accepted_and_converted(self):
        res = self.client.post("/api/expenses/", {
            "amount": "10", "currency": "usd", "date": "2026-12-01", "category": "Travel",
        }, format="json")
        self.assertEqual(res.status_code, 201, res.content)
        self.assertEqual(res.json()["currency"], "USD")
        self.assertEqual(float(res.json()["amount_in_cny"]), 70.0)

    def test_rejects_non_positive_amount(self):
        res = self.client.post("/api/expenses/", {
            "amount": "0", "currency": "CNY", "date": "2026-12-01", "category": "Food",
        }, format="json")
        self.assertEqual(res.status_code, 400)


class LedgerSecurityTests(ApiTestCase):
    def test_cannot_attach_ledger_to_someone_elses_contact(self):
        bobs_contact = Contact.objects.create(user=self.bob, name="Carol")
        res = self.client.post("/api/ledgers/", {
            "contact": bobs_contact.id, "transaction_type": "LENT", "amount": "50",
            "date": "2026-12-01", "description": "x",
        }, format="json")
        self.assertEqual(res.status_code, 400)

    def test_cannot_add_repayment_to_someone_elses_ledger(self):
        contact = Contact.objects.create(user=self.bob, name="Carol")
        ledger = SocialLedger.objects.create(user=self.bob, contact=contact, transaction_type="LENT",
                                             amount=50, description="x")
        res = self.client.post("/api/repayments/", {"ledger": ledger.id, "amount": "5", "date": "2026-12-01"},
                               format="json")
        self.assertEqual(res.status_code, 400)
        self.assertFalse(LedgerRepayment.objects.exists())

    def test_restore_deleted_ledger(self):
        contact = Contact.objects.create(user=self.alice, name="Dan")
        ledger = SocialLedger.objects.create(user=self.alice, contact=contact, transaction_type="LENT",
                                             amount=20, description="x", is_deleted=True)
        res = self.client.patch(f"/api/ledgers/{ledger.id}/", {"is_deleted": False}, format="json")
        self.assertEqual(res.status_code, 200)


class PreferencesTests(ApiTestCase):
    def test_password_history_is_never_exposed_or_overwritten(self):
        UserPreference.objects.create(user=self.alice, data={"password_history": ["hash"], "theme": "dark"})
        body = self.client.get("/api/preferences/").json()
        self.assertNotIn("password_history", body["data"])
        self.assertEqual(body["data"]["theme"], "dark")

        self.client.put("/api/preferences/", {"data": {"password_history": [], "lang": "fr"}}, format="json")
        stored = UserPreference.objects.get(user=self.alice).data
        self.assertEqual(stored["password_history"], ["hash"])
        self.assertEqual(stored["lang"], "fr")


@override_settings(**TEST_SETTINGS)
class OtpTests(TestCase):
    def setUp(self):
        cache.clear()  # reset the per-IP rate limit between tests
        self.client = APIClient()
        self.user = User.objects.create_user("eve", "eve@example.com", "Old-pass-12345")

    def request_code(self):
        res = self.client.post("/api/auth/request-otp/", {"email": "eve@example.com"}, format="json")
        self.assertEqual(res.status_code, 200)
        return EmailVerificationOTP.objects.get(user=self.user)

    def reset(self, otp, password="Brand-new-pass-987"):
        return self.client.post("/api/auth/reset-password/", {
            "email": "eve@example.com", "otp": otp, "new_password": password,
        }, format="json")

    def test_code_is_destroyed_after_too_many_wrong_guesses(self):
        otp = self.request_code()
        wrong = "000000" if otp.otp != "000000" else "111111"
        for _ in range(5):
            self.assertEqual(self.reset(wrong).status_code, 400)
        # Even the correct code no longer works.
        self.assertEqual(self.reset(otp.otp).status_code, 400)
        self.assertFalse(EmailVerificationOTP.objects.filter(user=self.user).exists())

    def test_expired_code_rejected(self):
        otp = self.request_code()
        EmailVerificationOTP.objects.filter(pk=otp.pk).update(created_at=timezone.now() - timedelta(minutes=11))
        self.assertEqual(self.reset(otp.otp).status_code, 400)

    def test_successful_reset_revokes_desktop_tokens(self):
        Token.objects.create(user=self.user)
        otp = self.request_code()
        self.assertEqual(self.reset(otp.otp).status_code, 200)
        self.user.refresh_from_db()
        self.assertTrue(self.user.check_password("Brand-new-pass-987"))
        self.assertFalse(Token.objects.filter(user=self.user).exists())
        self.assertEqual(len(mail.outbox), 1)

    def test_weak_password_rejected_on_signup(self):
        res = self.client.post("/api/auth/register/", {
            "username": "newbie", "email": "n@example.com", "password": "123456",
        }, format="json")
        self.assertEqual(res.status_code, 400)


@override_settings(**TEST_SETTINGS)
class WebsiteTests(TestCase):
    def setUp(self):
        self.rates = no_network_rates()
        self.rates.start()
        self.addCleanup(self.rates.stop)
        self.user = User.objects.create_user("frank", "frank@example.com", "Frank-pass-123")
        self.client.force_login(self.user)

    def test_delete_requires_post(self):
        exp = Expense.objects.create(user=self.user, amount=5, category="Food")
        self.assertEqual(self.client.get(f"/delete/{exp.id}/").status_code, 405)
        exp.refresh_from_db()
        self.assertFalse(exp.is_deleted)
        self.client.post(f"/delete/{exp.id}/")
        exp.refresh_from_db()
        self.assertTrue(exp.is_deleted)

    def test_reminder_toggle_is_saved(self):
        res = self.client.post("/api/update-preferences/", {
            "currency": "EUR", "timezone": "Europe/Paris",
            "monthly_reports": False, "trust_vault_reminders": True,
        }, content_type="application/json")
        self.assertTrue(res.json()["success"])
        self.user.profile.refresh_from_db()
        self.assertTrue(self.user.profile.trust_vault_reminders)
        self.assertFalse(self.user.profile.monthly_reports)
        self.assertEqual(self.user.profile.default_currency, "EUR")

    def test_settings_page_shows_saved_timezone(self):
        self.user.profile.timezone = "Europe/Paris"
        self.user.profile.save()
        res = self.client.get("/settings/")
        self.assertEqual(res.context["current_tz"], "Europe/Paris")

    def test_dashboard_renders(self):
        Expense.objects.create(user=self.user, amount=5, currency="USD", category="Food",
                               date=timezone.now().date())
        self.assertEqual(self.client.get("/dashboard/").status_code, 200)

    def test_cron_endpoint_needs_secret(self):
        self.assertEqual(self.client.get("/api/trigger-reminders/?cron_key=wrong").status_code, 401)
        self.assertEqual(self.client.get("/api/trigger-reminders/?cron_key=test-cron-secret").status_code, 200)
