from django.conf import settings
from django.conf.urls.static import static
from django.conf.urls.i18n import i18n_patterns
from django.contrib import admin
from django.urls import include, path
from rest_framework.authtoken.views import obtain_auth_token

from expenses import api_views

urlpatterns = [
    # ---------- REST API (used by the desktop app, later the mobile apps) ----------
    path("api/health/", api_views.health_check, name="health_check"),
    path("api/preferences/", api_views.user_preferences, name="user_preferences"),
    path("api/login/", obtain_auth_token, name="api_login"),
    path("api/", include("expenses.api_urls")),

    # ---------- Admin (site owner only) ----------
    path("admin-control/", admin.site.urls),
]

# ---------- Public welcome website, in 5 languages ----------
# English has no prefix (/about/); others do (/fr/about/, /ar/about/ ...).
urlpatterns += i18n_patterns(
    path("", include("website.urls")),
    prefix_default_language=False,
)

# Local media is only served in development; production uses Cloudinary.
if settings.DEBUG:
    urlpatterns += static(settings.MEDIA_URL, document_root=settings.MEDIA_ROOT)
