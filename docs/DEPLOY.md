# Deploy Zephyr

Step-by-step for Neon (database), Render (API), Vercel (web; Cloudflare Pages
files are kept as an alternative), the two data workflows, and the two uptime
jobs. Do the steps in this order: the Render build downloads the data release,
so the release must exist first.

## 0. Put the code on GitHub

The code lives at `https://github.com/atreides-code-pixel/inceptrix`
(branch `main`).

```bash
git remote add origin https://github.com/atreides-code-pixel/inceptrix.git
git push -u origin main
```

The repo must stay private: it holds no secrets, but the data build reads
`GITHUB_REPO` and the workflow needs Actions minutes.

## 1. Neon (Postgres)

1. Create a project in the Neon console. Pick the region closest to the Render
   region (`singapore` in `render.yaml`).
2. Open **Connect** and copy both strings:
   - **Pooled** (host starts with `ep-...-pooler`): this is `DATABASE_URL`.
     Keep `sslmode=require` at the end. Do not add `channel_binding=require`.
     A URL of the form
     `postgresql://user:pass@ep-x-pooler.ap-southeast-1.aws.neon.tech/neondb?sslmode=require`
     is correct.
   - **Direct** (no `-pooler`): this is `DIRECT_DATABASE_URL`, used only by
     `npm run seed`.
3. Do not run any SQL. The API applies `apps/api/src/db/migrations/001_init.sql`
   on boot, inside `pg_advisory_lock(918273645)`, so two instances starting
   together cannot race.
4. Free plan note: Neon suspends an idle branch. The first request after that
   takes a few seconds; `/healthz` still answers while the pool reconnects.

## 2. GitHub data release (once, before the first Render deploy)

1. Push the repo (step 0).
2. Add repository secrets: `OSM_PBF_URL`, `GTFS_BMTC_URL`, `GTFS_BMRCL_URL`.
3. Run **Actions → Data build → Run workflow**. It builds `graph.bin.gz`,
   `transit.bin.gz` and `manifest.json` (sha256 of the unpacked files) and
   publishes them to the release `data-latest`.
4. Confirm the release has three files. The Render build step
   (`npm run fetch:data`) downloads them, checks the sha256, and refuses to boot
   with a mismatched graph.

## 3. Render (API)

Use **New → Blueprint** and point it at the repo; `render.yaml` supplies the
build and start command. If you create the service by hand, use:

- Runtime: Node, region: Singapore, plan: Free
- Build: `npm ci --include=dev && npm run build:shared && npm run build:api && npm run fetch:data && test -s apps/api/data/graph.bin`
- Start: `node apps/api/dist/server.js`
- Health check path: `/healthz`

Set these environment variables (all are `sync: false`, so they are entered in
the dashboard, never in git):

| Variable | Value |
| --- | --- |
| `NODE_ENV` | `production` (set by the blueprint) |
| `HOST` | `0.0.0.0` (the API defaults to this in production; Render must reach it on all interfaces) |
| `NODE_OPTIONS` | `--max-old-space-size=256 --max-semi-space-size=8` |
| `DATABASE_URL` | Neon pooled string |
| `DIRECT_DATABASE_URL` | Neon direct string (only needed for seeding) |
| `JWT_SECRET` | 32+ random characters (`openssl rand -hex 32`) |
| `ADMIN_USERNAME` | `admin` |
| `ADMIN_PASSWORD_HASH` | output of `npm run hash:password` |
| `CRON_SECRET` | 32+ random characters |
| `ALLOWED_ORIGINS` | the web URL, e.g. the Vercel domain |
| `GITHUB_REPO` | `atreides-code-pixel/inceptrix`, so the build can download the data release (the build script defaults to this value if it is unset) |
| `GOOGLE_MAPS_API_KEY` | server-side Places key (IP-restricted, separate from the browser key) |
| `OPENAQ_API_KEY`, `DATAGOVIN_API_KEY`, `XKDR_API_KEY`, `TOMTOM_API_KEY`, `GROQ_API_KEY` | optional sources; each one degrades to `disabled` when absent |

The API now refuses to start in production when `DATABASE_URL`, `JWT_SECRET`,
`ADMIN_PASSWORD_HASH`, `CRON_SECRET` or a non-localhost `ALLOWED_ORIGINS` is
missing, and the error lists every missing variable at once.

After the first deploy:

- `curl https://<api>.onrender.com/healthz` → `{"ok":true,...}`
- `curl https://<api>.onrender.com/readyz` → `{"ready":true}` once the graph loads
- Seed demo data once (optional): `SEED_SIMULATED=true SEED_JOURNEYS=300 npm run seed`
  against the production `DATABASE_URL`, or set `SEED_SIMULATED=true` in Render so
  the first boot seeds the capped 300 journeys.

Free plan: the service sleeps after 15 minutes without traffic. The UptimeRobot
job in step 5 keeps it awake.

## 4. Vercel (web)

1. **Add New → Project**, then import `atreides-code-pixel/inceptrix`.
2. Set **Root Directory** to the repository root. This is required: the build
   reads `packages/shared` from the workspace root, not from `apps/web`.
3. Framework preset: Vite (or Other). Build command:
   `npm run build:shared && npm run build:web` (Vercel runs `npm ci` first as the
   install command). Output directory: `apps/web/dist`. These values, the SPA
   rewrite to `/index.html`, the cache rules and the CSP all live in the repo-root
   `vercel.json`. Vercel reads `vercel.json` only from the project root, so the
   root file is the one that applies; `apps/web/vercel.json` holds the same
   rewrite and header rules for the web folder.
4. Environment variables (Production and Preview):

   | Variable | Value |
   | --- | --- |
   | `NODE_VERSION` | `26` |
   | `VITE_API_BASE_URL` | `https://<api>.onrender.com` |
   | `VITE_GOOGLE_MAPS_API_KEY` | browser key, restricted by HTTP referrer to the Vercel domain |
   | `VITE_ADMIN_PREFILL_USERNAME` | `admin` |
   | `VITE_ADMIN_PREFILL_PASSWORD` | any value; it is public in the bundle, so never the real password |

   Vite reads the repo-root `.env` locally and these variables in Vercel. Set them
   at build time; a change needs a new deployment.
5. If the API host is not `*.onrender.com`, add it to `connect-src` in the root
   `vercel.json` (and in `apps/web/vercel.json`) and redeploy.
6. Go back to Render and set `ALLOWED_ORIGINS` to the final Vercel URL, then
   restart the service.

### Cloudflare Pages (alternative, same repo)

The files `apps/web/public/_redirects` and `apps/web/public/_headers` are kept and
unchanged, so Cloudflare Pages still works if you use it. Vercel ignores both.
Pick **Workers & Pages → Create → Pages → Connect to Git**, use build command
`npm ci && npm run build:shared && npm run build:web`, output `apps/web/dist`, and
the same environment variables as above. Keep `_headers` in sync with the root
`vercel.json` if the CSP changes.

## 5. Uptime and scheduled refresh

**UptimeRobot (every 5 min)**

1. Add New Monitor → HTTP(s).
2. URL: `https://<api>.onrender.com/healthz`. Interval: 5 minutes.
3. Alert contact: your email. Save.

**cron-job.org (every 15 min)**

1. Create a job. URL: `https://<api>.onrender.com/internal/refresh`.
2. Schedule: every 15 minutes.
3. Method: `POST`. Add header `X-Cron-Secret: <CRON_SECRET>` and
   `Content-Type: application/json` with body `{}`.
4. Enable "Save responses" so a failing refresh is visible in the job history.

A wrong or missing header returns 401; the job must never be public.

## 6. Verify

```bash
npm run smoke -- https://<api>.onrender.com https://<project>.vercel.app "MG Road" "Indiranagar"
```

It checks `/healthz`, `/readyz`, `/api/meta`, both geocodes, one live route and
the web page. All lines must say `OK`.
