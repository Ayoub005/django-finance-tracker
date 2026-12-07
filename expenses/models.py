import secrets
from datetime import timedelta

from django.conf import settings
from django.contrib.auth.models import User
from django.db import models
from django.db.models.signals import post_save
from django.dispatch import receiver
from django.utils import timezone

from .rates import to_cny

OTP_TTL_MINUTES = 10
OTP_MAX_ATTEMPTS = 5


def generate_otp_code():
    """Cryptographically secure 6-digit code."""
    return f"{secrets.randbelow(900000) + 100000}"


class EmailVerificationOTP(models.Model):
    user = models.OneToOneField(User, on_delete=models.CASCADE)
    otp = models.CharField(max_length=6)
    created_at = models.DateTimeField(auto_now_add=True)
    attempts = models.PositiveSmallIntegerField(default=0)

    def generate_otp(self):
        self.otp = generate_otp_code()
        self.created_at = timezone.now()
        self.attempts = 0
        self.save()

    def is_expired(self):
        return timezone.now() - self.created_at > timedelta(minutes=OTP_TTL_MINUTES)

    def check_code(self, entered):
        """Return None when the code is valid, otherwise an error message.

        Wrong guesses are counted; after OTP_MAX_ATTEMPTS the code is destroyed
        so a 6-digit code can't be brute-forced.
        """
        if self.is_expired():
            self.delete()
            return "This code has expired. Please request a new one."
        if not secrets.compare_digest(str(self.otp), str(entered or "").strip()):
            self.attempts += 1
            if self.attempts >= OTP_MAX_ATTEMPTS:
                self.delete()
                return "Too many incorrect attempts. Please request a new code."
            self.save(update_fields=["attempts"])
            return "Invalid or expired verification code."
        return None


class Expense(models.Model):
    CATEGORY_CHOICES = [
        ('Food & Dining', 'Food & Dining'),
        ('Housing & Utilities', 'Housing & Utilities'),
        ('Academics', 'Academics'),
        ('Transportation', 'Transportation'),
        ('Lifestyle & Entertainment', 'Lifestyle & Entertainment'),
    ]

    PAYMENT_CHOICES = [
        ('WeChat Pay', 'WeChat Pay'),
        ('Alipay', 'Alipay'),
        ('Bank Card', 'Bank Card'),
        ('Cash', 'Cash'),
    ]

    CURRENCY_CHOICES = [
        ('CNY', 'Chinese Yuan (Base)'),
        ('SGD', 'Singapore Dollar'),
        ('MAD', 'Moroccan Dirham'),
        ('EUR', 'Euro'),
        ('USD', 'US Dollar'),
    ]

    user = models.ForeignKey(User, on_delete=models.CASCADE, null=True, blank=True)
    amount = models.DecimalField(max_digits=10, decimal_places=2)
    currency = models.CharField(max_length=3, choices=CURRENCY_CHOICES, default='CNY')
    amount_in_cny = models.DecimalField(max_digits=10, decimal_places=2, default=0, editable=False)

    date = models.DateField(default=timezone.now)
    category = models.CharField(max_length=100)
    project = models.CharField(max_length=100, blank=True, null=True)
    payment_method = models.CharField(max_length=20, choices=PAYMENT_CHOICES, blank=True, null=True)
    notes = models.CharField(max_length=255, blank=True, null=True)
    receipt = models.FileField(upload_to='receipts/', blank=True, null=True)
    is_deleted = models.BooleanField(default=False)

    class Meta:
        ordering = ['-date']

    def save(self, *args, **kwargs):
        self.currency = (self.currency or 'CNY').upper()
        # Cached rates + request timeout: saving never blocks on a slow API.
        self.amount_in_cny = round(to_cny(self.amount, self.currency), 2)
        super().save(*args, **kwargs)

    def __str__(self):
        return f"{self.date} - {self.category} - {self.amount} {self.currency}"


class Contact(models.Model):
    user = models.ForeignKey(User, on_delete=models.CASCADE)
    name = models.CharField(max_length=100)
    created_at = models.DateTimeField(auto_now_add=True)

    def __str__(self):
        return self.name


class SocialLedger(models.Model):
    TYPE_CHOICES = (
        ('LENT', 'I lent them money (They owe me)'),
        ('BORROWED', 'I borrowed money (I owe them)'),
    )
    user = models.ForeignKey(User, on_delete=models.CASCADE)
    contact = models.ForeignKey(Contact, on_delete=models.CASCADE, related_name='ledgers')
    transaction_type = models.CharField(max_length=10, choices=TYPE_CHOICES)

    amount = models.DecimalField(max_digits=12, decimal_places=2)
    description = models.CharField(max_length=255)
    date = models.DateField(default=timezone.now)
    is_settled = models.BooleanField(default=False)
    receipt = models.FileField(upload_to='receipts/', blank=True, null=True)
    is_deleted = models.BooleanField(default=False)

    due_date = models.DateField(null=True, blank=True)

    def __str__(self):
        return f"{self.contact.name} - {self.get_transaction_type_display()} : {self.amount}"


class LedgerRepayment(models.Model):
    ledger = models.ForeignKey(SocialLedger, on_delete=models.CASCADE, related_name='repayments')
    amount = models.DecimalField(max_digits=12, decimal_places=2)
    date = models.DateField(default=timezone.now)
    notes = models.CharField(max_length=255, blank=True)

    def __str__(self):
        return f"Repayment of {self.amount} for {self.ledger.description}"


class UserProfile(models.Model):
    user = models.OneToOneField(User, on_delete=models.CASCADE, related_name='profile')
    image = models.ImageField(upload_to='avatars/', blank=True, null=True)

    # System Preferences
    default_currency = models.CharField(max_length=3, default='CNY')
    timezone = models.CharField(max_length=50, default='Asia/Shanghai')
    monthly_reports = models.BooleanField(default=True)
    trust_vault_reminders = models.BooleanField(default=False)

    phone_number = models.CharField(max_length=20, blank=True, null=True)
    occupation = models.CharField(max_length=100, blank=True, null=True)
    website = models.URLField(max_length=200, blank=True, null=True)
    bio = models.TextField(blank=True, null=True)

    def __str__(self):
        return self.user.username


@receiver(post_save, sender=User)
def ensure_user_profile(sender, instance, created, **kwargs):
    # get_or_create also repairs users that were imported without a profile
    # (previously `instance.profile.save()` crashed for them on every save).
    UserProfile.objects.get_or_create(user=instance)


class UserPreference(models.Model):
    # Keys inside `data` that clients may never read or write through the API.
    PRIVATE_KEYS = ("password_history",)

    user = models.OneToOneField(
        settings.AUTH_USER_MODEL,
        on_delete=models.CASCADE,
        related_name="preferences",
    )
    data = models.JSONField(default=dict, blank=True)
    updated_at = models.DateTimeField(auto_now=True)

    def public_data(self):
        return {k: v for k, v in (self.data or {}).items() if k not in self.PRIVATE_KEYS}

    def __str__(self):
        return f"Preferences for {self.user.username}"
