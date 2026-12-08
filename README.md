# Finance Tracker — Server & Website

This repository is the **server** behind the Finance Tracker apps, and the **public
website** that introduces them.

- **Website** (`website/`), in English, French, Chinese, Arabic and Darija:
  - **Home**: the app on a laptop and phone, currency ticker, feature tiles, a 95-second
    tour video with subtitles in all 5 languages, globe + live currency converter, FAQ
  - **Live demo** (`/demo/`): the real app running in the browser with example data
  - **About** (short story, roadmap, your data, contact) and **Download** (links to the newest installers published by the
    [desktop app repo](https://github.com/Ayoub005/django-finance-tracker-exe)'s GitHub Releases)
- **API** (`expenses/`): accounts, sign-up with email codes, and sync for the desktop and
  Android apps (and the future iPhone app).
- **Contact**: WhatsApp, Instagram and email in every page footer, plus a WhatsApp button.
- **Admin** (`/admin-control/`): for the site owner.

## Run locally

```bash
python -m venv venv && source venv/bin/activate   # Windows: venv\Scripts\activate
pip install -r requirements.txt
cp .env.example .env        # fill in the values; set DEBUG=True for local http
python manage.py migrate
python manage.py runserver
```

Open http://127.0.0.1:8000 (or /fr/, /zh-hans/, /ar/, /ary/). Run the tests with
`python manage.py test expenses website`.

## Changing website text (translations)

All website text is in the templates, wrapped in `{% translate %}`. After changing text:

```bash
pip install -r requirements-dev.txt
python scripts/extract_messages.py      # collects every sentence into locale/messages.json
# add or update the translation in locale/src/fr.json, zh_Hans.json, ar.json, ary.json
python scripts/build_translations.py    # checks them and builds the .po/.mo files
```

The build refuses a translation that drops a link, a bold word or a `%(name)s` placeholder.
The `.po` files can also be edited with Poedit.

## Updating the live demo

The demo is a copy of the desktop app's interface (`website/static/website/demo/`).
After changing the desktop app, refresh it with:

```bash
python scripts/update_demo.py ../django-finance-tracker-exe
```

It swaps in an in-memory database and a simulated server (`website/demo_overrides/`),
so the demo never touches real accounts.

## Deploying on Render

Set every variable from `.env.example` in the Render dashboard, and make sure
`python manage.py migrate` runs on deploy.

## API used by the apps

| Endpoint | Purpose |
| --- | --- |
| `POST /api/login/` | Username/email + password → token |
| `/api/expenses/`, `/api/ledgers/`, `/api/contacts/`, `/api/repayments/` | Create, read, update and delete (token auth) |
| `GET /api/expenses/?include_deleted=1` | Also returns recycle-bin rows, used by sync |
| `GET/PUT /api/preferences/` | App settings (categories, currencies, budget, recurring bills…) |
| `GET /api/profile/` | Username, email and avatar |
| `/api/auth/register/`, `verify-register-otp/`, `request-otp/`, `reset-password/` | Sign-up and password reset with 6-digit codes |
| `GET /api/health/` | Server status |

## Project layout

```
core/       settings and URL routes
expenses/   models, API views, serializers, tests
website/    public pages, styles, screenshots, fonts (self-hosted), live demo
locale/     translations (source JSON + generated .po/.mo)
scripts/    extract/build translations, update the live demo
```

## Tour video

`website/static/website/video/` holds `tour.mp4` (1920×1080, 30 fps, no voice) and one
subtitle file per language (`tour.en.vtt`, `tour.fr.vtt`, `tour.zh.vtt`, `tour.ar.vtt`,
`tour.ary.vtt`). The home page switches on the subtitles of the visitor's language.
