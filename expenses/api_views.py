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
from .models import EmailVerificationOTP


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
    <div style="font-family: 'Segoe UI', Arial, sans-serif; background:#0f172a; padding:32px; color:#f8fafc;">
      <div style="max-width:480px; margin:0 auto; background:#1e293b; border-radius:16px; padding:32px; border:1px solid #334155;">
        <h2 style="margin:0 0 8px; color:#22d3ee;">Finance Tracker Security</h2>
        <p style="color:#cbd5e1; font-size:14px;">Hello <strong>{user.username}</strong>, use the code below to reset your password:</p>
        <div style="text-align:center; margin:28px 0;">
          <span style="display:inline-block; background:#06b6d4; color:#0f172a; font-size:30px; font-weight:800; letter-spacing:10px; padding:14px 24px 14px 34px; border-radius:12px;">
            {otp_obj.otp}
          </span>
        </div>
        <p style="color:#94a3b8; font-size:12px; margin:0;">Expires in 10 minutes. If you didn't request this, ignore this email.</p>
      </div>
    </div>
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

    try:
        validate_password(new_password, user=user)
    except ValidationError as e:
        return Response({"error": " ".join(e.messages)}, status=status.HTTP_400_BAD_REQUEST)

    user.set_password(new_password)
    user.save()
    otp_obj.delete()

    return Response({"message": "Password updated successfully. You can now log in."}, status=status.HTTP_200_OK)