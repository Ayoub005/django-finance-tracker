from django.contrib import admin

from .models import (
    Contact,
    EmailVerificationOTP,
    Expense,
    LedgerRepayment,
    SocialLedger,
    UserPreference,
    UserProfile,
)


@admin.register(Expense)
class ExpenseAdmin(admin.ModelAdmin):
    list_display = ('date', 'user', 'category', 'amount', 'currency', 'amount_in_cny', 'is_deleted')
    list_filter = ('is_deleted', 'currency', 'category')
    search_fields = ('user__username', 'category', 'project', 'notes')


@admin.register(SocialLedger)
class SocialLedgerAdmin(admin.ModelAdmin):
    list_display = ('date', 'user', 'contact', 'transaction_type', 'amount', 'due_date', 'is_settled', 'is_deleted')
    list_filter = ('transaction_type', 'is_settled', 'is_deleted')
    search_fields = ('user__username', 'contact__name', 'description')


@admin.register(Contact)
class ContactAdmin(admin.ModelAdmin):
    list_display = ('name', 'user', 'created_at')
    search_fields = ('name', 'user__username')


@admin.register(UserProfile)
class UserProfileAdmin(admin.ModelAdmin):
    list_display = ('user', 'default_currency', 'timezone', 'trust_vault_reminders')


admin.site.register(LedgerRepayment)
admin.site.register(UserPreference)


@admin.register(EmailVerificationOTP)
class EmailVerificationOTPAdmin(admin.ModelAdmin):
    list_display = ('user', 'created_at', 'attempts')
    exclude = ('otp',)  # never show live codes in the admin
