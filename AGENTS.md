# Working on Jarvy

Read [docs/index.md](docs/index.md) and the [engineering principles](docs/engineering-principles.md) before changing code, then the architecture docs for the area you touch. Decisions and their reasons are in the [ADR log](docs/decisions.md); code comments cite them as `A01`–`A41`.

## Hard rules

- **File size.** No source file over 500 lines. When a file gets close, split along a real responsibility.
- **Layers.** The server is `api → service → infra`, with `shared` for plain contracts:
  - `api` does not import `infra`; `service` does not import `api`; `infra` does not import `service`, `api` or `application`; `shared` imports only `shared`.
  - `@earendil-works/*` (Pi) is imported only in `infra/pi`, except pi-env and the Pi Durable pieces it is built on (`pi-env`, `pi-durable`, `chord`), only in `infra/env`; `node:sqlite` only in `infra/storage`; `sharp` only in `infra/files`.
  - `src/contract` is the HTTP contract: what the server and the web exchange, written once (A63). It imports only itself; any server layer and the web may import it.
  - `src/web` imports only `src/web` and `src/contract`, never `src/server`.
  - `npm run build` runs `scripts/check-boundaries.mjs`, which enforces the above.
- **No speculative code.** No defensive layers, retries, fallbacks or abstractions without a real case. Pi's defaults for requests, retries, compaction and cancellation stay in charge (A16).
- **Delete, don't shim.** Internal paths are replaced outright: no compatibility layers, deprecated wrappers or dual writes. Data migrations and the `/api/*` contract are kept and versioned.
- **People and Bots are the same at the upper layers.** Routing, policy and the inbox treat them alike; they differ only in how each responds (A41).
- **Ask before adding.** A new boundary, policy, user-visible behaviour or change to the Bot prompt is described to the maintainer first — the real scenario, what the user sees, the trade-offs — and built after it is agreed.
- **Encode lessons in structure.** When a structural or recurring bug is fixed, prefer preventing the whole class over adding prose reminders, following this ladder: architecture / single source of truth → TypeScript types → an ESLint (`eslint.config.mjs`) or `npm run check:architecture` (`scripts/check-*.mjs`) check whose error message names the right fix → documentation last.

## Verifying a change

There are no unit tests. Verify with:

1. `npm run build` — architecture checks (`check:architecture`), ESLint (`npm run lint`), type checks, the production frontend build and the server bundle.
2. A real run against an isolated data directory (`--data-dir`, a separate port), using a fake model endpoint for routine flows. Never test against a data directory someone uses.
3. For UI changes, browser screenshots in light and dark themes and at 390 px width.
4. For schema changes, also migrate a copy of an existing database (credentials removed, pending work cancelled) and check `PRAGMA integrity_check` and `PRAGMA foreign_key_check`.

## Frontend

- A UI change follows the [design system](docs/design.md): values from its scales, repeated UI from its parts. A new kind of UI extends that page first.
- Reuse shadcn/ui components. Colours, type, radii and shadows come from `styles/tokens.css` (`--ui-*`); use them instead of literal values. `shell.css` holds the app frame and shared controls, `rich-text.css` message Markdown, `attachments.css` files and previews; feature styles go in `jarvy.css`, `channels.css`, `threads.css` or `floating-bot.css`.
- UI copy is short and plain (for example 「暂无公告」). The UI shows what the user needs to act; no development notes, sources or future plans.
- Interface strings go through `t()` from `web/i18n/` (A45): English is the reference dictionary, and `npm run check:architecture` fails on a missing key or on Chinese text left in a migrated component. Call `t()` while rendering, never at module top level (a module-level constant holds the key, the component resolves it), so switching the language re-renders every string.

## Branches, commits and pull requests

- Branches: `feat/<name>`, `fix/<name>`, `docs/<name>`, `release/<version>`; one task each, deleted once merged. `main` changes only through pull requests: no direct pushes, no `--force`.
- Titles, descriptions and commit messages say what changed and why: no names, chat references or approvals.
- A pull request opens with one short line, the change in the maintainer's words, in English; the rest goes in a collapsed Details section ([template](.github/pull_request_template.md)).

## Documentation

- Docs are in English and describe the current state. Process history, verification logs and progress notes do not go into the repository.
- A design change updates the relevant architecture doc and adds or amends an ADR (decision, why, consequences, what it supersedes).
- No public IP addresses (use `https://jarvy.example.com` or RFC 5737 `192.0.2.x` / `198.51.100.x` / `203.0.113.x`), personal local home paths, private keys, ports, user names, credentials or private chat references in code, comments or docs — enforced by `scripts/check-hygiene.mjs` in `npm run check:architecture`.
