from django.contrib.auth.hashers import check_password
from django.core.exceptions import ValidationError
from django.utils.translation import gettext as _


class PreventPasswordReuseValidator:
    """Rejects a new password that is the same as the current one."""

    def validate(self, password, user=None):
        if user and user.pk and check_password(password, user.password):
            raise ValidationError(
                _("For your security, you cannot use your current password. Please choose a new one."),
                code='password_reused',
            )

    def get_help_text(self):
        return _("Your new password cannot be the same as your current password.")
