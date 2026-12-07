import html

from django.conf import settings
from django.contrib.auth.hashers import check_password
from django.contrib.auth.models import User
from django.contrib.auth.password_validation import validate_password
from django.core.exceptions import ValidationError
from django.core.mail import send_mail
from django.db.models import Q
from rest_framework import generics, status, viewsets
from rest_framework.decorators import api_view, permission_classes, throttle_classes
from rest_framework.permissions import AllowAny, IsAuthenticated
from rest_framework.response import Response
from rest_framework.throttling import AnonRateThrottle

from .models import (
    Contact,
    EmailVerificationOTP,
    Expense,
    LedgerRepayment,
    SocialLedger,
    UserPreference,
    UserProfile,
)
from .serializers import (
    ContactSerializer,
    ExpenseSerializer,
    LedgerRepaymentSerializer,
    SocialLedgerSerializer,
    UserProfileSerializer,
)


@api_view(["GET"])
@permission_classes([AllowAny])
def health_check(request):
    """Lets the apps (and Render) check that the server is up."""
    return Response({"status": "ok"})


class AuthRateThrottle(AnonRateThrottle):
    """Limits sign-up / password-reset calls per IP (see REST_FRAMEWORK settings)."""
    scope = "auth"


def _wants_deleted(request):
    return str(request.query_params.get("include_deleted", "")).lower() in ("1", "true", "yes")


class SoftDeleteOwnedViewSet(viewsets.ModelViewSet):
    """Owner-scoped viewset that understands the recycle bin.

    * ``GET /api/<items>/`` lists active rows only (unchanged default), or every row
      including the recycle bin with ``?include_deleted=1``.
    * Detail routes (PATCH / DELETE / GET by id) always see recycle-bin rows, so the
      desktop app can restore (``is_deleted: false``) or permanently delete them.
      Before, these calls returned 404 and the change was silently lost.
    """
    permission_classes = [IsAuthenticated]

    def owned_queryset(self):
        raise NotImplementedError

    def get_queryset(self):
        qs = self.owned_queryset()
        if self.action == "list" and not _wants_deleted(self.request):
            qs = qs.filter(is_deleted=False)
        return qs

    def perform_create(self, serializer):
        serializer.save(user=self.request.user)


class ExpenseViewSet(SoftDeleteOwnedViewSet):
    serializer_class = ExpenseSerializer

    def owned_queryset(self):
        return Expense.objects.filter(user=self.request.user).order_by('-date', '-id')


class ContactViewSet(viewsets.ModelViewSet):
    serializer_class = ContactSerializer
    permission_classes = [IsAuthenticated]

    def get_queryset(self):
        return Contact.objects.filter(user=self.request.user).order_by('name')

    def perform_create(self, serializer):
        serializer.save(user=self.request.user)


class SocialLedgerViewSet(SoftDeleteOwnedViewSet):
    serializer_class = SocialLedgerSerializer

    def owned_queryset(self):
        return (
            SocialLedger.objects.filter(user=self.request.user)
            .select_related('contact')
            .prefetch_related('repayments')
            .order_by('-date', '-id')
        )


class LedgerRepaymentViewSet(viewsets.ModelViewSet):
    serializer_class = LedgerRepaymentSerializer
    permission_classes = [IsAuthenticated]

    def get_queryset(self):
        return LedgerRepayment.objects.filter(ledger__user=self.request.user)


class UserProfileAPIView(generics.RetrieveAPIView):
    serializer_class = UserProfileSerializer
    permission_classes = [IsAuthenticated]

    def get_object(self):
        profile, _created = UserProfile.objects.get_or_create(user=self.request.user)
        return profile


def _password_errors(password, user=None):
    try:
        validate_password(password, user=user)
    except ValidationError as exc:
        return " ".join(exc.messages)
    return None


def _send_otp_email(user, otp_code, subject, title, subtitle, footer_note):
    plain_message = (
        f"Hello {user.username},\n\n"
        f"Your 6-digit verification code is: {otp_code}\n"
        f"This code expires in 10 minutes.\n\n"
        f"If you did not request this, you can safely ignore this email."
    )
    html_message = build_otp_email_html(html.escape(user.username), otp_code, title, subtitle, footer_note)
    send_mail(
        subject,
        plain_message,
        settings.DEFAULT_FROM_EMAIL,
        [user.email],
        fail_silently=False,
        html_message=html_message,
    )


def build_otp_email_html(username, otp_code, title, subtitle, footer_note):
    return f"""
    <table width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#f8fafc; padding:40px 16px; font-family:-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;">
      <tr>
        <td align="center">
          <table width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:520px; background-color:#ffffff; border-radius:14px; border:1px solid #e2e8f0; overflow:hidden;">
            <!-- Subtle Top Brand Accent -->
            <tr>
              <td style="height:3px; background:linear-gradient(90deg, #06b6d4, #2563eb);"></td>
            </tr>

            <!-- Main Content (Left-Aligned, Executive) -->
            <tr>
              <td style="padding:36px 40px 32px 40px; text-align:left;">
                <div style="font-size:17px; font-weight:800; letter-spacing:-0.4px; color:#0f172a; margin-bottom:28px;">
                  Finance<span style="color:#0891b2;">Tracker</span>
                </div>

                <h1 style="margin:0 0 12px 0; font-size:22px; font-weight:700; letter-spacing:-0.4px; color:#0f172a;">
                  {title}
                </h1>

                <p style="margin:0 0 24px 0; font-size:15px; line-height:1.6; color:#475569;">
                  Hi <strong style="color:#0f172a;">{username}</strong>, {subtitle}
                </p>

                <!-- Clean Copy-Friendly Code Box -->
                <div style="background-color:#f1f5f9; border:1px solid #e2e8f0; border-radius:10px; padding:18px 24px; text-align:center; margin-bottom:24px;">
                  <span style="font-family:'SFMono-Regular', Consolas, 'Liberation Mono', Menlo, monospace; font-size:32px; font-weight:700; letter-spacing:10px; color:#0f172a; padding-left:10px;">
                    {otp_code}
                  </span>
                </div>

                <p style="margin:0; font-size:13px; line-height:1.6; color:#64748b;">
                  This code expires in <strong style="color:#334155;">10 minutes</strong>. {footer_note}
                </p>
              </td>
            </tr>

            <!-- Minimal Footer -->
            <tr>
              <td style="padding:18px 40px; background-color:#f8fafc; border-top:1px solid #e2e8f0; text-align:left;">
                <p style="margin:0; font-size:12px; color:#94a3b8;">
                  Finance Tracker Security &middot; Automated message, please do not reply.
                </p>
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
    """
  

@api_view(["POST"])
@permission_classes([AllowAny])
@throttle_classes([AuthRateThrottle])
def request_password_reset_otp(request):
    identifier = (request.data.get("email") or request.data.get("username") or "").strip()
    if not identifier:
        return Response({"error": "Please enter your email or username."}, status=status.HTTP_400_BAD_REQUEST)

    generic = {"message": "If an account matches, a 6-digit code has been sent."}
    user = User.objects.filter(
        Q(email__iexact=identifier) | Q(username__iexact=identifier), is_active=True
    ).first()
    if not user or not user.email:
        # Generic message so attackers can't guess which emails exist
        return Response(generic, status=status.HTTP_200_OK)

    otp_obj, _ = EmailVerificationOTP.objects.get_or_create(user=user)
    otp_obj.generate_otp()

    try:
        _send_otp_email(
            user, otp_obj.otp,
            "Finance Tracker: Your 6-Digit Verification Code",
            "Password Reset Code",
            "enter the 6-digit verification code below to reset your password:",
            "If you didn't request a password reset, you can safely ignore this email.",
        )
    except Exception:
        return Response({"error": "We couldn't send the email right now. Please try again later."},
                        status=status.HTTP_503_SERVICE_UNAVAILABLE)
    return Response(generic, status=status.HTTP_200_OK)


@api_view(["POST"])
@permission_classes([AllowAny])
@throttle_classes([AuthRateThrottle])
def confirm_password_reset_otp(request):
    identifier = (request.data.get("email") or request.data.get("username") or "").strip()
    entered_otp = (request.data.get("otp") or "").strip()
    new_password = request.data.get("new_password") or ""

    if not identifier or not entered_otp or not new_password:
        return Response({"error": "Email/username, 6-digit code, and new password are required."}, status=status.HTTP_400_BAD_REQUEST)

    user = User.objects.filter(
        Q(email__iexact=identifier) | Q(username__iexact=identifier), is_active=True
    ).first()
    otp_obj = EmailVerificationOTP.objects.filter(user=user).first() if user else None
    if not otp_obj:
        return Response({"error": "Invalid or expired verification code."}, status=status.HTTP_400_BAD_REQUEST)

    error = otp_obj.check_code(entered_otp)
    if error:
        return Response({"error": error}, status=status.HTTP_400_BAD_REQUEST)

    pref, _ = UserPreference.objects.get_or_create(user=user)
    pref_data = pref.data or {}
    history = pref_data.get("password_history", [])

    if check_password(new_password, user.password) or any(check_password(new_password, h) for h in history[-3:]):
        return Response({"error": "You cannot reuse any of your last 3 passwords."}, status=status.HTTP_400_BAD_REQUEST)

    password_error = _password_errors(new_password, user)
    if password_error:
        return Response({"error": password_error}, status=status.HTTP_400_BAD_REQUEST)

    # Save current password hash into history (keep last 3)
    if user.password:
        history.append(user.password)
        pref_data["password_history"] = history[-3:]
        pref.data = pref_data
        pref.save()

    user.set_password(new_password)
    user.save()
    otp_obj.delete()
    # Log out the desktop app everywhere: old API tokens stop working.
    from rest_framework.authtoken.models import Token
    Token.objects.filter(user=user).delete()

    return Response({"message": "Password updated successfully. You can now log in."}, status=status.HTTP_200_OK)


@api_view(["POST"])
@permission_classes([AllowAny])
@throttle_classes([AuthRateThrottle])
def register_user_api(request):
    username = (request.data.get("username") or "").strip()
    email = (request.data.get("email") or "").strip().lower()
    password = request.data.get("password") or ""

    if not username or not email or not password:
        return Response({"error": "Username, email, and password are required."}, status=status.HTTP_400_BAD_REQUEST)

    if User.objects.filter(username__iexact=username, is_active=True).exists():
        return Response({"error": "That username is already taken."}, status=status.HTTP_400_BAD_REQUEST)

    if User.objects.filter(email__iexact=email, is_active=True).exists():
        return Response({"error": "An account with this email already exists."}, status=status.HTTP_400_BAD_REQUEST)

    password_error = _password_errors(password, User(username=username, email=email))
    if password_error:
        return Response({"error": password_error}, status=status.HTTP_400_BAD_REQUEST)

    # Reuse unverified account if they retried, otherwise create a new inactive user
    user = User.objects.filter(Q(username__iexact=username) | Q(email__iexact=email), is_active=False).first()
    if user:
        user.username = username
        user.email = email
        user.set_password(password)
        user.save()
    else:
        user = User.objects.create_user(username=username, email=email, password=password, is_active=False)

    otp_obj, _ = EmailVerificationOTP.objects.get_or_create(user=user)
    otp_obj.generate_otp()

    try:
        _send_otp_email(
            user, otp_obj.otp,
            "Finance Tracker: Verify Your New Account",
            "Verify Your Account",
            "enter the 6-digit verification code below to activate your Finance Tracker vault:",
            "If you didn't create a Finance Tracker account, you can safely ignore this email.",
        )
    except Exception:
        return Response({"error": "We couldn't send the verification email right now. Please try again later."},
                        status=status.HTTP_503_SERVICE_UNAVAILABLE)
    return Response({"message": "Verification code sent to your email."}, status=status.HTTP_200_OK)


@api_view(["POST"])
@permission_classes([AllowAny])
@throttle_classes([AuthRateThrottle])
def verify_register_otp_api(request):
    email = (request.data.get("email") or "").strip().lower()
    entered_otp = (request.data.get("otp") or "").strip()

    if not email or not entered_otp:
        return Response({"error": "Email and 6-digit code are required."}, status=status.HTTP_400_BAD_REQUEST)

    user = User.objects.filter(email__iexact=email, is_active=False).first()
    otp_obj = EmailVerificationOTP.objects.filter(user=user).first() if user else None
    if not otp_obj:
        return Response({"error": "Invalid or expired verification code."}, status=status.HTTP_400_BAD_REQUEST)

    error = otp_obj.check_code(entered_otp)
    if error:
        if "expired" in error:
            error = "This code has expired. Please sign up again to get a new code."
        return Response({"error": error}, status=status.HTTP_400_BAD_REQUEST)

    user.is_active = True
    user.save()
    otp_obj.delete()

    return Response({"message": "Account verified! You can now sign in.", "username": user.username}, status=status.HTTP_200_OK)


@api_view(["GET", "PUT", "PATCH"])
@permission_classes([IsAuthenticated])
def user_preferences(request):
    """Desktop-app settings blob. Server-only keys (password history) are never exposed."""
    pref, _ = UserPreference.objects.get_or_create(user=request.user)
    if request.method != "GET":
        incoming = request.data.get("data", request.data)
        if not isinstance(incoming, dict):
            return Response({"error": "Expected a JSON object."}, status=status.HTTP_400_BAD_REQUEST)
        incoming = {k: v for k, v in incoming.items() if k not in UserPreference.PRIVATE_KEYS}
        pref.data = {**(pref.data or {}), **incoming}
        pref.save()
    return Response({"data": pref.public_data(), "updated_at": pref.updated_at})
