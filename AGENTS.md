# AGENTS.md

Instructions for coding agents working on **Engagement Manager**, a web app for tracking offensive-security engagements. It stores **strictly confidential** client data: security is part of every task, not a separate pass. **Every feature and fix must comply with the OWASP Top 10:2025** (section 2).

## Quick reference

**Stack:** Next.js 16 (App Router), React 19, Prisma 8 (`@prisma/orm-postgres`) on PostgreSQL 15+, Node.js 26 LTS, vanilla CSS, JWT session cookies via `jose` backed by `Session` rows.

| Command | Use |
|---|---|
| `npm run dev` | Dev server on `0.0.0.0` (emits the Prisma contract first). Never `npx next dev`. |
| `npm run typecheck` | Next route types + `tsc`. CI adds `-- --noUnusedLocals --noUnusedParameters`. |
| `npm run lint` | oxlint |
| `npm test` | Unit tests (`src/**/*.test.ts`, no database) |
| `npm run test:reporting` / `npm run test:browser` | Integration / Playwright tests. Need `REPORTING_TEST_DATABASE_URL` pointing at an isolated local database named `reporting_tests`, migrated with `DATABASE_URL="$REPORTING_TEST_DATABASE_URL" npm run db:migrate`. Stop any running `npm run dev` before the browser suite. |
| `npm run build` | Production build |
| `npm run db:migrate` | Apply migrations (upgrades a Prisma 7 database once, then `prisma db migrate`). For installs and deploys. |
| `npm run db:seed` | Create the default `admin` account if missing |

| Path | Contents |
|---|---|
| `src/app/actions/` | Server Actions (all mutations) |
| `src/app/api/` | Route handlers (downloads, login) |
| `src/app/dashboard/` | Pages |
| `src/components/` | Shared components (`Modal.tsx`, `DetailModalActions.tsx`, …) |
| `src/lib/` | Server logic; `db.ts` is the database client |
| `src/prisma/` | Data contract `contract.prisma` and its emitted `contract.json` / `contract.d.ts` |
| `migrations/` | Prisma 8 migrations, snapshots and the `db` ref |
| `prisma/seed.ts`, `prisma/prisma7-migrations/` | Seed script; frozen Prisma 7 history (read-only) |
| `tests/` | Integration and browser tests |

## 1. How to work

These rules bias toward caution over speed; for trivial tasks, use judgment.

**Think before coding.** State assumptions. If a request is ambiguous — especially UI-only vs. database/schema change — present the interpretations and ask before changing anything. If a simpler approach exists, say so. Never assume a field addition or removal is UI-only; confirm with the user.

**Do exactly what was asked.** No extra features, UI polish, icons, tooltips, animations, abstractions for single-use code, or unrequested configurability. No error handling for impossible cases. If 200 lines could be 50, rewrite it.

**Make surgical changes.** Every changed line should trace to the request:
- Don't "improve" adjacent code, comments or formatting; don't refactor what isn't broken; match the existing style.
- Don't delete code you didn't make unused. Mention unrelated dead code instead.
- Remove what *your* change made unused (imports, functions, superseded files — see section 5).
- Create a file before importing it; a missing import crashes the Next.js compiler (`Module not found`).

**Define success, then verify.** Turn tasks into checks ("fix the bug" → a test that reproduces it, then passes). For multi-step work, state a short plan with a check per step. Finish with section 6.

## 2. Security: OWASP Top 10:2025 (mandatory)

Engagement Manager must follow the [OWASP Top 10:2025](https://owasp.org/Top10/2025/) to stay secure. It is the minimum standard for **every** change — new features, bug fixes, refactors and dependency updates — not an optional review at the end. A change that introduces or leaves open one of these risks is not done, even if it works. If you are unsure whether a change introduces a risk, say so before implementing, and never weaken an existing control (auth check, validation, limit, rate limit, header, password policy) to make something work.

**Required patterns**
- **Authorize on the server, every time.** `src/proxy.ts` only redirects; every Server Action and route handler must enforce auth itself: `requireAuth()` (`src/lib/require-auth.ts`) for authenticated mutations, `requireAdminAuth()` + `isAdminError()` (`src/lib/require-admin.ts`) or an explicit database-backed role check for admin-only work. Hidden UI is not security.
- **Validate on the server** with Zod schemas aligned to the contract's enums; client checks are convenience only.
- **Mutations are Server Actions.** Don't add cookie-authenticated `fetch()` POST/DELETE routes (CSRF-prone). Backup/restore/reset live in `src/app/actions/db.ts` and require password re-confirmation. `GET /api/db/backup` only downloads an already-exported file, with an admin session **and** a short-lived token from `createBackupDownloadToken` — it never creates a dump.
- **Database access:** use the ORM, or `db.raw.sql\`…\`` whose interpolated values are bound as parameters. Never concatenate user input into SQL. Escape user input in LIKE/ILIKE patterns with `escapeLikePattern()` (`src/lib/like-pattern.ts`).
- **File paths:** never pass user-controlled paths to `fs`. Screenshots are served only through `resolveUploadFilePath()` and only for filenames that exist as `Screenshot` rows.
- **Shell commands:** `execFile` with argument arrays and explicit timeouts (`pg_dump`, `pg_restore`, `zip`); keep credentials out of argv and child environments.
- **Client IP / rate limits:** don't trust `X-Forwarded-For` unless `TRUST_PROXY` is enabled behind a proxy that overwrites it, and then only its right-most entry (`src/lib/request-client-ip.ts`); the app then listens on loopback only.
- **Sessions & secrets:** `JWT_SECRET` ≥ 32 characters in production (`src/lib/jwt-secret.ts`), no hardcoded fallback outside development; `HttpOnly`, `SameSite=Lax` cookies.
- **Passwords:** 16–128 characters with upper, lower, number and symbol — never weaken (`src/lib/auth/password.ts`); cap length before Argon2.
- **CSP:** `src/proxy.ts` sets per-request nonces; keep the root layout dynamic (`connection()`).
- **Client boundaries:** never import `@/lib/db`, `fs`, secrets or password hashes into Client Components; never return passwords or tokens in Server Action state.
- **Backups:** restore accepts only the structured application archive, refuses backups taken on Prisma 7, and runs a transactional `pg_restore`.

**What to watch for here**

| Risk | Examples in this app |
|------|----------------------|
| **A01 Broken Access Control** | Missing `requireAuth()` on a new action; IDOR on uploads/findings; assuming the proxy protects `/api/*` |
| **A02 Security Misconfiguration** | Missing security headers; public report caching; `NODE_ENV` mis-set in production; committed `.env` |
| **A03 Software Supply Chain Failures** | Run `npm audit` before deploy; pin dependencies and CI actions; review parser and PDF dependencies |
| **A04 Cryptographic Failures** | Weak/missing `JWT_SECRET`; unprotected backups and database files; insecure transport |
| **A05 Injection** | Unsafe raw SQL, Markdown HTML, XML entities, path traversal, shell interpolation |
| **A06 Insecure Design** | No upload/render limits; self-approved findings; stale edits overwriting newer work; fetching user-supplied URLs (SSRF) |
| **A07 Authentication Failures** | No login rate limiting; password change without current-password check; stale JWT roles |
| **A08 Software or Data Integrity Failures** | Zip-slip on restore; tampered imports; silently changing issued reports; trusting client-supplied approval or import fingerprints |
| **A09 Security Logging and Alerting Failures** | Missing audit events; logging passwords, tokens, confidential finding text, or stack traces to clients |
| **A10 Mishandling of Exceptional Conditions** | Partial evidence writes; transactions without rollback; unbounded parser/render failures; returning success after failed persistence |

**When creating a feature**
1. Before coding, name the OWASP categories the feature touches (use the table above) and how each is handled.
2. Enforce authorization in every new Server Action and route handler; check ownership of the records it reads or changes (A01).
3. Validate and bound all input on the server: Zod schemas, length and size caps, allowlisted types and values (A05, A06).
4. Use the ORM or `db.raw.sql` parameters — never string-built SQL, shell commands or file paths (A05).
5. Keep confidential data out of responses, logs, caches and Client Components; responses with engagement data are private and `no-store` (A02, A09).
6. Make multi-step writes transactional, and fail visibly instead of reporting success after a failed write (A10).
7. Record security-relevant actions with the existing audit events, without confidential content (A09).
8. For uploads and downloads, allowlist types, cap sizes and validate resolved paths; for admin or destructive operations, require explicit confirmation in the UI and an admin check on the server.
9. Add tests for the security behaviour (unauthorized user refused, invalid input rejected), not only the happy path.

**When fixing a bug or vulnerability**
1. Find the root cause, and check whether the same pattern exists elsewhere (other actions, routes, pages) — fix every instance, not only the reported one.
2. Add a regression test that fails before the fix; for a security fix, add an assertion to `src/lib/security-regressions.test.ts` when the protection is a code pattern that could silently disappear.
3. Keep the fix inside the existing controls: never disable auth, validation, rate limits or CSP to make a fix work.
4. Report any OWASP risk you notice outside the task instead of leaving it unmentioned.

**Destructive operations:** never run a database reset, restore, wipe or delete-all against a real database without explicit written approval from the user. Use isolated fixtures (`reporting_tests`). When asked for a security review, check Server Actions, route handlers, auth/session code, uploads and backup/restore — not only the edited file.

## 3. Database (Prisma 8)

This is **Prisma 8**, not Prisma 7: there is no `schema.prisma`, `@prisma/client` or `prisma generate`, and Prisma 7 commands fail with `CLI.V7_COMMAND`. Before writing queries or migrations, read the bundled skill in `node_modules/@prisma/orm-postgres/skills/prisma-8/` (`references/queries-postgres.md`, `references/migrations.md`).

**Changing the schema** — the contract is `src/prisma/contract.prisma`. After every change, in this order:
1. `npx prisma contract emit` — regenerates `src/prisma/contract.json` and `contract.d.ts` (committed; CI fails when stale).
2. `npx prisma migration plan --name <descriptive_name>` — writes `migrations/app/<timestamp>_<name>/`. Review its `migration.ts`; data changes go in a `dataTransform`, never raw SQL.
3. `npx prisma db migrate` — applies it to your development database and advances the `db` ref (`migrations/app/refs/db.json`) that the next plan starts from. (`npm run db:migrate` never moves the ref; it is for installs and deploys.)
4. `npx prisma db verify` — signature and schema must match before testing UI or actions.
5. Update the forms, actions, validation and types that use the field — not just the UI — and the **Database Schema** list in `README.md`.
6. Commit the contract source, emitted files, migration folder, its snapshot under `migrations/snapshots/`, and `migrations/app/refs/db.json`.

Never reset or drop a database to fix a migration or signature problem. Never edit `prisma/prisma7-migrations/`: it is the frozen Prisma 7 history used only by `scripts/adopt-prisma7-database.ts`.

**Writing queries** — use `db` from `src/lib/db.ts`: `db.orm.public.<Model>`, `db.transaction(fn, { isolationLevel, timeout })`, `db.raw.sql`. Helpers that accept a client or a transaction take `Queryable`; inside a transaction use only `tx`, and never run two writes on one `tx` concurrently. Traps:
- A filter value of `undefined` **throws**. Put optional filters in `.with((q) => value !== undefined && q.where(...))` or `.with(optionalFilters({ ... }))`; never put a required or ownership filter there.
- `updateFirst()` / `deleteFirst()` return `null` when no row matches (Prisma 7 threw). Check for `null` wherever a missing row must fail.
- `updateAndCount()` / `deleteAndCount()` / `createAndCount()` return numbers; optimistic-lock checks compare them (`!== 1`). An increment is `fns.raw\`${f.version} + 1\`.returns('pg/int4@1')`.
- An included required relation is typed as possibly `null`: guard it, don't use `!`.
- Dates in raw SQL must be bound as `param(date, { codecId: 'pg/timestamp-date@1' })` (from `@prisma/orm-postgres/runtime`); timestamps are stored as UTC.
- Many-to-many links are replaced by deleting the junction rows (`EngagementToOperator`, `EngagementContacts`, `TrustedAgents`) and then `connect`ing, inside one transaction.
- The Prisma 8 packages must stay in `serverExternalPackages` in `next.config.ts`; bundled, they break raw-SQL parameters.

## 4. UI and Next.js

This version of Next.js has breaking changes from your training data: read the relevant guide in `node_modules/next/dist/docs/` before writing framework code.

**Components and actions**
- `'use client'` at the very top of any file that uses hooks (`useState`, `useEffect`, `useRouter`) or DOM events.
- Server Actions start with `'use server'`, return serializable results (`{ success: true }` / `{ error: 'Message' }`) or `redirect()` as in the patterns below — never throw raw errors to the client — and the UI shows the error states.

**Styling**
- Only vanilla CSS — no Tailwind, CSS-in-JS or UI libraries.
- Page panels keep the dark glassmorphism look via `.glass-panel` in `globals.css`.
- **Modals are fully opaque.** All modals use `src/components/Modal.tsx` (`modal-panel` + `glass-panel`); `.modal-panel` is solid `#171a21`, the backdrop solid `#0f1115`, and a `.glass-panel` nested in a modal is `#1e2128`. Never reintroduce transparency or backdrop blur on modals.
- Fix layout with CSS Grid or Flexbox, aligning right edges exactly as requested.

**Works from a LAN browser (required).** Controls that work on `localhost` often fail when the app is opened from another machine (`http://192.168.x.x:3000`) or in Safari, because hydration is late or never attaches handlers. Primary navigation and mutations must work from plain links and forms before React hydrates.

Root causes seen here — do not reintroduce:

| Symptom | Cause |
|--------|--------|
| Eye icons, New buttons, calendar cells dead remotely | Heavy `*DetailButton` / modal state on every table row |
| Modal shows but nav / page chrome bleeds through | Modal rendered inside `.glass-panel`; `backdrop-filter` traps `position: fixed` until the portal runs |
| Sidebar stays visible over a modal | Fixed modal inside `main` loses to the `position: fixed; z-index: 10` nav unless portaled outside `main` |
| Entire dashboard unclickable | `body.modal-open` + `visibility: hidden` / `pointer-events: none` on `.dashboard-main`, stuck after close |
| Modal backdrop click does nothing remotely | `onClick` / `window.location.assign` on the backdrop instead of a real link |
| Saved edits look right in detail, but the list / reopened detail shows old data | Save via `onClick` + action return value + local `setState`; RSC cache not refreshed — use a form submit + server `redirect()` |

Patterns for every list page, modal and admin action:
1. **URL-driven modals** — open/create/confirm via search params (`?detail=`, `?create=`, `?edit=1`, `?delete=1`, `?db=reset`, …). Build hrefs with `buildPathQuery()` / `buildDetailHrefs()` (`src/lib/list-view-params.ts`) so sort/filter state survives. Close = link to the same path without the modal params.
2. **Light rows** — rows use `DetailEyeLink` (a plain `<a href>`), never a full `*DetailButton` per row.
3. **Heavy modal only when open** — render one `*DetailButton` or modal component at page level, as a sibling outside any `.glass-panel` (likewise `DatabaseResetModal`, `DatabaseRestoreModal`).
4. **Portal all modals** — `Modal.tsx` portals into `#modal-root` (`src/app/layout.tsx`), whose high `z-index` in `globals.css` keeps overlays above the sidebar.
5. **Close with real links** — pass `closeHref`; `Modal` renders a full-screen `<a href={closeHref}>` behind the panel. No backdrop `onClick` or `router.push` for dismissal.
6. **Links and forms for critical actions:**
   - navigation / open modal → `<Link href>` or `<a href>`; file download → a GET route such as `/api/db/backup` linked with `<a href>`
   - detail delete → `<form action={delete*FromDetail}>`; `finishDetailDelete()` (`src/lib/detail-delete-form.ts`) redirects with `?deleteError=` on failure
   - detail save → `<form action={update*FromDetail}>`; `finishDetailUpdate()` returns to the list, or to `?detail=&edit=1&saveError=` on failure. `DetailEditFormFields` carries hidden `id` / `sort` / `dir` (plus extras such as `finding` on engagements); Edit/Delete header actions are in `DetailModalActions.tsx`
   - admin mutations → `<form action={serverAction}>`, redirecting with `?dbError=` / `?dbMsg=`
   - keep `onClick` for pickers, dropdowns and other purely local UI
7. **Small client islands** — `*Client.tsx` wrappers own layout chrome only; no large `useState` blocks that gate whether primary buttons work (see the `UsersClient` database section).
8. **No `body.modal-open`** to hide the dashboard; use the opaque full-viewport overlay. `ModalCleanup` clears stuck `modal-open` / `overflow` on dashboard mount.

Before calling UI work done: primary actions use `<a>` / `<Link>` / `<form action>`; detail save and delete use `*FromDetail` forms with a server `redirect()`; modals render outside `.glass-panel`, portal to `#modal-root` and close through `closeHref`; after saving, the list and the reopened detail show fresh data; and it was tested from a remote LAN browser with a hard refresh, not only `localhost`.

## 5. Files, environment and Git

**Leftover files.** Check after refactors (route → action, renames, moves, schema or seed changes) and before finishing: run `git status` and confirm every file still has a purpose. When a file replaces another, delete the old one in the same change. Common orphans here: one-off scripts at the repo root, duplicate configs or seeds (the only seed is `prisma/seed.ts` via `npm run db:seed`), unused scaffold assets (`public/*.svg`, `*.module.css`), empty route directories. Before deleting, search for imports and path references, including `package.json` scripts, `prisma.config.ts` and the README — don't trust memory. Mention pre-existing orphans instead of deleting them, unless your change clearly supersedes them. Never leave throwaway helper scripts in the repo.

**Environment.** When changing `.env` variables or database credentials: update `.env`, document the variable (name and purpose — never its value) in `README.md`, apply the change in PostgreSQL, and restart the dev server; it caches environment variables.

**Git.**
- Run `git status` after creating files; a fresh clone must never depend on uncommitted files.
- Show the user the files and the proposed commit grouping (usually 1–3 logical commits with descriptive messages) and get approval before committing or pushing, unless they have said "you take care of it".
- Work on a branch and merge through a pull request; `main` is where Dependabot and CI merge.

## 6. Before you finish

- `npm run typecheck`, `npm run lint` and `npm test` pass.
- For database, auth, report or upload changes: `npm run test:reporting` and `npm run test:browser` against `reporting_tests`.
- Every change: confirm it meets section 2 (OWASP Top 10:2025) — auth, validation, injection, data exposure and error handling.
- For security-sensitive changes: `npm run build` and `npm audit`, and re-read section 2.
- The dev server log shows no new errors, and the change was exercised in the app where practical.
- `git status` shows no stray or orphaned files.

## 7. Troubleshooting

- `net::ERR_CONNECTION_REFUSED` → start the app with `npm run dev` (not `npx next dev`).
- Odd behaviour after a schema change → `npx prisma contract emit`, then clear `.next` (`rm -rf .next`) and restart.
- `CONTRACT.SIGNATURE_MISSING` or `MIGRATION.*` errors → `npm run db:migrate`, then `npx prisma db verify`; never reset the database.
- Styles not applying → check the component imports its CSS file.
- Screenshots from the user: reference the specific fields and alignment problems shown, and give complete, ready-to-use fixes (with before → after diffs when helpful).

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

<!-- BEGIN:nextjs-agent-upgrade -->

## Next.js upgrade reminders

Upgrade reminders emitted by this project's installed Next.js CLI during `next dev` or `next build` are part of the `experimental.agentUpgrade` workflow. Follow these reminders' instructions while respecting user instructions declining upgrades.

<!-- END:nextjs-agent-upgrade -->
