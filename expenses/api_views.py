from rest_framework import viewsets, generics
from rest_framework.permissions import IsAuthenticated
from .models import Expense, Contact, SocialLedger, LedgerRepayment
from .serializers import (
    ExpenseSerializer,
    ContactSerializer,
    SocialLedgerSerializer,
    LedgerRepaymentSerializer,
    UserProfileSerializer,
)
from datetime import timedelta
from django.conf import settings
from django.contrib.auth.models import User
from django.contrib.auth.password_validation import validate_password
from django.core.exceptions import ValidationError
from django.core.mail import send_mail
from django.db.models import Q
from django.utils import timezone
from rest_framework import status
from rest_framework.decorators import api_view, permission_classes
from rest_framework.permissions import AllowAny
from rest_framework.response import Response
from django.contrib.auth.hashers import check_password
from .models import EmailVerificationOTP, UserPreference


class ExpenseViewSet(viewsets.ModelViewSet):
    serializer_class = ExpenseSerializer
    permission_classes = [IsAuthenticated]

    def get_queryset(self):
        return Expense.objects.filter(user=self.request.user, is_deleted=False)

    def perform_create(self, serializer):
        serializer.save(user=self.request.user)


class ContactViewSet(viewsets.ModelViewSet):
    serializer_class = ContactSerializer
    permission_classes = [IsAuthenticated]

    def get_queryset(self):
        return Contact.objects.filter(user=self.request.user)

    def perform_create(self, serializer):
        serializer.save(user=self.request.user)


class SocialLedgerViewSet(viewsets.ModelViewSet):
    serializer_class = SocialLedgerSerializer
    permission_classes = [IsAuthenticated]

    def get_queryset(self):
        return SocialLedger.objects.filter(user=self.request.user, is_deleted=False)

    def perform_create(self, serializer):
        serializer.save(user=self.request.user)


class LedgerRepaymentViewSet(viewsets.ModelViewSet):
    serializer_class = LedgerRepaymentSerializer
    permission_classes = [IsAuthenticated]

    def get_queryset(self):
        return LedgerRepayment.objects.filter(ledger__user=self.request.user)


class UserProfileAPIView(generics.RetrieveUpdateAPIView):
    serializer_class = UserProfileSerializer
    permission_classes = [IsAuthenticated]

    def get_object(self):
        return self.request.user.profile
    

@api_view(["POST"])
@permission_classes([AllowAny])
def request_password_reset_otp(request):
    identifier = (request.data.get("email") or request.data.get("username") or "").strip()
    if not identifier:
        return Response({"error": "Please enter your email or username."}, status=status.HTTP_400_BAD_REQUEST)

    user = User.objects.filter(Q(email__iexact=identifier) | Q(username__iexact=identifier)).first()
    if not user or not user.email:
        # Generic message so attackers can't guess which emails exist
        return Response({"message": "If an account matches, a 6-digit code has been sent."}, status=status.HTTP_200_OK)

    otp_obj, _ = EmailVerificationOTP.objects.get_or_create(user=user)
    otp_obj.generate_otp()

    subject = "Finance Tracker: Your 6-Digit Verification Code"
    plain_message = (
        f"Hello {user.username},\n\n"
        f"Your 6-digit verification code is: {otp_obj.otp}\n"
        f"This code expires in 10 minutes.\n\n"
        f"If you did not request this, you can safely ignore this email."
    )
    html_message = f"""
    <table width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#0b1120; padding:24px 12px; font-family:-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Arial, sans-serif;">
      <tr>
        <td align="center">
          <table width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:440px; background-color:#111827; border:1px solid #1f2937; border-radius:16px; padding:28px 20px;">
            <tr>
              <td align="center" style="padding-bottom:12px;">
                <span style="font-size:20px; font-weight:800; color:#ffffff; letter-spacing:-0.3px;">
                  Finance<span style="color:#06b6d4;">Tracker</span>
                </span>
              </td>
            </tr>
            <tr>
              <td align="center" style="color:#94a3b8; font-size:14px; line-height:1.5; padding-bottom:22px;">
                Hello <strong style="color:#f8fafc;">{user.username}</strong>, use this code to reset your password:
              </td>
            </tr>
            <tr>
              <td align="center" style="padding-bottom:22px;">
                <div style="background-color:#06b6d4; color:#0f172a; font-size:26px; font-weight:800; letter-spacing:6px; padding:14px 16px; border-radius:12px; text-align:center;">
                  {otp_obj.otp}
                </div>
              </td>
            </tr>
            <tr>
              <td align="center" style="color:#64748b; font-size:12px; line-height:1.5;">
                Expires in 10 minutes. Ignore this email if you didn't request it.
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
    """

    try:
        send_mail(
            subject,
            plain_message,
            settings.DEFAULT_FROM_EMAIL,
            [user.email],
            fail_silently=False,
            html_message=html_message,
        )
        return Response({"message": "If an account matches, a 6-digit code has been sent."}, status=status.HTTP_200_OK)
    except Exception as e:
        return Response({"error": f"Failed to send email: {str(e)}"}, status=status.HTTP_500_INTERNAL_SERVER_ERROR)


@api_view(["POST"])
@permission_classes([AllowAny])
def confirm_password_reset_otp(request):
    identifier = (request.data.get("email") or request.data.get("username") or "").strip()
    entered_otp = (request.data.get("otp") or "").strip()
    new_password = request.data.get("new_password") or ""

    if not identifier or not entered_otp or not new_password:
        return Response({"error": "Email/username, 6-digit code, and new password are required."}, status=status.HTTP_400_BAD_REQUEST)

    user = User.objects.filter(Q(email__iexact=identifier) | Q(username__iexact=identifier)).first()
    if not user:
        return Response({"error": "Invalid or expired verification code."}, status=status.HTTP_400_BAD_REQUEST)

    otp_obj = EmailVerificationOTP.objects.filter(user=user).first()
    if not otp_obj or otp_obj.otp != entered_otp:
        return Response({"error": "Invalid or expired verification code."}, status=status.HTTP_400_BAD_REQUEST)

    # 10-minute expiration check
    if timezone.now() - otp_obj.created_at > timedelta(minutes=10):
        otp_obj.delete()
        return Response({"error": "This code has expired. Please request a new one."}, status=status.HTTP_400_BAD_REQUEST)

    if len(new_password) < 6:
        return Response({"error": "Password must be at least 6 characters."}, status=status.HTTP_400_BAD_REQUEST)

    pref, _ = UserPreference.objects.get_or_create(user=user)
    pref_data = pref.data or {}
    history = pref_data.get("password_history", [])

    if check_password(new_password, user.password) or any(check_password(new_password, h) for h in history[-3:]):
        return Response({"error": "You cannot reuse any of your last 3 passwords."}, status=status.HTTP_400_BAD_REQUEST)

    # Save current password hash into history (keep last 3)
    if user.password:
        history.append(user.password)
        pref_data["password_history"] = history[-3:]
        pref.data = pref_data
        pref.save()

    user.set_password(new_password)
    user.save()
    otp_obj.delete()

    return Response({"message": "Password updated successfully. You can now log in."}, status=status.HTTP_200_OK)



@api_view(["POST"])
@permission_classes([AllowAny])
def register_user_api(request):
    username = (request.data.get("username") or "").strip()
    email = (request.data.get("email") or "").strip().lower()
    password = request.data.get("password") or ""

    if not username or not email or not password:
        return Response({"error": "Username, email, and password are required."}, status=status.HTTP_400_BAD_REQUEST)

    if len(password) < 6:
        return Response({"error": "Password must be at least 6 characters."}, status=status.HTTP_400_BAD_REQUEST)

    if User.objects.filter(username__iexact=username, is_active=True).exists():
        return Response({"error": "That username is already taken."}, status=status.HTTP_400_BAD_REQUEST)

    if User.objects.filter(email__iexact=email, is_active=True).exists():
        return Response({"error": "An account with this email already exists."}, status=status.HTTP_400_BAD_REQUEST)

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

    subject = "Finance Tracker: Verify Your New Account"
    plain_message = f"Hello {user.username},\n\nYour 6-digit verification code is: {otp_obj.otp}\nExpires in 10 minutes."
    html_message = f"""
    <table width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#0b1120; padding:24px 12px; font-family:-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Arial, sans-serif;">
      <tr>
        <td align="center">
          <table width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:440px; background-color:#111827; border:1px solid #1f2937; border-radius:16px; padding:28px 20px;">
            <tr>
              <td align="center" style="padding-bottom:12px;">
                <span style="font-size:20px; font-weight:800; color:#ffffff; letter-spacing:-0.3px;">
                  Finance<span style="color:#06b6d4;">Tracker</span>
                </span>
              </td>
            </tr>
            <tr>
              <td align="center" style="color:#94a3b8; font-size:14px; line-height:1.5; padding-bottom:22px;">
                Welcome <strong style="color:#f8fafc;">{user.username}</strong>! Enter this 6-digit code to activate your account:
              </td>
            </tr>
            <tr>
              <td align="center" style="padding-bottom:22px;">
                <div style="background-color:#06b6d4; color:#0f172a; font-size:26px; font-weight:800; letter-spacing:6px; padding:14px 16px; border-radius:12px; text-align:center;">
                  {otp_obj.otp}
                </div>
              </td>
            </tr>
            <tr>
              <td align="center" style="color:#64748b; font-size:12px; line-height:1.5;">
                Expires in 10 minutes. Ignore this email if you didn't sign up.
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
    """

    try:
        send_mail(
            subject,
            plain_message,
            settings.DEFAULT_FROM_EMAIL,
            [user.email],
            fail_silently=False,
            html_message=html_message,
        )
        return Response({"message": "Verification code sent to your email."}, status=status.HTTP_200_OK)
    except Exception as e:
        return Response({"error": f"Failed to send email: {str(e)}"}, status=status.HTTP_500_INTERNAL_SERVER_ERROR)


@api_view(["POST"])
@permission_classes([AllowAny])
def verify_register_otp_api(request):
    email = (request.data.get("email") or "").strip().lower()
    entered_otp = (request.data.get("otp") or "").strip()

    if not email or not entered_otp:
        return Response({"error": "Email and 6-digit code are required."}, status=status.HTTP_400_BAD_REQUEST)

    user = User.objects.filter(email__iexact=email, is_active=False).first()
    if not user:
        return Response({"error": "Invalid or expired verification code."}, status=status.HTTP_400_BAD_REQUEST)

    otp_obj = EmailVerificationOTP.objects.filter(user=user).first()
    if not otp_obj or otp_obj.otp != entered_otp:
        return Response({"error": "Invalid or expired verification code."}, status=status.HTTP_400_BAD_REQUEST)

    if timezone.now() - otp_obj.created_at > timedelta(minutes=10):
        otp_obj.delete()
        return Response({"error": "This code has expired. Please sign up again to get a new code."}, status=status.HTTP_400_BAD_REQUEST)

    user.is_active = True
    user.save()
    otp_obj.delete()

    return Response({"message": "Account verified! You can now sign in.", "username": user.username}, status=status.HTTP_200_OK)