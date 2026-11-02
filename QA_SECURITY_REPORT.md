# QA, Bug & Penetration Test Report — NGO Operations Platform

| | |
|---|---|
| **Date** | 27 Sep 2026 |
| **Commit tested** | `a011f7a` (branch `main`) |
| **Scope** | Whole repository: 61 files, ~25,800 lines (Next.js 15.2 App Router, React 19, TypeScript, Supabase schema) |
| **Methods** | Manual code review · static analysis (`tsc`, ESLint, `npm audit`) · production build · black-box API penetration tests with `curl` · in-browser UI testing (desktop + 375px mobile) |
| **Environment** | Local dev server, `localhost:3100`, no `.env` set (Supabase, Google Drive and Gemini were not configured) |

---

## 0. Remediation Status (updated after fixes)

The fix scope chosen was **"Security + build only"**. Identity, passwords and permissions moved to the
server (signed HttpOnly session cookies, scrypt hashes, `middleware.ts` route guards, role checks in every
API route). Workspace data (forms, projects, submissions, chat) stays in the browser and is now
saved to `localStorage`, so it is **not shared across devices**. That is the one deliberate limitation.

**Re-test results:** build ✅ · `tsc` 0 errors ✅ · lint ✅ · `npm ci` ✅ · `npm audit` **0 vulnerabilities** ✅ ·
automated pen-test re-run **57/57 pass** ✅ · browser UI re-test of UI-01…UI-09 ✅.

✔ = fixed and verified by a test · ◇ = fixed in code, not exercisable locally (needs Supabase/Drive/Gemini/DuckDB) · ◐ = partially fixed

| ID | Status | What changed |
|---|---|---|
| SEC-01 | ✔ | Real server login: scrypt password check, generic error, uniform timing. The wrong-password UI test now shows "Invalid email or password." |
| SEC-02 | ✔ | `middleware.ts` redirects signed-out users to `/auth/login?next=…`; every API route calls `requireAuth`. The app no longer opens as Super Admin. |
| SEC-03 | ✔ | Role switcher removed; the role comes from the signed session. Sidebar links are filtered by role. A Volunteer is sent to `/access-denied` from admin pages. |
| SEC-04 | ✔ | `next` 15.2.0 → 15.5.26, `googleapis` 144 → 182, `postcss` override. `npm audit`: 0. |
| SEC-05 | ◇ | `schema.sql`: RLS on every table, column-level `UPDATE (full_name)` only for users, `SECURITY DEFINER` role helper, locked-down `get_db_size_bytes`. |
| SEC-06 | ✔ | Calendar API requires a login plus an editor role, whitelists and validates fields, and returns 404 for unknown IDs. |
| SEC-07 | ✔ | Cron fails closed (503 without a 32+ character secret) and uses a constant-time token comparison. |
| SEC-08 | ✔ / ◇ | Auth and role check verified (401). Inputs are validated and DuckDB uses bound parameters (not runnable without the services). |
| SEC-09 | ✔ | Change-password requires a session and the current password. The old password stops working and other sessions are revoked. |
| SEC-10 | ✔ | Hard-coded passwords removed. The seed email is now `superadmin@ngo-demo.org`. The rebuilt bundle was scanned: none of the old credentials remain. |
| SEC-11 | ✔ | Sign Out revokes the session on the server (a copied cookie also stops working). Back after sign-out → login. |
| SEC-12 | ✔ | `/forms/<id>` is restricted to staff roles by middleware, then to the form's `allowedRoles` or shared users. |
| SEC-13 | ✔ | Temp passwords come from `crypto.randomInt` (XXXX-XXXX-XXXX, ~60 bits), are stored only as scrypt hashes, and are never kept in client state. |
| SEC-14 | ✔ | Scope API derives the role and hierarchy from the server account; spoofed headers are ignored. |
| SEC-15 | ✔ / ◇ | Auth and role check verified. Rate limit (10/min), size caps, a separate `systemInstruction` and output sanitising are in code (no API key to exercise them). |
| SEC-16 | ✔ | CSP, `X-Frame-Options: DENY`, `nosniff`, `Referrer-Policy`, `Permissions-Policy`, HSTS in production; `X-Powered-By` removed. Scripts still need `'unsafe-inline'` (no nonce setup). |
| SEC-17 | ✔ | `csvCell()` quotes every cell and prefixes formula characters. The export was verified to quote all cells. |
| SEC-18 | ✔ | `serverError()` logs details server-side and returns a generic message. |
| SEC-19 | ◇ | No key fallback; the admin client throws if used in the browser. |
| SEC-20 | ◇ | Inserts only into public and active forms; column-level `INSERT` grant. |
| SEC-21 – 23 | ✔ | Mock login replaced; limits needs an admin; cron `GET` needs the token; constant-time comparison. |
| **NEW** SEC-24 | ◇ | The public signup-status lookup showed an approved applicant's temp password to anyone who typed their email. Removed. |
| **NEW** SEC-25 | ✔ | Temp passwords were put in URLs (`/auth/login?temp=…`). Removed everywhere (code search finds 0 occurrences). |
| **NEW** SEC-26 | ✔ | No brute-force protection. Login is now rate-limited: the 6th failure returns 429. Cross-origin API writes are rejected (403). |
| BUG-01 | ✔ | Missing type imports added, invalid wizard step replaced with a builder link, dead code removed. Build passes. |
| BUG-02 | ◐ | Data survives refresh (verified). It is **not** shared between browsers or devices (needs a database). |
| BUG-03 | ◐ | A new public `/f/<id>` page has multi-page forms, required/conditional rules and validation, and was verified end to end. Share links point to it. It only works on the device that holds the form. |
| BUG-04 | ✔ | `newId()` uses `crypto.randomUUID`. Bulk approve runs sequentially with up-to-date quota counts; no duplicate-key errors. |
| BUG-05 | ✔ | New passwords are hashed and stored on the server; verified by logging in with the new password. |
| BUG-06 | ✔ | An unknown form ID shows "Form not found". |
| BUG-07 | ◇ | The offload never deletes rows unless a real Parquet file was uploaded **and** the manifest upsert (`onConflict: 'table_name'`) succeeded; otherwise the upload is cleaned up. Also added: watermark check, rows ordered by date, real DuckDB API, no placeholder rows. |
| BUG-08 | ✔ | Lockfile regenerated; `npm ci` succeeds. |
| BUG-09 | ◇ | Only `Pending` applications can be approved. |
| BUG-10 | ◐ | Calendar API secured and validated; still not wired to the UI. |
| BUG-11 | ◐ | All 8 roles added to the schema; tables for projects, events, chat and the org hierarchy are still missing. |
| BUG-12 | ◇ | "Send Mail" now says it is a demo and that nothing was sent. |
| BUG-13 | ✔ | Mutable member lists use `userId` keys. The project wizard's editable task list (the last mutable list keyed by index) now uses stable draft keys and no longer mutates state in place. The remaining `key={idx}` lists are static and display-only. |
| BUG-14 | ✗ | Not addressed (large-file refactor is out of scope). |
| **NEW** BUG-15 | ✔ | Admin Control tabs (Regions, Institutions, Branches, Departments, Units, Roles) read fields that don't exist: they showed blanks and **threw when you typed in the search box**. They now render real fields with lookups. |
| **NEW** BUG-16 | ◇ | "Regenerate password" toast showed `[object Object]`. Deleting a user had no confirmation. Both fixed. |
| **NEW** SEC-27 | ✔ | Re-audit (29 Sep): the login lockout key included the client IP taken from `X-Forwarded-For`, so rotating that header bypassed SEC-26. The per-account limit is now keyed on the email alone. Verified: 5 failures from 5 different spoofed IPs, then 429, even with the correct password. |
| **NEW** SEC-28 | ✔ | A state-changing API call with `Origin: null` or a malformed Origin crashed the middleware (`new URL` threw). It is now rejected with 403. |
| **NEW** SEC-29 | ✔ | Calendar API: any event editor (e.g. Field Officer) could edit or delete **any** event. Now only the creator or a manager can (403 otherwise). Verified. |
| **NEW** SEC-30 | ◇ | Submissions query used the service-role key with no per-form check, so a Field Officer could read every form's applicants. Roles other than Super Admin, Org Admin and Auditor must now pass a `formId` whose `shared_with_roles` includes their role (mirrors the forms RLS policy). |
| **NEW** SEC-31 | ✔ | Found by the new test suite: SEC-14 was only half fixed. For an account with no organisation IDs (e.g. created through the API without them) the scope API returned `{}`, the same unrestricted filter a Super Admin gets. It now fails closed (403) when a scoped role is missing the IDs it depends on, and omits missing IDs instead of sending `undefined`. |
| Phase 4 | ◐ | Vitest suite added: 72 tests (unit tests for `lib/auth`, plus integration tests calling the real route handlers and middleware, covering PT-01…PT-13 and SEC-26…31). GitHub Actions CI runs tests, `tsc`, lint and build. Playwright UI tests (UI-01…UI-09) are not written yet. |

---

## 1. Summary

The project is a **well-designed front-end prototype**. It has about 20 screens, a consistent design system, a responsive layout and good documentation. It is **not yet a working application**, and it is **not safe to deploy**:

1. **There is no real backend.** All data (users, forms, submissions, chat) lives in React memory and is lost when the page is refreshed. The Supabase, Google Drive and DuckDB code is scaffolding that the UI never calls.
2. **There is no real authentication.** The app opens already logged in as Super Admin. The login screen accepts any email and password. Any user can make themselves Super Admin from the role dropdown in the header.
3. **The production build fails** (`npm run build` stops on 68 TypeScript errors), and `npm ci` fails because the lockfile is out of sync.

### Scorecard

| Area | Result |
|---|---|
| Production build (`npm run build`) | ❌ **FAIL**: 68 type errors |
| Clean install (`npm ci`) | ❌ **FAIL**: `package-lock.json` out of sync with `package.json` |
| Type check (`tsc --noEmit`) | ❌ 68 errors in 5 files |
| Lint (`next lint`) | ✅ PASS: no warnings or errors |
| Dependency audit | ❌ 9 vulnerable packages: 1 critical, 3 high, 5 moderate |
| API penetration tests (13 probes) | ❌ 11 vulnerable, 2 inconclusive (services not configured) |
| UI functional tests (9 cases) | ❌ 8 failed, 1 passed (mobile layout) |
| Automated test suite | ⚠️ None exists (no unit, integration or e2e tests) |

### Findings by severity

| Severity | Security | Functional bugs | Total |
|---|---|---|---|
| 🔴 Critical | 5 | 3 | **8** |
| 🟠 High | 8 | 4 | **12** |
| 🟡 Medium | 7 | 4 | **11** |
| 🔵 Low / Info | 3 | 3 | **6** |

Every finding is marked **✔ Verified** (reproduced during testing) or **◇ Code review** (confirmed by reading the code but not run, usually because Supabase or Google Drive was not configured).

---

## 2. Penetration Testing (Security)

### 🔴 Critical

#### SEC-01 · Login accepts any email and password and grants Super Admin access ✔ Verified
- **Where:** [app/auth/login/page.tsx:24-26](app/auth/login/page.tsx), plus lines 35 and 45
- **Cause:** `loginWithTempPassword()` returns an object `{ success: false, ... }`. The code tests `if (success)` on the whole object, which is always truthy, so every login attempt passes. Two more bypasses sit behind it: line 35 (`password.length > 0` for the admin email) and line 45 (any known email logs in with no password check).
- **Reproduced:** entered `nobody@attacker.test` / `wrong` and was redirected to a page that said *"Welcome, Abielan Tech (Super Admin). Please update your temporary password to unlock your Super Admin account."*
- **Fix:** replace this with real authentication, for example Supabase Auth `signInWithPassword`, and verify the password on the server.

#### SEC-02 · No authentication or authorization on the server ✔ Verified
- **Where:** no `middleware.ts` exists. [context/app-context.tsx:1546](context/app-context.tsx) sets `currentUser` to `INITIAL_USERS[0]` (the Super Admin) by default.
- **Reproduced:** a fresh browser opened `http://localhost:3100/` straight into the Super Admin dashboard. None of the 7 API routes check for a session.
- **Fix:** add `middleware.ts` that checks a server session cookie on every non-public route. Check the caller's role again inside every API route.

#### SEC-03 · Anyone can make themselves Super Admin with the header role switcher ✔ Verified
- **Where:** [components/header.tsx:376-390](components/header.tsx). `/admin/approvals` and `/users` have no role check at all, and the sidebar shows every admin link to every role.
- **Reproduced:** switched to **Volunteer**, opened *Signup Approvals* and clicked **Approve**. Result: *"Personnel Onboarded Successfully"*, with the new user's temporary access code (`NGO-DBHUUA`) shown to the Volunteer.
- **Fix:** remove the switcher from production builds, or only render it when `NODE_ENV === 'development'`. Take the role from the server session, never from client state.

#### SEC-04 · Next.js 15.2.0 has a critical published vulnerability ✔ Verified
- **Evidence:** `npm audit` rates `next` as **critical**, and npm itself warns that *"next@15.2.0 has a security vulnerability… CVE-2025-66478"* (React Server Components). The version is also below the fix for CVE-2025-29927 (middleware bypass, fixed in 15.2.3), which becomes relevant once middleware is added. Other flagged packages: `postcss` (high), `sharp` (high), `js-yaml` (high), and `googleapis`/`gaxios`/`uuid`/`qs` (moderate).
- **Fix:** upgrade `next` and `eslint-config-next` to the latest patched 15.x release, then run `npm audit fix`.

#### SEC-05 · Database policy lets any user promote themselves to Super Admin ◇ Code review
- **Where:** [supabase/schema.sql:97-98](supabase/schema.sql). The policy `"Allow self update profile" FOR UPDATE USING (auth.uid() = id)` does not restrict which columns can change, so a logged-in user can set their own `role_id` to the Super Admin role, or set `is_active = true` to undo a deactivation.
- **Also:** RLS is **not enabled** on `public.roles` or `public.archived_catalog` (lines 80-82 cover only 3 tables). Anyone holding the public anon key could read or modify role permissions and the archive manifest through the Supabase REST API.
- **Fix:** add `WITH CHECK` limits, or move `role_id` and `is_active` into an admin-only table or RPC. Enable RLS on every table and add explicit policies.

### 🟠 High

| ID | Finding | Where | Status |
|---|---|---|---|
| SEC-06 | **Calendar API needs no login.** Anyone can `DELETE` any event or `PATCH` any field (mass assignment). An HTML/JS payload `<img src=x onerror=alert(1)>` was stored in `lead_member_name` and returned by the API. React escapes it in the current UI, but any other consumer of the API would be exposed. | [app/api/events/calendar/route.ts:216-279](app/api/events/calendar/route.ts) | ✔ Verified |
| SEC-07 | **Cron offload runs without authentication when `CRON_SECRET_TOKEN` is unset.** The `if (cronSecret)` check fails open. This endpoint **deletes** submissions from the database. | [app/api/cron/offload/route.ts:9-16](app/api/cron/offload/route.ts) | ✔ Verified (reached the stage after the auth check with no token) |
| SEC-08 | **Submissions query API needs no login and uses the service-role key**, which bypasses RLS, so anyone could download every submission (applicant PII). `formId`, `dateFrom` and `dateTo` are also inserted directly into DuckDB SQL (**SQL injection**). | [app/api/submissions/query/route.ts:52, 120-122](app/api/submissions/query/route.ts) | ◇ Code review (needs Supabase configured) |
| SEC-09 | **Change-password API needs no login and accepts any `userId`**, with no old-password check. It returned `success: true` for `usr-1`. | [app/api/v1/auth/change-password/route.ts](app/api/v1/auth/change-password/route.ts) | ✔ Verified |
| SEC-10 | **Hard-coded credentials and personal data ship in the public JavaScript bundle**: `AbielanTech@2026`, `NGO-Temp2026!`, a real-looking Gmail address and a phone number. Both passwords were found in `.next/static/chunks/app/layout.js`. **If `AbielanTech@2026` is a real password, change it now.** | [context/app-context.tsx:591-610, 768](context/app-context.tsx) | ✔ Verified |
| SEC-11 | **Sign Out does not end the session.** It only navigates to `/auth/login`. Pressing Back returned to `/admin/approvals` still logged in. | [components/sidebar.tsx:284-288](components/sidebar.tsx) | ✔ Verified |
| SEC-12 | **Form permissions are not enforced.** A Volunteer could open a form restricted to *Super Admin, Field Officer*, see applicant names and emails, and use **Export CSV**. | [app/forms/[id]/page.tsx](app/forms/[id]/page.tsx) (`allowedRoles` is only displayed) | ✔ Verified |
| SEC-13 | **Weak, plaintext temporary passwords.** They are built with `Math.random()` (not cryptographically secure) from 6 characters of a 32-character set (about 30 bits). They are stored in plaintext in client state and shown to approvers. | [context/app-context.tsx:2055-2060, 2653-2657](context/app-context.tsx) | ◇ Code review |

### 🟡 Medium

| ID | Finding | Where | Status |
|---|---|---|---|
| SEC-14 | **Scope API trusts client headers.** Sending `x-user-type: SUPER_ADMIN` returns an unrestricted filter `{}`. | [app/api/v1/scope/route.ts:4](app/api/v1/scope/route.ts) | ✔ Verified |
| SEC-15 | **Gemini endpoint needs no login and has no rate or size limit.** Anyone can spend your API quota. User text is inserted into the prompt as-is (prompt injection). | [app/api/gemini/form-builder/route.ts](app/api/gemini/form-builder/route.ts) | ◇ Code review (no key set) |
| SEC-16 | **Security headers are missing:** no CSP, `X-Frame-Options`, `Strict-Transport-Security` or `X-Content-Type-Options`. `X-Powered-By: Next.js` is exposed. | [next.config.ts](next.config.ts) | ✔ Verified |
| SEC-17 | **CSV export allows formula injection and escapes values incorrectly.** Values starting with `= + - @` are not neutralised, and quotes in `applicantName`/`email` are not escaped. | [app/forms/[id]/page.tsx:123-134](app/forms/[id]/page.tsx) | ◇ Code review |
| SEC-18 | **Internal error messages are returned to clients** (`error.message`). Malformed JSON returned the raw parser error. | All API routes | ✔ Verified |
| SEC-19 | **Supabase helpers silently swap keys.** The "anon" client falls back to the service-role key and the "admin" client falls back to the anon key, so a missing variable changes privileges without any error. | [lib/supabase.ts:16, 30](lib/supabase.ts) | ◇ Code review |
| SEC-20 | **Anyone can insert submissions into any form.** The insert policy is `WITH CHECK (TRUE)`, which also covers private and closed forms (spam risk). | [supabase/schema.sql:115](supabase/schema.sql) | ◇ Code review |

### 🔵 Low / Info
- **SEC-21:** the mock endpoints `/api/v1/auth/login` and `/api/v1/limits` are public and return made-up user records for any email, but the UI never calls them. Delete them or protect them. ✔ Verified
- **SEC-22:** the cron `GET` endpoint reveals which services are configured. ✔ Verified
- **SEC-23:** the secret comparison uses `!==`, which is not constant-time. Use `crypto.timingSafeEqual`.

### Pen-test execution log

| # | Test | Request | Result |
|---|---|---|---|
| PT-01 | Login API with wrong password | `POST /api/v1/auth/login` | ❌ 200, user object returned |
| PT-02 | Login API with no password | same | ❌ 200 |
| PT-03 | Change another user's password | `POST /api/v1/auth/change-password {userId:"usr-1"}` | ❌ 200 `success:true` |
| PT-04 | Header spoofing | `GET /api/v1/scope` + `x-user-type: SUPER_ADMIN` | ❌ unrestricted filter |
| PT-05 | Read another org's limits | `GET /api/v1/limits?orgId=victim-org` | ❌ 200 |
| PT-06 | Delete an event with no login | `DELETE /api/events/calendar?id=ev-1` | ❌ deleted (confirmed by re-reading) |
| PT-07 | Mass assignment + stored payload | `PATCH /api/events/calendar` | ❌ `project_id`, `status` and HTML stored |
| PT-08 | Malformed JSON | `POST /api/events/calendar` | ❌ 500 with internal parser message |
| PT-09 | Cron reconnaissance | `GET /api/cron/offload` | ❌ config state disclosed |
| PT-10 | Cron trigger with no token | `POST /api/cron/offload` | ❌ passed auth (stopped at the config check) |
| PT-11 | SQL injection in `formId` | `POST /api/submissions/query` | ⚪ inconclusive: Supabase not configured (vulnerable by code review) |
| PT-12 | Gemini with no login | `POST /api/gemini/form-builder` | ⚪ inconclusive: no API key (no auth by code review) |
| PT-13 | Security headers | `HEAD /` | ❌ none present |

---

## 3. Bug Testing (Functional)

### 🔴 Critical

#### BUG-01 · The production build fails ✔ Verified
`npm run build` stops with `Type error: Argument of type '"form"' is not assignable…` at [app/admin/control/page.tsx:454](app/admin/control/page.tsx). `tsc` reports **68 errors**:
- **49 in `context/app-context.tsx`:** the types `Organization`, `OrganizationLimits`, `Branch`, `Region`, `Department`, `DeptUnit`, `Institution`, `CustomRole`, `Project` and `ProjectMember` are used but **never imported** from `@/types/ngo` (see the import list on lines 4-21). Line 610 also uses `tempPassword`, which is not a field on `User`.
- **admin/control:** line 454 calls `setWizardStep('form')`, which is not an allowed step. Line 1476 uses a `permissions` variable that is never defined. That block is unreachable (there is no "permissions" tab button), so it is dead code.
- **projects/[id]:** line 1503 reads `Volunteer.specialty`, which does not exist. There are also implicit-`any` parameters in `projects/*` and `chat`.
- **Fix:** add the missing imports, correct the wizard step type, and delete the dead Permissions block.

#### BUG-02 · All data is lost on refresh, and refresh also resets the role to Super Admin ✔ Verified
Approved signups went **2 → 1** after reloading `/admin/approvals`, and the role reset from Volunteer to Super Admin. Every create, edit and delete goes only to `useState` in [context/app-context.tsx](context/app-context.tsx). The Supabase schema exists, but no UI code uses it.

#### BUG-03 · The main feature, public form submission, does not exist ✔ Verified
- `addSubmission` is defined ([context/app-context.tsx:2339](context/app-context.tsx)) but **never called** anywhere.
- There is no page where a respondent can fill in a form. The share modal's **"Copy public link"** copies `/forms/{id}` ([components/share-form-modal.tsx:158](components/share-form-modal.tsx)), which is the **admin submissions grid** showing applicant PII, not a form to fill in.

### 🟠 High

| ID | Bug | Where | Status |
|---|---|---|---|
| BUG-04 | **Bulk approve creates users with duplicate IDs.** IDs come from `` `usr-${Date.now()}` `` inside a loop. React logged *"Encountered two children with the same key… usr-1790459752486"*. Editing or deleting one of these users affects all of them. The quota check also reads stale state, so bulk approve can exceed quotas. | [context/app-context.tsx:2543-2550, 2661](context/app-context.tsx) | ✔ Verified |
| BUG-05 | **New passwords are thrown away.** `completeUserPasswordChange` and `resetPasswordForCurrentUser` accept `newPassword` but never use it. They clear the temp password, so the user has no password left to log in with. | [context/app-context.tsx:2126, 2469](context/app-context.tsx) | ◇ Code review |
| BUG-06 | **An invalid form ID shows a different form's data.** `/forms/does-not-exist-999` displayed *"Medical Volunteer Drive 2026"* and its applicants. It should show a 404. | [app/forms/[id]/page.tsx:66](app/forms/[id]/page.tsx) (`|| forms[0]`) | ✔ Verified |
| BUG-07 | **The cold-storage offload would permanently lose data.** (a) `@duckdb/node-api` is not installed, and `AsyncDuckDB` belongs to the WASM package, so conversion always falls back to JSON. (b) The read path then returns placeholder rows (`"Mini-OTF Cold Parquet Record"`), not the archived data. (c) `upsert` on `archived_catalog` has no `onConflict: 'table_name'` and its error is ignored, so the manifest is not updated **but rows are still deleted**. (d) The storage watermark is computed but never checked, so it offloads every time. (e) Min/max stats come from unsorted rows. | [app/api/cron/offload/route.ts:48-148](app/api/cron/offload/route.ts), [lib/duckdb-engine.ts](lib/duckdb-engine.ts) | ◇ Code review |

### 🟡 Medium

| ID | Bug | Where | Status |
|---|---|---|---|
| BUG-08 | `npm ci` fails because `package-lock.json` is missing the `@tailwindcss/oxide-*` and `lightningcss-*` platform packages. CI and Docker builds will fail. | `package-lock.json` | ✔ Verified |
| BUG-09 | **Rejected signups can still be approved.** Only `status === 'Approved'` is blocked. | [context/app-context.tsx:2595](context/app-context.tsx) | ◇ Code review |
| BUG-10 | **The Calendar API is not connected to the UI**, which uses context state. Its in-memory store resets on restart and differs between serverless instances. | [app/api/events/calendar/route.ts:20](app/api/events/calendar/route.ts) | ◇ Code review |
| BUG-11 | **The database schema and the app disagree.** The schema has 3 roles and the app has 8. The schema has no tables for projects, events, chat, organizations or branches. | [supabase/schema.sql](supabase/schema.sql) vs [types/ngo.ts](types/ngo.ts) | ◇ Code review |

### 🔵 Low
- **BUG-12:** "Send Mail" only shows a success toast; no email is sent ([app/forms/[id]/page.tsx:146](app/forms/[id]/page.tsx)).
- **BUG-13:** list keys use the array index (`key={idx}`) in the builder, chat and calendar, which causes wrong re-renders when items are reordered or removed.
- **BUG-14:** very large files: `app-context.tsx` (2,933 lines) and several pages over 1,500 lines. They are hard to maintain and test.

### UI test execution log

| # | Test case | Expected | Actual | Result |
|---|---|---|---|---|
| UI-01 | Open `/` without logging in | Redirect to login | Super Admin dashboard | ❌ |
| UI-02 | Login with an unknown email and wrong password | Error message | Redirect as Super Admin | ❌ |
| UI-03 | Volunteer opens `/admin/approvals` | Access denied | Page loads with all controls | ❌ |
| UI-04 | Volunteer clicks Approve | Blocked | User created, temp password shown | ❌ |
| UI-05 | Open `/forms/<invalid-id>` | 404 | Another form's data | ❌ |
| UI-06 | Sign Out, then press Back | Login required | Still logged in | ❌ |
| UI-07 | Approve a user, then refresh | Data kept | Data lost | ❌ |
| UI-08 | Bulk approve 3 pending | Unique users | Duplicate IDs | ❌ |
| UI-09 | 375px mobile layout | No horizontal overflow | `scrollWidth = 375`, 0 overflowing elements | ✅ |

---

## 4. What's Done Well
- ESLint passes with no warnings.
- The responsive layout works: the mobile viewport has no horizontal overflow.
- There is no `dangerouslySetInnerHTML` or `eval`, and React output escaping blocks the XSS payloads seen in testing.
- The chat page checks channel access before showing messages (client-side only).
- `.env*` files are git-ignored, and no real API keys were found in git history (only the placeholder `MY_GEMINI_API_KEY`).
- The design system is consistent, and the architecture docs (`RoadMap.md`, `STSFlow.md`, `UsersFlow.md`) are good.

---

## 5. Recommended Fix Plan

**Phase 1: make it build (about 1 day)**
1. Add the missing type imports, fix the wizard step type and delete the dead Permissions block (BUG-01).
2. Run `npm install` to regenerate the lockfile and commit it (BUG-08).
3. Upgrade `next` to the latest patched 15.x release and run `npm audit fix` (SEC-04).

**Phase 2: real auth and data (the main work)**
4. Wire in Supabase Auth: real login, session cookies, `middleware.ts` route guards and real sign-out (SEC-01/02/11, BUG-05).
5. Remove the role switcher and hard-coded seed credentials from production builds (SEC-03/10).
6. Move state from `app-context` into Supabase tables, and extend the schema to cover every entity (BUG-02/11).
7. Build a public `/f/[id]` form-filling page that calls `addSubmission` (BUG-03).

**Phase 3: harden**
8. Add an auth and role check at the top of every API route; make the cron route fail closed; use parameterized DuckDB queries (SEC-06–09, 14, 15).
9. Fix the RLS policies: block self-promotion and enable RLS on every table (SEC-05, 20).
10. Add security headers in `next.config.ts` (SEC-16) and neutralise formulas in CSV export (SEC-17).
11. Generate IDs with `crypto.randomUUID()` and temp passwords with `crypto.getRandomValues` (BUG-04, SEC-13).
12. Fix the offload pipeline before enabling it, or disable it (BUG-07).

**Phase 4: tests**
13. Add Vitest unit tests for the context logic (approve, quota, password) and Playwright e2e tests for UI-01…UI-09 above, and run them in CI together with `tsc` and `npm run build`.

---

*Testing was non-destructive, run against a local dev server only. No external services were contacted except the npm registry (for `npm audit`).*
