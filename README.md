# ReelForge

Private, owner-only video workspace by Brilina Dev.

ReelForge is built as a Cloudflare Workers application with static assets, a React + Vite + TypeScript interface, and Neon Postgres. The project is developed in phases; features are only enabled when their real processing path is implemented.

## Phase 1 status

- [x] Repository foundation
- [x] Cloudflare Worker API and static asset routing
- [x] Owner-only login with signed, HttpOnly session cookie
- [x] Neon Postgres connection and login-rate-limit schema
- [x] Watch, Edit and Create workspace sections
- [ ] Cloudflare deployment and phone verification

## Stack

- Cloudflare Workers + Workers Static Assets (not Pages)
- React, Vite and TypeScript
- Neon Postgres using the official `@neondatabase/serverless` driver
- GitHub Actions for secret-free CI checks
- Cloudflare Workers Builds for Git-connected deployment

## Repository layout

```text
/web                 React + Vite front end
/worker              Worker API, owner login and session security
/engine              Reserved for GitHub Actions video processing (later phases)
/engine/shared       Reserved shared processing helpers (later phases)
/db                  SQL schema and migrations
/.github/workflows   CI checks; processing workflows added in later phases
reelforge.config.ts  Central app configuration
README.md
SETUP.md
```

## Local development

Requires Node.js 22.12 or newer.

1. Install dependencies with `npm install`.
2. Run the front end with `npm run dev`.
3. Build the static site with `npm run build`.
4. Type-check with `npm run typecheck`.

The Vite development server serves the interface. To exercise the Worker API locally, use Wrangler after configuring local Worker secrets and a Neon database; deployed phone testing is the Phase 1 acceptance check.

## Deployment

Connect this public repository to **Cloudflare Workers Builds** (not Pages). Set the root directory to `/`, build command to `npm run build`, and deploy command to `npx wrangler deploy`. The Worker name must be `reelforge`, matching `wrangler.jsonc`.

Add the runtime secrets listed in [SETUP.md](./SETUP.md), apply [db/migrations/0001_initial.sql](./db/migrations/0001_initial.sql) in the Neon SQL Editor, then deploy.

## Security notes

- Never commit secrets, database URLs, user uploads, transcripts or generated media.
- Owner credentials are supplied as Cloudflare runtime secrets.
- Session cookies are signed, HttpOnly, Secure, SameSite=Strict and time-limited.
- Login attempts are rate-limited in Postgres; the database migration must be applied before owner login can work.
- The public repository contains code only. Do not place sensitive data in GitHub Actions logs or artifacts.

See [SETUP.md](./SETUP.md) for deployment and secret configuration.
