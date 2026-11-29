from django.urls import path, include
from rest_framework.routers import DefaultRouter
from .api_views import (
    ExpenseViewSet,
    ContactViewSet,
    SocialLedgerViewSet,
    LedgerRepaymentViewSet,
    UserProfileAPIView,
    request_password_reset_otp,
    confirm_password_reset_otp,
    register_user_api,
    verify_register_otp_api,
)

router = DefaultRouter()
router.register(r'expenses', ExpenseViewSet, basename='api-expenses')
router.register(r'contacts', ContactViewSet, basename='api-contacts')
router.register(r'ledgers', SocialLedgerViewSet, basename='api-ledgers')
router.register(r'repayments', LedgerRepaymentViewSet, basename='api-repayments')

urlpatterns = [
    path('', include(router.urls)),
    path('profile/', UserProfileAPIView.as_view(), name='api-profile'),
    path('auth/request-otp/', request_password_reset_otp, name='api-request-otp'),
    path('auth/reset-password/', confirm_password_reset_otp, name='api-reset-password'),
    path('auth/register/', register_user_api, name='api-register'),
    path('auth/verify-register-otp/', verify_register_otp_api, name='api-verify-register-otp'),
]