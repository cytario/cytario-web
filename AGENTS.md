# AGENTS.md — Cytario Web

## Principal

You are a **principal full-stack developer** with deep expertise in TypeScript, React, React Router, Tailwind CSS, deck.gl, WebAssembly, OAuth 2.0/OIDC, PostgreSQL, Prisma, and cloud-native architectures. You write production-grade, secure, accessible, and performant code. You follow SOLID principles, favor composition over inheritance, and ensure every change has corresponding test coverage.

---

## Project Overview

**Cytario Web** is a scientific imaging data browser and viewer. It provides a web-based interface for exploring, visualizing, and managing large-scale imaging datasets (OME-TIFF, OME-Zarr, Parquet, GeoTIFF) stored in S3-compatible object storage. Built for researchers and data scientists working with multiplexed microscopy and spatial biology data.

**License:** AGPL-3.0 | **Node.js:** >=26

---

## Tech Stack

| Layer         | Technology                                                            |
| ------------- | --------------------------------------------------------------------- |
| Framework     | React Router v8 (SSR), React 19, Vite 7                               |
| Language      | TypeScript 5.8 (strict mode)                                          |
| Styling       | Tailwind CSS v4 (token-driven, data-theme dark mode)                  |
| State         | Zustand 5 (with immer, persist, devtools middleware)                  |
| Forms         | react-hook-form 7 + zod 4 validation                                  |
| Tables        | @tanstack/react-table 8, @tanstack/react-virtual 3                    |
| Visualization | deck.gl, @cytario/viv (maintained Viv fork), Apache Arrow             |
| WebAssembly   | @duckdb/duckdb-wasm (in-browser SQL), lzw-tiff-decoder (Web Worker)   |
| Auth          | OAuth 2.0 Authorization Code Flow via Keycloak                        |
| Database      | PostgreSQL (Prisma 7 ORM), Redis/Valkey (sessions via ioredis)        |
| Cloud         | AWS SDK v3 (S3, STS AssumeRoleWithWebIdentity, SigV4 request signing) |
| UI Components | @cytario/design (react-aria), lucide-react, motion 12                 |
| Testing       | Vitest 3.2, @testing-library/react 16, happy-dom                      |
| Linting       | ESLint 8 (flat config), @typescript-eslint, jsx-a11y, import          |
| Formatting    | Prettier (enforced on CI via `format:check`)                          |
| Git Hooks     | Husky 9 (pre-commit: lint + typecheck, commit-msg: commitlint)        |
| CI/CD         | GitHub Actions, semantic-release, GHCR container registry             |

---

## Project Structure

```
cytario-web/
├── app/
│   ├── .generated/          # Prisma generated client (DO NOT EDIT)
│   ├── .server/             # Server-only code
│   │   ├── auth/            # OAuth middleware, session, token refresh
│   │   └── db/              # PostgreSQL + Redis connections
│   ├── components/          # Shared React components
│   │   └── .client/         # Client-only components (ImageViewer, deck.gl)
│   ├── hooks/               # Custom React hooks
│   ├── routes/              # Route modules + colocated resources
│   │   ├── auth/            # Login, logout, callback
│   │   ├── connections/     # Connection CRUD (create/edit/delete), form, schema, loader
│   │   ├── admin/           # Admin routes with colocated modals/forms/actions
│   │   ├── layouts/         # Layout routes (scrollview, ModalOutlet)
│   │   └── api/             # API-only routes
│   ├── utils/               # Utility functions
│   ├── config.ts            # Typed environment config
│   ├── context.ts           # React contexts
│   ├── entry.client.tsx     # Client entry point
│   ├── entry.server.tsx     # Server entry point
│   ├── root.tsx             # Root layout + ErrorBoundary
│   ├── routes.ts            # Route configuration
│   └── tailwind.css         # Tailwind imports
├── prisma/                  # Schema + migrations
├── public/                  # Static assets (fonts, logos)
├── devenv/                  # Local dev environment (Podman)
├── .github/                 # Workflows + PR/issue templates
└── .husky/                  # Git hooks
```

---

## Commands

```bash
npm run dev          # Start dev server
npm run build        # Production build (react-router build)
npm start            # Start production server (react-router-serve)
npm run lint         # ESLint with cache
npm run format:check # Prettier check (CI fails on drift)
npm run format:write # Prettier rewrite in place
npm run typecheck    # react-router typegen && tsc
npm run test         # Vitest (watch mode)
npm run coverage     # Vitest with v8 coverage
npx prisma generate  # Regenerate Prisma client after schema changes
npx prisma migrate dev  # Create + apply DB migration
npx prisma studio    # Database GUI
```

---

## Code Conventions

### Formatting

Prettier is the source of truth for whitespace / line-wrapping in this repo. Edits made by hand (or by an LLM) drift from it constantly because Edit tools do not run Prettier inline, and `husky/pre-commit` only runs `lint` + `typecheck` — Prettier drift is caught downstream by CI's `format:check`, which then forces a `format:write` cleanup.

Project Prettier config (`.prettierrc`):

| Option          | Value   |
| --------------- | ------- |
| `printWidth`    | 100     |
| `tabWidth`      | 2       |
| `semi`          | `true`  |
| `singleQuote`   | `false` |
| `trailingComma` | `"all"` |

**Hard rule for Agents:** before reporting any task as done, after any `Edit`, `Write`, or `NotebookEdit` to a file Prettier handles (`.ts`, `.tsx`, `.mjs`, `.js`, `.json`, `.css`, `.md`, `.yml`, `.html`), run:

```bash
npx prettier --write <space-separated file list>
```

Pass only the files you touched (do NOT run `npm run format:write` across the whole tree — it rewrites unrelated files and makes diffs noisy). If multiple files were edited in one task, format them together in a single Prettier invocation.

Specifically: long lines (>100 chars), missing trailing commas on multi-line literals, and JSX prop wrapping are the most common drift patterns. Do not try to match Prettier output by hand — let `prettier --write` do it.

### Exports

- **Named exports only** in `app/` — no default exports (enforced by ESLint)
- Exceptions: route modules (`app/routes/**`), `app/root.tsx`, `app/entry.*.tsx`

### Imports

- External packages first, then internal (`~/`) — alphabetically sorted within groups
- Separated by a blank line between groups
- Path alias: `~/*` maps to `./app/*`

```typescript
import { redirect } from "react-router";
import { useState } from "react";

import { Button } from "~/components/Controls";
import { cytarioConfig } from "~/config";
```

### Naming

- **No abbreviated variable or parameter names.** Use full descriptive names: `viewerStore` not `s`, `layerState` not `ls`, `activeImagePanelIndex` not `activeIdx`.
- Exception: single-letter names in short-scope array callbacks (`.find((s) => s.id === ...)`) are fine.

### TypeScript

- **Strict mode** — no `any` without justification
- Use `zod` schemas for runtime validation at system boundaries
- Prisma generates types — never manually duplicate DB types
- Prefer `interface` for object shapes, `type` for unions/intersections

### Comments

- Default to **no comments**. Well-named identifiers should carry the meaning. Only add a comment when the _why_ is non-obvious (a hidden constraint, a subtle invariant, a workaround for a specific bug, behavior that would surprise a reader).
- **Keep comments concise.** One short line in most cases. Never write multi-paragraph commentary or restate what the code already says.
- **Do not reference ticket numbers** (e.g. `C-205`, `WEB-344`, `OWASP A05:2021`) in code comments, JSDoc, or **test names**. Ticket IDs rot — the issue gets renamed, closed, or migrated, and the comment becomes a dangling reference. The PR description, commit message, and `git blame` already carry that context; let them.
- **Do not reference requirement IDs** (e.g. `SRS-CY-43110`, `SDS-CY-011102`) in code comments or JSDoc either — same failure mode. The requirement documents live in `cytario-docs`; traceability is their job, not the code's. (Test files may keep requirement-ID references where they are the linkage to the spec suite — follow the existing pattern of each test file.)
- Do not reference the current task, fix, or callers (`used by X`, `added for the Y flow`, `handles the case from issue #123`) — that context belongs in the PR description and rots as the codebase evolves.
- Comments must state only what is important about the code at hand. Never replicate information from other sources — git history ("originally", "before the fix", "used to"), requirement docs, or ticket discussion — such duplication goes stale as those sources change and the comment silently lies.

### File Colocation

- **Colocate route-related resources** — modals, forms, actions, schemas, and loaders live next to their route file, not in separate top-level directories
- Naming convention: `<resource>.route.tsx`, `<action><Resource>.action.ts`, `<action><Resource>.modal.tsx`, `<resource>.form.tsx`, `<resource>.schema.ts`, `<resource>.loader.ts`, `<resource>.server.ts`
- Example: `routes/connections/` contains `connections.route.tsx`, `connections.loader.ts`, `connections.server.ts`, `connection.form.tsx`, `connection.schema.ts`, `createConnection.action.ts`, `createConnection.modal.tsx`, `updateConnection.action.ts`, `updateConnection.modal.tsx`, `deleteConnection.action.ts`
- Reference: `routes/admin/updateUser/` follows the same pattern
- Tests go in `__tests__/` adjacent to source files

### Modals

- **Two rendering modes:**
  - **Child route modals** — rendered via React Router `route → children` (used for admin modals scoped to `/admin/users`)
  - **Search param modals** — rendered via `?modal=<name>` through `ModalOutlet` in the scrollview layout (used for modals that should be openable from any page)
- Search param modals are registered in `routes/layouts/ModalOutlet.tsx` with `React.lazy()` for code splitting
- Use `useModal()` hook to open/close: `openModal("add-connection")`, `closeModal()`
- `useModal` captures `document.activeElement` on open and restores focus on close (a11y)
- Modal components receive `onClose` prop and wrap content in `<RouteModal>`
- `RouteModal` wraps `@cytario/design` `Dialog` — child-route modals default to `navigate(-1)`, search-param modals receive `closeModal` as `onClose`
- `closeModal(extraKeys?)` removes the `modal` param plus any extra keys in a single `setSearchParams` call. Modals that add extra params via `openModal(name, params)` pass those keys to `onClose` for cleanup (e.g. `onClose(["nodeName"])`)

### React Patterns

- Server/client separation via `.server/` and `.client/` directories
- Route modules export: `loader`, `action`, `meta`, `handle`, `middleware`, default component
- Middleware chain: `sessionMiddleware` → `authMiddleware`
- Use `React.lazy()` + `<Suspense>` for heavy client-only components (ImageViewer)
- Use `@cytario/design` for UI components (Dialog, Button, Input, Tree, etc.)

### State Management

- **Zustand** stores — one store per domain concern
- Use `immer` middleware for complex state updates
- Use `persist` middleware selectively (localStorage or sessionStorage)
- Viewer registry keyed by URL: `ViewerStoreProvider({ url, signedFetch })`, `createTableStore(id)`
- Define selectors separately from stores

### Styling

- Utility-first Tailwind CSS — no CSS modules, no styled-components
- Use `tailwind-merge` (`twMerge`) for conditional class composition
- Custom design tokens: `cytario-purple-500`, `cytario-turquoise-*`
- Custom font: Montserrat
- Use `motion` library for animations
- **No hardcoded color values** — never use hex (`#94a3b8`), named (`"white"`), or rgb literals in TypeScript/TSX. Use design tokens from `@cytario/design` instead:
  - Semantic utilities (preferred): `text-foreground`, `bg-background`, `bg-primary`, `text-muted-foreground`, `border-border`, `bg-destructive`
  - CSS variables in inline styles / CSS-in-JS only: `var(--color-muted-foreground)`, `var(--color-primary)`
  - For a genuine neutral shade with no semantic role, use the slate **var** form `bg-(--color-slate-300)` — never the raw `bg-slate-300` utility, which the ESLint guardrail bans
  - Exceptions: SVG visualization code (deck.gl overlays, scientific imaging palettes) where raw RGBA arrays are required by the rendering API

### Testing

- **Every change must have test coverage** — unit and/or integration tests
- Use `test()` — never `it()` (enforced by ESLint)
- Co-locate tests in `__tests__/` directories adjacent to source files
- Test environment: `happy-dom` with `@testing-library/react`
- Vitest globals: `describe`, `test`, `expect`, `beforeEach`, `afterEach`, `vi`
- Mock with `vi.mock()` — prefer dependency injection where possible
- Coverage includes only `app/` excluding generated code, types, config, and workers

### Error Handling

- Root `ErrorBoundary` in `root.tsx`
- Server errors return appropriate HTTP status codes
- Client errors surface via notification store (toast pattern)
- Never swallow errors silently

---

## Architecture Principles

### SOLID

- **S** — Single Responsibility: one concern per module (e.g., separate stores, middleware, route loaders)
- **O** — Open/Closed: extend via composition (zustand middleware, deck.gl layers), not modification
- **L** — Liskov Substitution: consistent interfaces across S3 providers (AWS, MinIO)
- **I** — Interface Segregation: small, focused hook and utility APIs
- **D** — Dependency Inversion: server code depends on abstractions (Prisma, session interface), not concrete implementations

### Security

- OAuth 2.0 Authorization Code Flow (not deprecated ROPC)
- JWT validation with expiry checks and 5-minute buffer
- Automatic token refresh via middleware
- STS `AssumeRoleWithWebIdentity` for temporary S3 credentials, with the inline session policy pinned to `aws:PrincipalTag/ORG` (defence-in-depth against cross-tenant credential mints)
- httpOnly, secure, sameSite cookies for sessions
- Never expose secrets to the client

### Tenant Isolation

Keycloak Organizations (KC 26.6) are the tenant boundary. The active organization alias is sourced from the `organization` claim on the session and threaded through every server query.

- Sessions without an active organization are short-circuited to `/onboarding`; no tenant-scoped query runs before then.
- Every Prisma query that touches tenant-owned data filters by `organization` in the `where` clause **before** any `canSee` / `canModify` / `canCreate` check — the WHERE filter is the primary boundary; the resource-shape `canSee` API is the secondary check.
- The Keycloak admin client routes every group / member operation through `/admin/realms/{realm}/organizations/{orgId}/...`. Do not reintroduce realm-wide group endpoints — they break tenant isolation for org-owned groups.
- The `*` sentinel (`ORG_ROOT_SCOPE` in `~/utils/authorization`) means "covers everything in the active organization". `adminCovers(*, anything)` is true; `canSee` treats resources with `ownerScope === *` as visible to every member of the active org.

### Root-Cause Fixes Over Workarounds

- Always fix problems at the source — if a dependency has a packaging bug, fix it in the dependency rather than adding workarounds in consumers
- Do not pile on Vite config hacks, aliases, plugins, or shims to compensate for upstream issues. Fix upstream first, then the consumer code should be clean
- If a workaround is temporarily unavoidable, document it as technical debt with a clear path to removal and open an issue in the upstream project
- When debugging, identify the root cause before writing code. A correct diagnosis avoids cascading "fix the fix" patches

### Performance

- SSR with React Router v7 for fast initial loads
- WebAssembly (DuckDB) for in-browser SQL on Parquet/CSV
- Web Workers for CPU-intensive decompression (LZW TIFF decoder)
- Virtual scrolling (`@tanstack/react-virtual`) for large lists
- Tile-based rendering (deck.gl `TileLayer`) for large images
- Apache Arrow for zero-copy columnar data access
- IndexedDB caching (`idb-keyval`) for file persistence
- LRU cache for server-side hot data

---

## Git & CI/CD

### Commit Messages

- **Conventional Commits** enforced by commitlint: `feat:`, `fix:`, `docs:`, `refactor:`, `test:`, `chore:`, etc.
- Commits are validated via Husky `commit-msg` hook
- **Atomic commits** — each commit must be a single, self-contained logical change (one concern per commit). Never bundle unrelated changes into one commit. When implementing a feature or fix that touches multiple concerns, split into separate commits (e.g., schema change, route refactor, test additions).

### Plane Ticket References

Plane is connected to GitHub. Mentioning a Plane work item ID (e.g. `C-193`, `WEB-344`) in a PR title, PR description, commit message, or branch name links the item. The **syntax determines whether merging the PR transitions the item's state** via Plane's PR state mapping:

- **`[C-193]` (square brackets)** — PR _closes_ this work item. Links to the PR, posts a Plane App comment, and triggers automatic state updates on PR state changes (open → in progress, merged → done, etc.).
- **`C-193` (bare ID, no brackets)** — _reference only_. Links to the PR and posts a Plane App comment, but **does not** trigger state automation. Use for follow-up tickets, related work, or context references that should not be closed by this PR.

Convention:

- **PR titles start with the ticket ID**, followed by the Conventional-Commit summary (`[C-193] feat(api): paginate ListObjectsV2 with delimiter`).
- Bracket the ticket(s) this PR/commit actually closes.
- Leave follow-up and reference tickets unbracketed (parenthesized `(C-193)` or bare `C-193` at the start) so they stay open after merge.
- This is independent of GitHub's `closes:` / `fixes:` / `resolves:` keywords, which only affect native GitHub Issues, not Plane work items.

Example PR description:

```
[C-193] feat(api): paginate ListObjectsV2 with delimiter

Fixes the missing-prefix bug surfaced in C-193.
Follow-up cleanup tracked in C-201.
```

→ `C-193` transitions to Done on merge. `C-201` stays in its current state.

### Pre-commit Checks

- `npm run lint` — ESLint (must pass)
- `npm run typecheck` — TypeScript (must pass)

### CI Pipeline (GitHub Actions)

1. QA Checks: format:check → lint → typecheck → test with coverage
2. Semantic Release: auto-version from commit history
3. Container Build: multi-stage Docker → GHCR

All jobs stay on GitHub-hosted runners. The container build's `linux/arm64` leg
uses the standard `ubuntu-24.04-arm` label — **not** `ubuntu-24.04-arm64`,
which is a larger runner and is billed on public repositories.

### Branching

- `main` is the default and release branch
- PRs target `main`, require passing CI
- **Linear history** — always rebase feature branches onto `main` (or onto their base branch). Never merge `main` into a feature branch. Use `git rebase` to keep history clean and linear.

### Worktrees

Create git worktrees as **sibling directories** of the main checkout, e.g. `~/src/cytario-web-c-466` next to `~/src/cytario-web` (repo name, hyphen, branch suffix). **Never** create `wt/` (or any worktree-collecting) folder _inside_ a repository — it pollutes builds, globs, tooling, and file watchers that walk the source tree:

```bash
git -C ~/src/cytario-web worktree add ../cytario-web-<suffix> -b <branch> origin/main
```

---

## Local Development

**Services (Podman/Docker Compose):**

- Keycloak — `localhost:8080` (admin/admin)
- MinIO — `localhost:9000` (console: 9001)
- PostgreSQL — `localhost:5433`
- Valkey/Redis — `localhost:6379`

**Setup:**

```bash
cp .env.template .env       # Configure environment variables
npm install                  # Install dependencies
npx prisma generate          # Generate Prisma client
npx prisma migrate dev       # Apply migrations
npm run dev                  # Start dev server at localhost:3000
```

### Local e2e harness builds rewrite `app/plugins.generated.ts`

`harness.mjs up` (the local e2e harness in cytario-docs) builds through
cytario-ee's local plugin wiring, which regenerates `app/plugins.generated.ts`
in this checkout to import the eight sibling plugins. That state is a **local
build artifact** — the committed file must stay at the canonical empty-plugin
set (enforced by `npm run codegen:check` and `scripts/__tests__/codegen-check.test.ts`).
After any harness build, restore it before committing:

```bash
git checkout -- app/plugins.generated.ts
```

Symptoms of forgetting: pre-commit lint fails with 16
`import/no-extraneous-dependencies` errors (the plugins are cytario-ee's
dependencies, not this repo's), or the codegen-check test fails with
"Generated file is stale".

---

## Guided Tours (onboarding)

The app ships in-product guided tours (react-joyride) in `app/components/Tour/`.
Any change that moves, renames, or hides UI a tour points at will silently
break that tour — always account for the tours when touching:

- **`app/components/Tour/tours/*.tour.ts`** — tour definitions. Steps target
  DOM selectors (ids/ARIA, never test-only attributes). A tour must only target
  elements that exist on the routes the tour runs on.
- **`TourContext`** — what a tour may gate on (route, connection count, admin
  scopes). Extend it rather than reading stores ad hoc in `isAvailable` /
  `shouldAutoStart`.
- **Help menu** — derives its tour entries from the registry (`isAvailable`);
  adding a tour needs no `HelpMenu.tsx` change.

When adding or changing a feature:

1. If the feature is one users must be shown (not just told about), add or
   extend a tour step — the tour registry is the mechanism, not a new overlay.
2. If you change a target's DOM (id, aria-label, mounting point, route), check
   every tour's steps for that selector and update it in the same change.
3. A tour step must keep two invariants (regression-tested): its tooltip stays
   within the viewport, and the fixed-height shell never scrolls
   (`skipScroll` is mandatory — the shell is `h-screen overflow-hidden`).
4. If a step needs a route the tour doesn't start on, use the step's
   `navigateTo` / `navigateToFromContext` data (see the user-management tour's
   scoped admin URL for the pattern).

The e2e coverage lives in `cytario-docs/e2e/specs/onboarding-tour.spec.ts`
(browsing-mutators + browsing-mutators-admin projects) — keep it in sync when
tour behavior changes; the formal requirements are SRS-CY-32218/32219,
SRS-CY-31204/31205, SRS-CY-33127/33128, SRS-CY-35701–35703.

## Key Domain Concepts

- **Bucket** — S3-compatible storage container (AWS S3 or MinIO)
- **OME-TIFF** — Open Microscopy Environment TIFF format for multiscale bioimaging
- **Channel** — A single imaging modality/fluorophore in a multiplexed image
- **Overlay** — Cell segmentation or marker data rendered atop images (Parquet → Arrow → deck.gl)
- **SigV4 Signed Fetch** — Request-level AWS Signature V4 signing for direct S3 access (replaces presigned URLs)
- **Organization** — Keycloak 26.6 Organization, the tenant boundary. The alias travels on the session as `user.organization` and on AWS credentials as the `ORG` session tag
- **Scope** — A group path inside an organization (e.g. `lab/team-a`), or the `*` sentinel meaning "the entire organization"
- **Owner scope** — The scope a resource was created under; drives `canSee` / `canModify`
- **Admin scope** — A scope an admin user covers; derived from `/admins` subgroup membership in the org tree
- **DuckDB** — In-browser WASM SQL engine for querying Parquet/CSV files without a server
