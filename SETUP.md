# ReelForge setup — Phase 1

This guide is written for setup in a mobile browser. Do not paste secrets into GitHub files, chat messages, screenshots or workflow logs.

## 1. Accounts

Create or sign in to:

- GitHub: https://github.com/
- Cloudflare: https://dash.cloudflare.com/
- Neon: https://neon.com/

The repository is public and named `blinkzdlfx-cell/reeel-forge`.

## 2. Create the Neon database

1. Open the Neon Console and create a Postgres project.
2. Choose a region reasonably close to your Cloudflare workload.
3. Open the project and choose **SQL Editor**.
4. Open `db/migrations/0001_initial.sql` in this repository, copy its contents and run it in the SQL Editor.
5. Open **Connect** for the database and copy the pooled connection string. Keep it private; this becomes the Cloudflare `DATABASE_URL` secret.

## 3. Add Cloudflare Worker secrets

1. Open Cloudflare Dashboard → **Workers & Pages**.
2. Create a Worker connected to the GitHub repository `blinkzdlfx-cell/reeel-forge`, or connect the repository to an existing Worker.
3. The Worker name must be `reelforge`.
4. In the Worker, open **Settings → Variables and Secrets**.
5. Add these as encrypted **Secrets** (not plain text variables):

| Secret | Value |
| --- | --- |
| `OWNER_PASSWORD` | A new, unique, strong password used only for ReelForge |
| `SESSION_SECRET` | A randomly generated secret with at least 32 random bytes |
| `DATABASE_URL` | The private Neon Postgres connection string |

Generate the session secret with a password manager's cryptographically secure generator. Do not reuse your owner password as the session secret.

## 4. Configure Workers Builds

For the connected Worker, open **Settings → Builds** and confirm:

- Repository: `blinkzdlfx-cell/reeel-forge`
- Production branch: `main`
- Root directory: `/`
- Build command: `npm run build`
- Deploy command: `npx wrangler deploy`

Workers Builds can create and manage its deployment token during repository connection. Do not add a token to the source code.

## 5. Deploy and test on your phone

1. Save the Worker Build settings and trigger a deployment from the Cloudflare dashboard.
2. Open the assigned `workers.dev` URL on your phone.
3. Confirm the ReelForge sign-in screen appears.
4. Sign in with the `OWNER_PASSWORD` secret.
5. Switch between **Watch**, **Edit** and **Create**.
6. Sign out and confirm the sign-in screen returns.
7. Open `https://YOUR-WORKER-URL/api/health` and confirm it returns `{"ok":true,"service":"reelforge"}`.

Do not share your actual worker URL if it contains any credentials or access tokens (a normal workers.dev URL does not).

## Phase 1 secrets checklist

- [ ] `OWNER_PASSWORD` saved as a Cloudflare Secret
- [ ] `SESSION_SECRET` saved as a Cloudflare Secret
- [ ] `DATABASE_URL` saved as a Cloudflare Secret

## Troubleshooting

- **Login says setup is incomplete:** check that all three secrets exist on the production Worker.
- **Login says database migration/connection is unavailable:** verify `DATABASE_URL` and run the SQL migration.
- **Build cannot find the Worker:** confirm the root directory is `/` and the Worker name is `reelforge`.
- **The app is blank or returns 404:** confirm the build command is `npm run build` and Wrangler's assets directory is `./web/dist`.

Never put secret values in GitHub Actions. The CI workflow in this repository does not need secrets.
