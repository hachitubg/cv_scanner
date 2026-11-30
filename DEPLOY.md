# Lệ HR - CV Manager Scanner Deploy Notes

## VPS layout

- App directory: `/var/www/cv_scanner`
- PM2 process: `cv-scanner`
- Internal app port: `3002`
- Existing apps use ports `3000` and `3001`; keep Lệ HR - CV Manager Scanner on `3002` unless Nginx is updated accordingly.
- Runtime logs:
  - PM2 logs: `pm2 logs cv-scanner`
  - App logs: `logs/app-YYYY-MM-DD.log`

## Environment

Do not commit real `.env` values.

Required production keys:

```env
DATABASE_URL="file:./dev.db"
NEXTAUTH_SECRET="<strong-random-secret>"
NEXTAUTH_URL="https://<your-domain>"
APP_URL="https://<your-domain>"
EMAIL_PROVIDER="brevo"
EMAIL_FROM="<verified-sender-email>"
EMAIL_FROM_NAME="Lệ HR"
BREVO_API_KEY="<brevo-api-key>"
```

After changing `.env`:

```bash
cd /var/www/cv_scanner
pm2 restart cv-scanner --update-env
pm2 save
```

## Nginx domain config

Create an Nginx server block that proxies the domain to the internal app:

```nginx
server {
    listen 80;
    listen [::]:80;

    server_name <your-domain> www.<your-domain>;

    client_max_body_size 20M;

    location / {
        proxy_pass http://127.0.0.1:3002;
        proxy_connect_timeout 10s;
        proxy_read_timeout 180s;
        proxy_send_timeout 180s;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
    }
}
```

Apply:

```bash
ln -s /etc/nginx/sites-available/cv-scanner /etc/nginx/sites-enabled/cv-scanner
nginx -t
systemctl reload nginx
certbot --nginx -d <your-domain> -d www.<your-domain>
```

After SSL is issued, update `NEXTAUTH_URL` and `APP_URL` to `https://<your-domain>`.

## Deploy/update flow

```bash
cd /var/www/cv_scanner
git pull
npm ci
npm run db:push
npm run build
pm2 restart cv-scanner --update-env
pm2 save
```

The VPS currently needs swap for `next build`. Do not remove `/swapfile` unless RAM is upgraded.

## Quick checks

The Le HR Nginx upstream uses `proxy_connect_timeout 10s`,
`proxy_read_timeout 180s` and `proxy_send_timeout 180s`, allowing the application's
30-second OCR queue wait plus 120-second processing deadline and response overhead.
Validate with `nginx -t` before reloading. Timeout changes must be made in the
active site configuration; changing this document alone does not affect Nginx.

Protected API handlers return JSON 401 for absent/expired sessions and JSON 403
for insufficient permissions. The proxy delegates `/api/*` to those handlers;
page navigation still redirects to login with its complete callback URL.
Dashboard charts wait for a positive measured container size before mounting
Recharts, including after hidden containers become visible again. Optional browser
QA: start a local test server, set `CV_TEST_HTTP_URL`, provide Playwright through
`CV_PLAYWRIGHT_MODULE` (or install it in your test environment), optionally set
`CV_BROWSER_PATH`, and run `node --import tsx tests/chart-layout.cjs`.

This update adds the `EmailOutbox` table. Back up SQLite, then run `npm run db:push`
before starting the new application. `db:migrate` is now an alias for that
non-resetting flow; `db:setup` and `db:seed` remain development-only reset tools.

Offer transitions write one outbox job per manager in the same transaction as
candidate/history changes, including transitions made through system admin.
The Node startup hook polls the outbox every minute; normal candidate PATCH also
kicks the sender immediately. Failed sends retry with exponential backoff from
one minute up to one hour. Expired sending leases are reclaimed after a crash.
Each recipient has an independent job, lease token and stable UUID sent to Brevo
as the idempotency key. This is at-least-once delivery; provider deduplication has
its own retention window and is not an unlimited exactly-once guarantee.
Jobs for candidates leaving Offer, deleted candidates or revoked managers are
cancelled. Sent jobs are not sent again. Retry due jobs manually with
`npm run emails:retry`. Inspect `EmailOutbox` status/attempts/nextAttemptAt/lastError
when diagnosing failures; never delete pending jobs as a routine cleanup.

Set `EMAIL_OUTBOX_ENABLED=false` in both the local test server and test process
before `npm run test:http`; delivery tests stub the provider and never send real
mail. Leave it enabled on production. System-admin role changes are now serialized
under SQLite's write lock and recheck the actor's current ADMIN role inside the
transaction. Admin APIs return 403 when that role was revoked.

Candidate creation now requires a nonempty CV file. Experience years must be an
integer between 0 and 80, or blank/null when unknown; the same bounds apply to
candidate PATCH. Todo month/date fields validate real calendar values. Raster CV
downloads include image MIME types while retaining authentication and nosniff.
When signup creates an account but email delivery fails, the registration form
keeps the verification/resend step instead of requiring another signup.

After this update, existing JWTs without a credential fingerprint require login
again. Password changes invalidate existing sessions on their next request in
both the proxy and session callback; password hashes are not exposed in sessions.
System-admin user deletion refuses accounts still owning workspaces or linked to
CV/candidate/history/review/task/invitation data. Reassign or explicitly resolve
those dependencies first. Removing/demoting workspace admins is serialized under
the SQLite write lock and rechecks the actor and last remaining HR Admin.

Workspace deletion now writes and syncs `manifest.json` in its staging directory
before moving files. `instrumentation.ts` replays pending journals at Node server
startup under a database lock: if the workspace exists, files are restored; if
deletion committed, staged files are removed. Recovery is idempotent and can be
run explicitly with `npm run files:recover`. Keep `data/deleted-workspaces` on
persistent disk. Older staging folders without a manifest require manual review.
These guarantees cover process interruption; full power-loss durability also
depends on the filesystem/storage configuration.

Brevo requests have a 20-second timeout. Verification email failures return 503
instead of a success message; the unsent code is invalidated conditionally so a
later resend can proceed. Console preview mode is not presented as delivered mail.

Candidate updates (including system-admin edits) write the candidate and history
in one transaction, checking the previous status and updatedAt. Stale writes return
409 and must be reloaded, not blindly retried. Invitation acceptance conditionally
claims an unexpired token inside the membership transaction; it does not overwrite
an existing membership's role.

Workspace deletion moves its private/legacy CV directories and raw-text archive
into `data/deleted-workspaces/<workspaceId>-<uuid>` while the database transaction
is open. Rollback restores moved directories. Successful commit removes staging.
If final disk cleanup fails, the response contains `cleanupPending: true` and the
staging path is logged for an explicit cleanup retry. Do not serve this directory
publicly or include it in Git. This is user-requested workspace deletion, not
automatic age-based CV cleanup.

New CV files are stored in `data/uploads/<workspaceId>` outside the public tree.
Back up both `data/uploads` and legacy `public/uploads` together with the database.
Do not configure Nginx to serve `/uploads` directly: requests must pass through
Next.js authentication and workspace authorization. Existing CV links stay valid.
`NEXTAUTH_SECRET` also signs scan receipts; keep it consistent across app processes.
Receipts expire after one hour and are bound to the user and file contents.
No database schema migration is required for this update. Email-code attempt
counters are persisted alongside the verification hash. New codes last 15 minutes,
allow five attempts, and can be resent once per minute.
Existing unverified accounts cannot be overwritten through registration; users
must use the email verification/resend flow. Authentication rechecks user existence,
verification and current global role on session access and in the proxy, so role
revocation does not wait for JWT expiry. Expired-code checks do not erase stored
verification state; successful verification uses a conditional update to prevent
accepting codes replaced by a concurrent resend.

Local OCR admits one active document and three waiting documents per process,
with a 30-second queue wait and 120-second execution deadline. PDFs over 20 pages
are rejected explicitly. Allow sufficient reverse-proxy response time for the
application deadline if configuring Nginx; a client disconnect does not by itself
cancel all work, but the application OCR execution deadline still applies.
The full local PDF pipeline now runs in a disposable Node child process, including
metadata, native text and image inspection. Keep `lib/parser/pdf-worker.cjs` in the
deployed checkout; the app launches it directly from the project directory. Its
V8 heap is limited to 256 MiB, embedded images to 16 million pixels, and page
rendering to 4 million pixels. Native allocations are not covered by the V8 heap
limit; these are application bounds, not a substitute for OS memory limits.

```bash
pm2 list
pm2 logs cv-scanner --lines 80
curl -I http://127.0.0.1:3002
nginx -t
systemctl status nginx --no-pager
```
