"""Shared exchange-rate helper.

All rates are expressed as "how many CNY one unit of the currency is worth"
(e.g. USD -> 7.2), so converting to CNY is always ``amount * rate``.
"""
import logging

import requests
from django.core.cache import cache

logger = logging.getLogger(__name__)

RATES_CACHE_KEY = "live_currency_rates_v2"
RATES_CACHE_SECONDS = 12 * 60 * 60
RATES_URL = "https://open.er-api.com/v6/latest/CNY"

# Used only when the rate API is unreachable.
FALLBACK_RATES = {"CNY": 1.0, "MAD": 0.72, "EUR": 7.85, "USD": 7.20, "SGD": 5.35}


def get_live_exchange_rates():
    """Return {currency_code: CNY per 1 unit}, cached for 12 hours."""
    rates = cache.get(RATES_CACHE_KEY)
    if rates:
        return rates

    try:
        response = requests.get(RATES_URL, timeout=5, headers={"User-Agent": "FinanceTracker/1.0"})
        response.raise_for_status()
        api_rates = response.json().get("rates", {}) or {}
        rates = {
            code.upper(): 1.0 / float(value)
            for code, value in api_rates.items()
            if value and float(value) > 0
        }
        rates["CNY"] = 1.0
        cache.set(RATES_CACHE_KEY, rates, RATES_CACHE_SECONDS)
        return rates
    except (requests.RequestException, ValueError, TypeError) as exc:
        logger.warning("Exchange-rate API unavailable, using fallback rates: %s", exc)
        return dict(FALLBACK_RATES)


def to_cny(amount, currency, rates=None):
    """Convert an amount in ``currency`` to CNY. Unknown currencies are left unchanged."""
    currency = (currency or "CNY").upper()
    if currency == "CNY":
        return float(amount)
    rates = rates or get_live_exchange_rates()
    rate = rates.get(currency) or FALLBACK_RATES.get(currency)
    return float(amount) * rate if rate else float(amount)
