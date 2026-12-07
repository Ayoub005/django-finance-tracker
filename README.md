# Finance Tracker — Web & API

Django backend for Finance Tracker: website, REST API and database. The desktop app
([django-finance-tracker-exe](https://github.com/Ayoub005/django-finance-tracker-exe))
syncs with this server through `/api/`.

## Run locally

```bash
python -m venv venv && source venv/bin/activate   # Windows: venv\Scripts\activate
pip install -r requirements.txt
cp .env.example .env        # then fill in the values (DEBUG=True for local http)
python manage.py migrate
python manage.py runserver
```

Run the tests with `python manage.py test expenses`.

## Deploying on Render

Set every variable from `.env.example` in the Render dashboard, and run
`python manage.py migrate` after deploying (there is a new migration, `0019`).

## API used by the desktop app

| Endpoint | Purpose |
| --- | --- |
| `POST /api/login/` | Username/email + password → token |
| `/api/expenses/`, `/api/ledgers/`, `/api/contacts/`, `/api/repayments/` | Create, read, update and delete (token auth) |
| `GET /api/expenses/?include_deleted=1` | Also returns recycle-bin rows, used by sync |
| `GET/PUT /api/preferences/` | Desktop settings (categories, currencies, budget …) |
| `/api/profile/` | Profile and avatar |
| `/api/auth/register/`, `verify-register-otp/`, `request-otp/`, `reset-password/` | Sign-up and password reset with 6-digit codes |

Detail routes (`/api/expenses/<id>/` and similar) can also reach rows in the recycle
bin, so restoring and permanently deleting from the desktop app work.
