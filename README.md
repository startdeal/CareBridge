# SocialSell Control Center

Customer management and support for SocialSell: customers, tickets, service proposals, team roles and reports.
It is a separate application. It shares no code, database or address with SocialSell, and connects to it only through the API in [docs/INTEGRATION.md](docs/INTEGRATION.md).

| Document | What it covers |
|---|---|
| This file | Running, configuring and deploying the app |
| [docs/API.md](docs/API.md) | Every endpoint the web app uses |
| [docs/DATABASE.md](docs/DATABASE.md) | Tables and the rules they enforce |
| [docs/WEBHOOK.md](docs/WEBHOOK.md) | The webhook each company's SocialSell sends support requests to, and the updates CareBridge sends back |
| [docs/INTEGRATION.md](docs/INTEGRATION.md) | The older API, for a single SocialSell |

## Run it on this computer

Needs Node 22.18 or newer and an installed PostgreSQL (its programs are used to run a private database for this project; your existing databases are not touched).

```powershell
npm install
npm run setup
npm run dev
```

Open http://localhost:5180. `npm run setup` is needed once and is safe to repeat.

To explore with sample records instead, use `npm run demo` and open http://localhost:5181. The demo has its own database, filled the first time it starts; what you change there is kept. Its sign-ins are in `server/src/scripts/demo.ts`.

| Command | Purpose |
|---|---|
| `npm run dev` | Run the app (web 5180, API 4100, database 5544) |
| `npm run demo` | Run with sample data (web 5181, API 4101) |
| `npm test` | API tests, against a separate test database |
| `npm run build`, then `npm start` | Production build (it also generates the database client); one process serves the API and the web app |
| `npm run start:worker` | Run background work in its own process (see [docs/WEBHOOK.md](docs/WEBHOOK.md#running-carebridge)) |
| `node scripts/webhook-loadtest.mjs` | Load test the webhook, in its own database. Build first |
| `npm run admin:create` | Add an administrator from the terminal |
| `npm run db:start`, `db:stop`, `db:status` | Control the private database |
| `npm run db:migrate`, `db:seed` | Apply schema changes; add the starting roles, admin and services |

### Try it on a phone (Cloudflare Quick Tunnel)

The phone's camera and location need https, which the tunnel provides. With `npm run dev` running, in a second terminal:

```powershell
cloudflared tunnel --url http://localhost:5180
```

Open the `https://….trycloudflare.com` address it prints on the phone. Only the web server is tunnelled; it passes `/api` to the API on this computer, so port 4100 and the database stay private, and nothing listens on the local network. Anyone with the address can reach the sign-in page while the tunnel runs: press Ctrl+C to close it. The address changes every time. Through the tunnel, sign-in limits count all phones as this computer.

## First administrator

1. `npm run setup` generates a random password and stores it in `server/.env` as `SEED_ADMIN_PASSWORD`, next to `SEED_ADMIN_EMAIL`.
2. Sign in with those two values. You must choose a new password before anything else opens.
3. Delete the `SEED_ADMIN_*` lines from `server/.env`.
4. Add your team under **Team**, and adjust what they can do under **Roles**.

Locked out? Run `npm run admin:create` on the server. The app always keeps at least one active administrator.

## Roles

| Role | Access |
|---|---|
| Admin | Everything. Cannot be edited or deleted. |
| Manager | Their own customers and tickets: ones assigned to them, created by them, or belonging to customers they manage. Editable. |
| Custom | Any mix of permissions except the ones only Admin has: managing roles, settings, refunds and everyone's attendance, among others. Declaring new ones: [docs/PERMISSIONS.md](docs/PERMISSIONS.md). |

People whose role has the **Sales** or **Developer** type also punch in and out (with a live camera photo and, if allowed, the location) and ask for leave, under **Attendance**; they see only their own. Admin sees everyone's attendance, photos and locations, sets the punch-in times (on time until 9:05 and late until 9:30 unless changed, half day after that) and the working hours (9:00 AM to 6:00 PM unless changed; punching out earlier needs a request Admin approves), and approves or rejects leave. No permission grants this to anyone else.

Everyone can write to any colleague under **Messages**. Groups, and bulk messages to all Developers, all Sales Executives or everyone, are for Admin and the people Admin allows: a whole role under **Roles**, or one person on their page under **Team**. Either is enough. People can edit and delete the messages they sent themselves; a deleted one stays stored, with its history. These messages stay inside the team: customers and SocialSell never see them, and only the people in a conversation can open it.

Every permission is checked by the API; hidden menu items are only a convenience. "View all" permissions lift the limit to one's own records. Nobody can grant, or change someone who has, more access than their own.

## Configuration

Set in `server/.env` (never committed). `server/.env.example` is the template.

| Variable | Required | Meaning |
|---|---|---|
| `DATABASE_URL` | yes | PostgreSQL connection string |
| `ENCRYPTION_KEY` | yes | 32 random bytes, base64. Encrypts signing secrets. Keep it stable and backed up |
| `APP_ORIGIN` | yes in production | Public address, e.g. `https://control.example.com`. `https` turns on secure cookies |
| `NODE_ENV` | yes in production | `production` |
| `PORT` | no | Default 4100 |
| `HOST` | no | Address to listen on. Default: all in production, this machine only in development |
| `UPLOAD_DIR` | no | Where attachments are kept. Must be persistent and private |
| `TRUST_PROXY` | no | Number of reverse proxies in front of the app. Default 0 |
| `ALLOW_PRIVATE_WEBHOOKS` | no | Allow webhooks to local addresses. Off in production |
| `RUN_WORKER`, `WORKER_CONCURRENCY`, `DB_POOL_MAX`, `METRICS_TOKEN` | no | Scaling and monitoring, in [docs/WEBHOOK.md](docs/WEBHOOK.md#running-carebridge) |
| `SEED_ADMIN_NAME`, `_EMAIL`, `_PASSWORD` | first run | First administrator |
| `PAYMENT_PROVIDER`, `PAYMENT_MODE`, `PAYMENT_METHODS`, `PAYMENT_ALLOW_MOCK_IN_PRODUCTION` | no | Customer payments: `none`, `mock` (simulated) or `razorpay`, in `test` or `live` mode. See [docs/PAYMENTS.md](docs/PAYMENTS.md) |
| `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`, `RAZORPAY_API_URL` | for Razorpay | The Razorpay keys and webhook secret, of the same kind (test or live) as `PAYMENT_MODE`. `RAZORPAY_API_URL` is for tests only |
| `MAP_TILE_URL`, `MAP_ATTRIBUTION`, `MAP_ATTRIBUTION_URL`, `MAP_LINK_URL`, `MAP_MAX_ZOOM` | no | The map used for the office location. OpenStreetMap unless changed; `none` as the tile address turns it off |
| `TEST_DATABASE_URL`, `DEMO_DATABASE_URL` | no | Used by `npm test` and `npm run demo` only. The test database is wiped by every test run; the demo database is not |

## Deploy

1. Provide PostgreSQL 14 or newer, and persistent storage for `UPLOAD_DIR`.
2. Set the variables above.
3. Run `npm ci --include=dev` (the build tools are development packages, which `NODE_ENV=production` would leave out), `npm run build`, `npm run db:migrate`, then `npm run db:seed` (first time only).
4. Run `npm start` behind a reverse proxy that provides HTTPS. Set `TRUST_PROXY=1`.
5. Back up the database, `UPLOAD_DIR` and `ENCRYPTION_KEY`.

The API refuses to start when `NODE_ENV` is missing but `APP_ORIGIN` is an https address (it would otherwise run with
development behaviour: simulated payments and private webhook addresses allowed), and when `NODE_ENV=production` has
no `APP_ORIGIN`. In production it warns while `TRUST_PROXY` is 0.

`GET /api/health` reports whether the app and its database are up.

## Structure

```
shared/src/index.ts      Priorities, statuses, permissions: one definition for API and web app
server/
  prisma/                Schema and migrations
  src/app.ts             Puts the API together
  src/routes/            HTTP endpoints for the web app
  src/services/          Business rules: tickets, proposals, access, notifications
  src/webhooks/          The shared SocialSell webhook: keys, queue, monitoring
  src/integration/       The older SocialSell API, and outgoing event delivery
  src/worker.ts          Background work as a separate process
  src/middleware/        Sign-in, permissions, errors
  src/scripts/           Seed, admin creation, demo data
  tests/                 API tests
web/src/
  pages/                 One file per screen
  components/            Shared pieces
  ui.tsx                 Buttons, dialogs, badges and other basics
scripts/                 Local database, setup and demo
docs/                    Reference documents
```

## Security

- Passwords are hashed with scrypt. Eight wrong attempts lock an account for a while. New and reset passwords must be changed at sign-in.
- Sessions are random tokens in HttpOnly cookies, stored hashed. They end after 12 idle hours or 7 days, and immediately on password reset or deactivation.
- Changes require a custom header and a matching Origin, which blocks cross-site requests.
- Internal notes live in their own tables, and data leaving for SocialSell is listed field by field in `server/src/integration/serializers.ts`, so a note cannot be included by accident.
- Uploads are limited by type and size, checked by content, and only downloadable by people who can open the ticket.
- Every important change is in the audit log.
