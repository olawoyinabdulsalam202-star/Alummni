# Alumni Fund backend progress

Updated 30 December 2026.

## Help and Terms pages

- New table `site_pages` (`20261230000000_site_pages.sql`, run it before deploying). `GET /public/pages/:slug` reads a page and `PUT /admin/pages/:slug` replaces it; the slugs are `help` and `terms`.
- `npm run test:pages` checks both offline, so a test never changes the live pages. `test:routes` only reads them and checks refusals.

## Replies aligned with the web and admin apps

- Replies now use the formats agreed in the frontend repo's `docs/api-document-changes.md` (items 6 to 49). Older field names are kept beside the new ones where they were only renamed (`unitCost` and `cost`, `fullName` and `name`, `messages` and `emails`).
- Changed shape: `/admin/attention` returns counts, `/admin/notes` returns an array with `subjectName` and `authorName`, `project.category` on `/admin/projects/:projectId` is the name, a pledge's `receipt.status` is the pledge's status, and a public project's `story` is the pitch.
- Fixed: the review note reaches the school when no tick was saved first; review ticks save one at a time; `donorCount` on the school dashboard; "to email" means pledges the school hasn't emailed; the donor search; registration's three documents in one upload; `amountRemaining` leaves out money already pledged.
- `npm run test:routes` checks each of these ("format:" lines). Its independent sections now run at the same time.

## Admin two-step sign-in

- `requireUser` now records the token's `aal` claim on `req.user` (`aal1` when missing). New `requireMfa` refuses anything but `aal2` with 403 `mfa_required`; it is applied to every `/admin` route next to `requireRole('admin')`. `GET /me` and the school routes are unchanged.
- `npm run test:auth` (new, no Supabase needed) passed 8/8: aal recording, missing and bad tokens, aal1 refused and aal2 allowed on admin routes, `requireRole` unchanged, and the TOTP helper against the RFC 6238 test vectors.
- `scripts/route-smoke.js` now sets up a TOTP factor for its temporary admin and uses the aal2 token for admin routes, and adds two checks: password-only admin `/me` is 200, and password-only `/admin/stats` is 403 `mfa_required`. **Not run yet:** no Supabase project is configured in this workspace.
- Needs in Supabase: TOTP MFA enabled. Recommended: public sign-up off.

## Production readiness review

- Added `npm run create-admin -- admin@example.com [--reset-password]`. It displays the Supabase project host, requires the exact answer `yes` before any write, uses Supabase Auth admin create/update password operations, and only emits a generated password when an admin is created or reset. It does not write passwords or hashes to `profiles`. `npm run test:admin-script` checks password length, Auth storage calls, no profile password fields, reset behavior and idempotency.
- Updated package start to `node src/index.js`, set the Node engine to `>=24 <25`, load local `.env` within the entrypoint for local starts, and bind to `0.0.0.0` on `PORT`.
- `/health` now returns only `{ "status": "ok" }`. The app trusts one proxy hop for Render. CORS validates exact HTTP(S) origins and rejects wildcard, paths and trailing slashes; localhost origins are accepted when configured.
- `render.yaml` has root directory `server`, build `npm ci`, start `npm start`, `/health`, and required/conditional env keys with `sync: false`. Its YAML parses successfully. Render CLI validation was unavailable because the CLI is not installed.
- Storage review: project media and school logos upload to their named Supabase Storage buckets; school documents upload to private `school-documents`; receipt PDFs are generated in memory and streamed. No server code path writes uploads or PDFs to local disk.
- `git ls-files` was attempted but failed because this workspace is not a Git repository and has no Git index. A fallback scan of available non-env text files found no known key, JWT, private-key, or bcrypt-hash patterns. Since there is no Git index, committed/tracked-file status could not be established.
- Real provider email and live admin creation were not invoked. The route suite disables email sends; admin creation requires interactive host confirmation.
- `npm run test:admin-script` passed; its fake-client checks confirm Supabase Auth create/update usage, random password length, idempotency and no profile password/hash field.
- `npm run test:routes` passed **285/285 checks** against `alumni-fund-dev`, including trust-proxy, health response, exact localhost CORS, rejected origin/config, 10-way pledge concurrency, cross-school access, anonymous privacy and rate-limit recovery.
- `render.yaml` parsed successfully. Render CLI validation was not run because the CLI is unavailable.

## Pre-handoff review

### Findings and fixes

- Pledge balance validation and insertion were already in the `create_pledge_if_available` Postgres function in `supabase/migrations/20261223000000_atomic_pledges.sql`. It selects the active project `FOR UPDATE`, calculates received and pledged totals, checks the remainder, and inserts before the function transaction ends. The application invokes this RPC from `POST /contributions`; the preliminary application query checks project activity and graduation-set ownership only. Added a ten-request simultaneous full-remaining test; it must show one success, nine 409 responses, and a total no greater than the target.
- All school routes use the bearer-token school's ID and the school role; record-specific project and contribution operations filter against that school. Added cross-school requests for project, contribution, inbox, receipt, and change-request IDs. Admin routes require the admin role and intentionally have platform-wide access. No giver account exists; public receipt routes use the unguessable contribution reference as their access token.
- Fixed anonymous dedication exposure in public receipt JSON, school inbox detail and school-copy receipt generation. Fixed anonymous donor message exposure by replacing anonymous inbound message subject/body with a generic statement and masking any existing anonymous donor messages when returned in school inbox list/detail. Fixed the unread count so it only counts messages belonging to the token school's projects.
- The Supabase secret is read by server modules only. No response or log statement returns it. Added blank-value `server/.env.example` covering all variables read by the server and scripts, and a root `.gitignore` entry for `server/.env` and `server/node_modules/`.
- Added rate limits: school login 10 per window, school registration 5 per window, and pledge creation 20 per window. Default window is 900000 ms; `RATE_LIMIT_WINDOW_MS` configures it. Added tests for 429 and recovery after the window.
- Added `npm run test:email -- you@example.com`. It sends one real email only to the explicitly supplied address and prints `success` or the error class name. It was not run during this review.
- Hardened test cleanup to continue through cleanup errors and report them as failed checks. It removes tracked accounts, rows, storage files, school logos and documents, plus project media. README documents cleanup and warns against interrupting the route suite.

### Authorization map

| Access | Routes |
| --- | --- |
| Public, no token | `GET /health`; `GET /public/stats`; `GET /public/categories`; `GET /public/projects/urgent`; `GET /public/projects`; `GET /public/contributions/recent`; `GET /public/projects/:projectId`; `GET /public/projects/slug/:slug`; `GET /public/projects/:projectId/budget-items`; `GET /public/projects/:projectId/updates`; `GET /public/projects/:projectId/supporters`; `GET /public/projects/:projectId/contribution-summary`; `POST /public/projects/:projectId/shares`; `POST /contributions`; `GET /contributions/:reference/receipt`; `GET /contributions/:reference/receipt.pdf`; `GET /auth/schools/username-available`; `POST /auth/schools/register`; `POST /auth/schools/login`. Login, registration and pledge routes are rate limited as above. |
| Any authenticated profile | `GET /me`. |
| School role | `GET, PATCH /schools/me`; `GET /schools/me/verification-status`; `POST /schools/me/documents`; `POST /schools/me/logo`; `GET /schools/me/dashboard`; `GET, POST /schools/me/projects`; `GET, PATCH /schools/me/projects/:projectId`; `PUT /schools/me/projects/:projectId/budget-items`; `POST /schools/me/projects/:projectId/submit`; `POST /schools/me/projects/:projectId/media`; `DELETE /schools/me/projects/:projectId/media/:mediaId`; `GET, POST /schools/me/projects/:projectId/updates`; `POST /schools/me/projects/:projectId/updates/media`; `GET /schools/me/projects/:projectId/donors`; `GET /schools/me/donations`; `GET /schools/me/donors`; `GET /schools/me/inbox`; `GET /schools/me/inbox/unread-count`; `GET /schools/me/inbox/to-email-count`; `GET /schools/me/inbox/:contributionId`; `PATCH /schools/me/inbox/:contributionId/read`; `POST /schools/me/inbox/:contributionId/emails`; `GET /schools/me/inbox/:contributionId/receipt.pdf`; `POST /schools/me/contributions/:contributionId/mark-received`; `POST /schools/me/contributions/:contributionId/cancel`; `POST /schools/me/change-requests`; `DELETE /schools/me/change-requests/:requestId`. |
| Admin role | `GET /admin/stats`; `GET /admin/attention`; `GET /admin/schools`; `GET /admin/schools/:schoolId`; `GET /admin/school-documents/:documentId/url`; `PATCH /admin/school-documents/:documentId`; `POST /admin/schools/:schoolId/approve`; `POST /admin/schools/:schoolId/request-changes`; `POST /admin/schools/:schoolId/decline`; `GET /admin/school-change-requests`; `POST /admin/school-change-requests/:id`; `GET /admin/projects`; `GET /admin/projects/:projectId`; `PUT /admin/projects/:projectId/review`; `POST /admin/projects/:projectId/approve`; `POST /admin/projects/:projectId/request-edits`; `POST /admin/projects/:projectId/decline`; `GET /admin/transactions`; `GET /admin/transactions/:contributionId`; `POST /admin/transactions/:contributionId/mark-received`; `POST /admin/transactions/:contributionId/cancel`; `POST /admin/transactions/:contributionId/resend-receipt`; `GET, POST /admin/notes`; `GET /admin/note-subjects`; `PATCH /admin/notes/:noteId`. |
| Provider signature | `POST /webhooks/email-inbound`; `POST /webhooks/email-events`. |

School ID-scoped data access was checked in route code and is covered by the cross-school test cases in `server/scripts/route-smoke.js`. The admin ID routes are intentionally not ownership restricted. Public receipt routes are reference-token based because giver accounts are not part of this API.

## Implementation status

All seven build phases are implemented: public routes; auth/middleware; school routes; contributions/receipts; inbox/webhooks; admin routes; seed script and README. The atomic migration is applied in `alumni-fund-dev`; the user confirmed the seed ran. Update media upload and association are implemented.

The first expanded review run passed 279/280 and caught the anonymous dedication leak in public receipt JSON. After fixing that serializer, the expanded live suite passed 280/280.

## Tests and checks

- User-confirmed database preflight: all 17 tables, `project_shares`, change-migration columns and `budget_items.unit_cost` exist.
- Final live `npm run test:routes`: **280/280 checks passed** against `alumni-fund-dev`.
- Ten-way simultaneous full-remaining pledge test: one 201, nine 409, total 10000 kobo against a 10000-kobo goal.
- Cross-school ID access tests: all 17 project, contribution, inbox, receipt and change-request operations returned 404 to the other school. Second-school inbox and unread count excluded the first school's data.
- Anonymous test identity and email were absent from public receipt JSON, school inbox/detail, donations, donors, public reads, and admin transaction/donor-subject responses. Anonymous dedication and inbound reply content/subject were masked.
- Login, registration and pledge creation each returned 429 after the limit and recovered after the 3-second test window.
- Missing-token and wrong-role cases passed for the route matrix. Test cleanup completed with no cleanup failures.
- The review harness disables provider email sending. No keys or tokens were printed or logged.

## Not done or untested

- Receipt PDF visual comparison remains unavailable because `alumnifundapi/receipt/receipt-pdf-sample.png` is absent. The plain PDF is implemented in one swappable file.
- Real provider delivery was not tested. `npm run test:email -- you@example.com` is available for an explicitly chosen address.
- The rate-limit window test uses a three-second override; production defaults to 900000 ms through the same middleware.

## Guessed shapes

| Route or field | Choice | Reason |
| --- | --- | --- |
| `GET /public/stats` | `{ totalRaised, schoolsHelped, projectCount }` | Follows the public stats example and available counts. |
| `GET /public/projects` | Unknown `sort` uses `most_urgent`; invalid `pageSize` returns 400 | Follows settled options and invalid-input conventions. |
| Missing public single project/category | 404 | Matches route-specific missing-record examples. |
| `GET /public/projects/:id/contribution-summary.minimumAmount` | 500 naira | Schema has no minimum-pledge field. |
| Project detail `budgetDocument` when absent | `null` | Makes an optional field explicit. |
| School dashboard `donorCount` | Count received contribution records | Schema has no donor identity or unique donor key. |
| School change contact fields | Request `email`/`phone` stored as `contactPerson.email`/`phone` | Matches settled change-field names. |
| Registration/incomplete auth input and invalid login | 400 for incomplete input; 401 for incorrect login | Follows API examples and common refusal statuses. |
| Unspecified create actions | 201 created, 400 invalid input, 404 missing row, 409 invalid state | Follows PDF status examples. |
| Admin notes response | `{ data: { items, followUpDueCount } }` | Keeps the note list and requested count together. |

## Handoff table

| Item | Already there | Modified | Added | Not done and why |
| --- | --- | --- | --- | --- |
| Express entry and Supabase client | Yes | Route mounts | No | No |
| Public routes | No | No | Yes | No |
| Auth and middleware | No | Login, registration rate limits | Yes | No |
| School routes | No | Privacy masking and unread ownership filter | Yes | No |
| Contributions and receipts | Schema/client | Anonymous receipt privacy and pledge limit | Yes | Receipt sample comparison unavailable |
| Inbox and webhooks | Tables | Anonymous reply masking | Yes | Provider delivery untested |
| Admin routes | Tables | No | Yes | No |
| Seed script | No | No | Yes | User confirmed it ran |
| README | No | Verification and rate-limit guidance | Yes | No |
| `.env.example` and `.gitignore` | No | No | Yes | No |
| Atomic pledge migration | Existing migrations unchanged | No | Yes | User confirmed it is applied |
| Project update media | No | No | Yes | Previous live pass succeeded |
| Receipt render/compare | No | No | No | Sample PNG absent |

## Brevo email provider update (2026-12-24)

- Replaced the Resend client in `server/src/email.js` with the shared `server/src/lib/mailer.js` `sendEmail({ to, subject, html, text })` function. Receipt and school-message call sites remain in place; donor replies retain their `replyTo` address.
- The mailer uses Node's global `fetch`, a 10-second abort timeout, one retry for network errors and HTTP 5xx, and no retry for 4xx. Delivery failures are returned to callers and log only the HTTP status and sanitized provider code; HTTP 429 logs `email provider rate limit reached`.
- Added startup validation for `BREVO_API_KEY` and `EMAIL_FROM` in production. Development with no API key logs one fixed warning and resolves without sending.
- Replaced provider settings in `.env.example`, `render.yaml`, and the README. Removed Resend from `package.json` and the lockfile. Added `npm run test:mailer` with mocked fetch coverage for payload, headers, retries, non-throwing failures, startup config, disabled mode, 429, and log privacy.
- `npm run test:mailer`: passed. Package JSON and lockfile parse checks: passed. `npm run test:email -- test@example.com`: returned `success`, confirming one live Brevo delivery to the supplied test address. `npm run test:routes`: 285/285 passed after excluding anonymous dedication from school receipt messages and recorded message bodies. The test harness uses an ephemeral local webhook signing secret when none is configured in `.env`, so route tests do not require a production webhook secret.
