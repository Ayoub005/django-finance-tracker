import re

from rest_framework import serializers

from .models import Contact, Expense, LedgerRepayment, SocialLedger, UserProfile


def _request_user(serializer):
    request = serializer.context.get("request")
    return getattr(request, "user", None)


class ExpenseSerializer(serializers.ModelSerializer):
    # The desktop app lets users add any ISO currency, so accept any 3-letter code
    # instead of only the 5 built-in choices (previously those expenses were rejected
    # with HTTP 400 and stayed stuck in "Sync Error" forever).
    currency = serializers.CharField(max_length=3, required=False, default="CNY")

    class Meta:
        model = Expense
        fields = [
            'id', 'amount', 'currency', 'amount_in_cny', 'date',
            'category', 'project', 'payment_method', 'notes',
            'receipt', 'is_deleted'
        ]
        read_only_fields = ['id', 'amount_in_cny']

    def validate_currency(self, value):
        value = (value or "CNY").strip().upper()
        if not re.fullmatch(r"[A-Z]{3}", value):
            raise serializers.ValidationError("Currency must be a 3-letter ISO code.")
        return value

    def validate_amount(self, value):
        if value <= 0:
            raise serializers.ValidationError("Amount must be greater than zero.")
        return value


class ContactSerializer(serializers.ModelSerializer):
    class Meta:
        model = Contact
        fields = ['id', 'name', 'created_at']
        read_only_fields = ['id', 'created_at']

    def validate_name(self, value):
        value = (value or "").strip()
        if not value:
            raise serializers.ValidationError("Contact name cannot be empty.")
        return value


class LedgerRepaymentSerializer(serializers.ModelSerializer):
    class Meta:
        model = LedgerRepayment
        fields = ['id', 'ledger', 'amount', 'date', 'notes']
        read_only_fields = ['id']

    def validate_ledger(self, ledger):
        # Users may only add repayments to their own ledgers.
        if ledger.user_id != getattr(_request_user(self), "id", None):
            raise serializers.ValidationError("Ledger not found.")
        return ledger

    def validate_amount(self, value):
        if value <= 0:
            raise serializers.ValidationError("Amount must be greater than zero.")
        return value


class SocialLedgerSerializer(serializers.ModelSerializer):
    contact_name = serializers.CharField(source='contact.name', read_only=True)
    repayments = LedgerRepaymentSerializer(many=True, read_only=True)

    class Meta:
        model = SocialLedger
        fields = [
            'id', 'contact', 'contact_name', 'transaction_type',
            'amount', 'description', 'date', 'is_settled',
            'receipt', 'is_deleted', 'due_date', 'repayments'
        ]
        read_only_fields = ['id']

    def validate_contact(self, contact):
        # Users may only link ledgers to their own contacts.
        if contact.user_id != getattr(_request_user(self), "id", None):
            raise serializers.ValidationError("Contact not found.")
        return contact

    def validate_amount(self, value):
        if value <= 0:
            raise serializers.ValidationError("Amount must be greater than zero.")
        return value


class UserProfileSerializer(serializers.ModelSerializer):
    username = serializers.CharField(source='user.username', read_only=True)
    email = serializers.EmailField(source='user.email', read_only=True)

    class Meta:
        model = UserProfile
        fields = [
            'username', 'email', 'image', 'default_currency',
            'timezone', 'monthly_reports', 'trust_vault_reminders',
            'phone_number', 'occupation', 'website', 'bio'
        ]

    def validate_default_currency(self, value):
        value = (value or "CNY").strip().upper()
        if not re.fullmatch(r"[A-Z]{3}", value):
            raise serializers.ValidationError("Currency must be a 3-letter ISO code.")
        return value
