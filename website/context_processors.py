from django.conf import settings
from django.urls import translate_url
from django.utils.translation import get_language


def languages(request):
    """Links to the current page in every language, for the language switcher."""
    current = get_language()
    path = request.get_full_path()
    return {
        "site_languages": [
            {
                "code": code,
                "name": name,
                "url": translate_url(path, code),
                "active": code == current,
            }
            for code, name in settings.LANGUAGES
        ]
    }
