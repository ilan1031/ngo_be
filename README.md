# NGO Platform API

Node + Express API for the NGO Operations & Field Management Platform. The Next.js frontend lives in
its own repo (`ngo`) and proxies `/api/*` to this server.

## Getting started

Requires Node.js 20+.

```bash
npm install
```

```bash
cp .env.example .env
```

```bash
npm run dev
```

The API listens on <http://localhost:4000> (`GET /health` to check). Start the frontend separately.

| Script | Purpose |
|---|---|
| `npm run dev` | Run with reload (tsx) |
| `npm run build` / `npm start` | Compile to `dist/` and run it |
| `npm run typecheck` | Type-check source and tests |
| `npm test` | Run the Vitest suite |

## How it fits with the frontend

```text
Browser ──> Next.js (app origin) ──/api/*──> Express API ──> Supabase / Drive / Gemini
              │ verifies the cookie                │ signs and verifies the cookie
              └ to guard pages                     └ re-checks the account on every call
```

- **One origin for the browser.** The frontend's rewrite proxies `/api/*`, so the session cookie stays
  first-party (`HttpOnly`, `SameSite=Lax`) and there is no CORS configuration.
- **`AUTH_SECRET` must be identical on both sides.** This server signs session cookies; the frontend
  verifies them to guard pages. If they differ, sign-in succeeds but the user is sent straight back to the login page.
- **`ALLOWED_ORIGINS` must list the frontend's origin** in production, or the server refuses to start.
  Any write whose `Origin` is not listed is rejected with 403.
- **Scheduled calls go straight to this server.** Point the offload job at
  `POST /api/cron/offload` here with the `CRON_SECRET_TOKEN` bearer token, not through the frontend.
- **Duplicated on purpose:** role ranks and the password policy (`src/lib/auth/policy.ts`), the `Role` type
  (`src/types.ts`) and the token format (`src/lib/auth/session.ts`) also exist in the frontend for its UI and page guards.
  Change them in both repos.

## API

| Method | Path | Access |
|---|---|---|
| POST | `/api/v1/auth/login` | Public, rate limited |
| POST | `/api/v1/auth/logout` | Public |
| GET | `/api/v1/auth/me` | Signed in |
| POST | `/api/v1/auth/change-password` | Signed in, rate limited |
| POST | `/api/v1/users` | Managers |
| PATCH, DELETE | `/api/v1/users/:id` | Outranking the target (users may rename themselves) |
| POST | `/api/v1/users/:id/temp-password` | Outranking the target |
| GET | `/api/v1/scope` | Signed in |
| GET | `/api/v1/limits` | Admins |
| GET | `/api/events/calendar` | Signed in |
| POST, PATCH, DELETE | `/api/events/calendar` | Form authors (only your own events below manager level) |
| POST | `/api/gemini/form-builder` | Form authors, rate limited |
| POST | `/api/submissions/query` | Submission readers |
| GET, POST | `/api/cron/offload` | Bearer token |
| GET | `/health` | Public |

## Accounts

Without Supabase, accounts live in `data/auth-users.json` (git-ignored). On first run the server creates
demo accounts and writes their shared password to `data/seed-credentials.txt`, unless `SEED_DEMO_PASSWORD`
is set. To start over, delete `data/`.

When `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are set, accounts live in `public.auth_accounts` instead
(`supabase/schema.sql`, seeded by `scripts/gen-seed-sql.mjs`).

Rate limits and the calendar store are in memory, so they are per process and reset on restart.
Run one instance until they move to a shared store.

## Tests

Vitest sends real HTTP requests through the whole app with Supertest, replaying the pen-test cases from
`QA_SECURITY_REPORT.md`. File paths in that report refer to the codebase before this repo was split out.
Tests use a throwaway credential store in the OS temp folder and never load `.env`, so they cannot reach
a configured Supabase project.
