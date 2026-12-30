# Alumni Fund API

Node.js and Express API using Supabase Auth, Postgres, Storage, and `supabase-js`. Contributions are pledges; money is transferred outside Alumni Fund. Amounts are stored in kobo and API money fields are returned in naira. Only received pledges count as raised.

## Run locally

Use Node 24. In `server/`, install dependencies with `npm ci`, then run `npm start` (or `npm run dev`). The API listens on `PORT`, default 4000. `GET /health` returns `{ "status": "ok" }`. Run the live route suite with `npm run test:routes`; it uses temporary records in the configured Supabase project and cleans them up.

Before using the API, run `supabase/migrations/20261223000000_atomic_pledges.sql` in the SQL Editor of the `alumni-fund-dev` project. It grants the server's `service_role` table access, adds an atomic project remainder check for pledges, and adds an atomic school change approval function. It does not drop or rewrite data. The API’s Supabase secret must be the server secret for this same project.

## Environment variables

Copy `server/.env.example` to `server/.env` and set values locally and in the service host. Do not set secret variables in a browser build. The example contains blank values only; `server/.env` is ignored by Git.

| Variable | Required | Purpose |
| --- | --- | --- |
| `SUPABASE_URL` | yes | Alumni Fund project URL |
| `SUPABASE_SECRET_KEY` | yes | Server-only Supabase secret key |
| `SUPABASE_PUBLISHABLE_KEY` | yes for registration/login | Supabase Auth client key used to create user sessions |
| `CORS_ORIGINS` | yes in production | Comma-separated frontend origins |
| `PORT` | no | HTTP port; defaults to 4000 |
| `BREVO_API_KEY` | yes in production | Brevo API key; email is disabled in development when unset |
| `EMAIL_FROM` | yes in production | Verified sender email address |
| `EMAIL_FROM_NAME` | no | Sender display name |
| `WEB_APP_URL` | no | Public site address, for sign-in links in school emails; defaults to the current Vercel address |
| `EMAIL_REPLY_DOMAIN` | yes for inbound replies | Email subdomain that routes pledge replies to the email provider |
| `EMAIL_WEBHOOK_SECRET` | yes for webhooks | Provider signing secret used to verify inbound and event webhooks |
| `RATE_LIMIT_WINDOW_MS` | no | Rate-limit window in milliseconds; defaults to 900000 |

Seed-only variables (set when running `npm run seed`): `SEED_ADMIN_EMAIL`, `SEED_ADMIN_PASSWORD`, `SEED_SCHOOL_EMAIL`, and `SEED_SCHOOL_PASSWORD`. The seed script creates or reuses one admin and school account, a school with the 1994–2004 graduation range, three projects, and named and anonymous pledges.

## Verification

Run `npm run test:routes` from `server/` for the live route suite. It creates uniquely tagged temporary accounts and records in the configured Supabase project and removes them in its cleanup block. Do not interrupt the process if you need cleanup to complete. Login is limited to 10 attempts per window, registration to 5, and pledge creation to 20; all return 429 after the limit and recover when the window expires.

Run `npm run test:admin-script` from `server/` to verify admin password creation, reset and idempotency without contacting Supabase.

Run `npm run test:auth` from `server/` to check the sign-in middleware without contacting Supabase: password-only (`aal1`) admin sessions are refused on `/admin/*`, and `aal2` sessions pass.

To send one real provider email to an address you supply, run `npm run test:email -- you@example.com` from `server/`. It prints only `success` or the HTTP status and provider error code.

## Email setup

Create an API key in Brevo and set it as `BREVO_API_KEY`. Verify the sender address in Brevo before sending, then configure `EMAIL_FROM` and optionally `EMAIL_FROM_NAME`. Brevo's [Free plan allows up to 300 emails per day](https://help.brevo.com/hc/en-us/articles/208580669-FAQs-What-are-the-limits-of-the-Free-plan).

Create the first admin with `npm run create-admin -- admin@example.com` from `server/`. It prints the configured Supabase host and requires typing `yes` before writing. Copy the generated password from the terminal to a secure password manager. On first sign-in to the admin app, the admin also sets up an authenticator app (see Admin two-step sign-in). Running it again leaves an existing admin unchanged; use `npm run create-admin -- admin@example.com --reset-password` to generate and print a replacement. Admin credentials use Supabase Auth, the same credential store used by `signInWithPassword`.

## Admin two-step sign-in

Every `/admin/*` route requires a session that passed an authenticator app code: Supabase MFA (TOTP), assurance level `aal2`. A password-only session (`aal1`) gets `403` with `{ "error": { "message": "Two-step sign-in required", "code": "mfa_required" } }`. `GET /me` accepts `aal1`, because the admin app checks the role there before asking for the code. The admin app sets up the authenticator from a QR code on the first sign-in and asks for a code on every sign-in after that; this server takes part only through the `aal` claim in the token.

- TOTP must be enabled in the Supabase project: Authentication → Multi-Factor (Sign In / Providers → Multi-Factor on some dashboard versions). Without it, admins can't finish signing in.
- An admin who loses their phone: in Supabase, Authentication → Users → the admin → remove their MFA factor. On their next sign-in the admin app asks them to set one up again.
- The route suite sets up an authenticator for its temporary admin and passes the code step itself, so it also needs TOTP enabled.

## Production checklist

- Set these application variables in Render: `SUPABASE_URL`, `SUPABASE_SECRET_KEY`, `SUPABASE_PUBLISHABLE_KEY`, and `CORS_ORIGINS`. `CORS_ORIGINS` is a comma-separated list of exact frontend origins, such as `https://alumni.example.org`; do not include a wildcard or trailing slash. Local origins such as `http://localhost:3000` are supported.
- For email delivery and signed email webhooks, also set `BREVO_API_KEY`, `EMAIL_FROM`, `EMAIL_FROM_NAME`, `EMAIL_REPLY_DOMAIN`, and `EMAIL_WEBHOOK_SECRET`. `PORT` is supplied by Render. `RATE_LIMIT_WINDOW_MS` is optional and defaults to 900000. Seed-only `SEED_ADMIN_EMAIL`, `SEED_ADMIN_PASSWORD`, `SEED_SCHOOL_EMAIL`, and `SEED_SCHOOL_PASSWORD` are needed only when running the seed script.
- In Supabase Authentication, enable TOTP multi-factor (required for admin sign-in) and turn off "Allow new users to sign up": schools register through `POST /auth/schools/register` and admins through `npm run create-admin`, both with the server secret, so public sign-up isn't needed.
- Apply migrations in this order: `supabase/migrations/20261215000000_initial_schema.sql`, `supabase/migrations/20261219000000_changes.sql`, `supabase/migrations/20261223000000_atomic_pledges.sql`, then `supabase/migrations/20261230000000_site_pages.sql` (Help and Terms pages).
- Ensure these Supabase Storage buckets exist: `project-media` (public read; uploads through the server), `school-logos` (public read; uploads through the server), and `school-documents` (private; admins receive short-lived signed URLs). Project update media uses `project-media`. Receipt PDFs are generated in memory and streamed from the API; no receipt file is written to the service disk or persisted in a bucket.
- After deploy, configure the email provider's signed inbound webhook at `https://<service>.onrender.com/webhooks/email-inbound` and its delivery-event webhook at `https://<service>.onrender.com/webhooks/email-events`. Alumni Fund does not accept in-app payments and has no payment-provider webhook.
- Render settings: root directory `server`; build command `npm ci`; start command `npm start`; health check path `/health`. The service binds to `0.0.0.0` and trusts one proxy hop.

## Routes

All JSON responses use `{ "data": ... }` on success and `{ "error": { "message": ... } }` on failure. School and admin routes require a Supabase bearer token and role checks. `/schools/me` always resolves the school from that token.

### Public

| Method | Route |
| --- | --- |
| GET | `/health` |
| GET | `/public/stats` |
| GET | `/public/categories` |
| GET | `/public/pages/:slug` (`help` or `terms`) |
| GET | `/public/projects/urgent?limit=` |
| GET | `/public/projects?search=&location=&category=&sort=&page=&pageSize=` |
| GET | `/public/contributions/recent?limit=` |
| GET | `/public/projects/:projectId` |
| GET | `/public/projects/slug/:slug` |
| GET | `/public/projects/:projectId/budget-items` |
| GET | `/public/projects/:projectId/updates` |
| GET | `/public/projects/:projectId/supporters` |
| GET | `/public/projects/:projectId/contribution-summary` |
| POST | `/public/projects/:projectId/shares` |
| POST | `/contributions` |
| GET | `/contributions/:reference/receipt` |
| GET | `/contributions/:reference/receipt.pdf` |

### Auth and school

| Method | Route |
| --- | --- |
| GET | `/auth/schools/username-available?username=` |
| POST | `/auth/schools/register` |
| POST | `/auth/schools/login` |
| GET | `/me` |
| GET, PATCH | `/schools/me` |
| GET | `/schools/me/verification-status` |
| POST | `/schools/me/documents` (multipart `files`, `docType`) |
| POST | `/schools/me/logo` (multipart `file`) |
| GET | `/schools/me/dashboard` |
| GET, POST | `/schools/me/projects` |
| GET, PATCH | `/schools/me/projects/:projectId` |
| PUT | `/schools/me/projects/:projectId/budget-items` |
| POST | `/schools/me/projects/:projectId/submit` |
| POST | `/schools/me/projects/:projectId/media` (multipart `files`) |
| DELETE | `/schools/me/projects/:projectId/media/:mediaId` |
| GET | `/schools/me/projects/:projectId/updates` |
| POST | `/schools/me/projects/:projectId/updates` |
| POST | `/schools/me/projects/:projectId/updates/media` (multipart `files`; pass returned media `id` values as `mediaIds` when creating an update) |
| GET | `/schools/me/projects/:projectId/donors` |
| GET | `/schools/me/donations?page=` |
| GET | `/schools/me/donors?search=` |
| GET | `/schools/me/inbox?status=&toEmail=true&page=` |
| GET | `/schools/me/inbox/unread-count` |
| GET | `/schools/me/inbox/to-email-count` |
| GET | `/schools/me/inbox/:contributionId` |
| PATCH | `/schools/me/inbox/:contributionId/read` |
| POST | `/schools/me/inbox/:contributionId/emails` |
| GET | `/schools/me/inbox/:contributionId/receipt.pdf` |
| POST | `/schools/me/contributions/:contributionId/mark-received` |
| POST | `/schools/me/contributions/:contributionId/cancel` |
| POST | `/schools/me/change-requests` |
| DELETE | `/schools/me/change-requests/:requestId` |

### Admin

| Method | Route |
| --- | --- |
| GET | `/admin/stats` |
| GET | `/admin/attention` |
| GET | `/admin/schools?status=` |
| GET | `/admin/schools/:schoolId` |
| GET | `/admin/school-documents/:documentId/url` |
| PATCH | `/admin/school-documents/:documentId` |
| POST | `/admin/schools/:schoolId/approve` |
| POST | `/admin/schools/:schoolId/request-changes` |
| POST | `/admin/schools/:schoolId/decline` |
| GET | `/admin/school-change-requests` |
| POST | `/admin/school-change-requests/:id` |
| GET | `/admin/projects?status=` |
| GET | `/admin/projects/:projectId` |
| PUT | `/admin/projects/:projectId/review` |
| POST | `/admin/projects/:projectId/approve` |
| POST | `/admin/projects/:projectId/request-edits` |
| POST | `/admin/projects/:projectId/decline` |
| GET | `/admin/transactions?status=&page=&followUp=true` |
| GET | `/admin/transactions/:contributionId` |
| POST | `/admin/transactions/:contributionId/mark-received` |
| POST | `/admin/transactions/:contributionId/cancel` |
| POST | `/admin/transactions/:contributionId/resend-receipt` |
| GET, POST | `/admin/notes` |
| GET, POST | `/admin/categories` |
| PATCH | `/admin/categories/:categoryId` |
| PUT | `/admin/pages/:slug` (`help` or `terms`) |
| GET | `/admin/note-subjects?search=` |
| PATCH | `/admin/notes/:noteId` |

### Email provider webhooks

| Method | Route |
| --- | --- |
| POST | `/webhooks/email-inbound` |
| POST | `/webhooks/email-events` |

The webhook routes require valid Svix signature headers and `EMAIL_WEBHOOK_SECRET`.

## Deploy

For Render, use the included `render.yaml` Blueprint. For Railway, create a service from this repository, set the root directory to `server`, configure the same variables, and start with `npm start`. Apply all migrations before routing traffic. Use the service's HTTPS URL in the frontend API configuration and allow the deployed frontend origin in `CORS_ORIGINS`.
