# Finance Tracker — Server & Website

This repository is the **server** behind the Finance Tracker apps, and the **public
website** that introduces them.

- **Website** (`website/`): Home, About and Download pages. The Download page links to
  the newest installers published by the
  [desktop app repo](https://github.com/Ayoub005/django-finance-tracker-exe)'s GitHub Releases.
- **API** (`expenses/`): accounts, sign-up with email codes, and sync for the desktop app
  (and the future Android and iPhone apps).
- **Admin** (`/admin-control/`): for the site owner.

## Run locally

```bash
python -m venv venv && source venv/bin/activate   # Windows: venv\Scripts\activate
pip install -r requirements.txt
cp .env.example .env        # fill in the values; set DEBUG=True for local http
python manage.py migrate
python manage.py runserver
```

Open http://127.0.0.1:8000. Run the tests with `python manage.py test expenses website`.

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
website/    public pages, styles, screenshots, fonts (self-hosted)
```
