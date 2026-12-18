# Runbook

## First deployment

1. **Data release.** Run the `data-build` workflow (Actions → Data build → Run). It installs
   `osmium-tool`, builds `graph.bin`/`transit.bin`, runs `verify`, gzips them, publishes a GitHub
   Release tagged `DATA_RELEASE_TAG` with `manifest.json` (sha256 per file) and calls the Render deploy
   hook.
2. **Neon.** Create a project/database and copy the **pooled** connection string into `DATABASE_URL`.
   Migrations run on boot behind an advisory lock.
3. **Render.** Create the web service from `render.yaml` (native Node, free plan, Singapore). Set every
   variable from Appendix A: `DATABASE_URL`, `ALLOWED_ORIGINS` (the web URL, e.g. the Vercel domain), `ADMIN_USERNAME`,
   `ADMIN_PASSWORD_HASH`, `JWT_SECRET`, `CRON_SECRET`, `GITHUB_REPO`, `DATA_RELEASE_TAG`, and the source
   keys. `OPENAQ_API_KEY`, `DATAGOVIN_API_KEY` and `GEMINI_API_KEY` are the ones that change behaviour
   most. Optional: `TOMTOM_API_KEY`, `GROQ_API_KEY`, `BMTC_LIVE_BASE`.
4. **Vercel (web).** Root Directory: repo root. Build command
   `npm run build:shared && npm run build:web` (`npm ci` runs first), output `apps/web/dist`.
   SPA rewrite, cache headers and CSP live in the root `vercel.json`. Environment: `VITE_API_BASE_URL`,
   `VITE_MAP_STYLE_LIGHT`, `VITE_MAP_STYLE_DARK`, and optionally the two prefill variables. The
   Cloudflare Pages files (`apps/web/public/_headers`, `_redirects`) are kept as an alternative.
5. **Schedules.** UptimeRobot: `GET /healthz` every 5 minutes (keeps the free instance warm).
   cron-job.org: `POST /internal/refresh` every 15 minutes with header `X-Cron-Secret: …`; a nightly run
   at 02:30 IST does the same, which also prunes raw events and generates insights.
6. **Verify.** `npm run probe:keys` locally, then
   `npm run smoke -- https://<api> https://<web> "MG Road" "Indiranagar"`.

## Rotate the admin password

```bash
npm run hash:password -- "a new unique password"
```

Set `ADMIN_PASSWORD_HASH` in Render, clear `ADMIN_PASSWORD` (dev only), redeploy, then update
`VITE_ADMIN_PREFILL_PASSWORD` in Vercel (or Cloudflare Pages) **or** clear both prefill variables to remove the
pre-fill entirely. Rotating `JWT_SECRET` invalidates every existing session.

## Simulated data

- Seed on first boot: set `SEED_SIMULATED=true` (capped by `seed.bootJourneyCap`).
- Full dataset: `npm run seed` against the deployed database (`DATABASE_URL` in the environment used).
- Remove all simulated rows: `npm run seed:clear`. The dashboard's "Simulated data" tag disappears once
  the selected range contains no simulated rows.

## Rollback

- Code: Render → Deploys → previous deploy → "Redeploy".
- Data: set `DATA_RELEASE_TAG` to the previous release and redeploy; the build re-verifies sha256.

## Common failures

| Symptom | Cause | Fix |
| --- | --- | --- |
| `/readyz` stays 503 | `graph.bin` missing or failed to load | check the build log for `fetch:data`; confirm `GITHUB_REPO`/`DATA_RELEASE_TAG` and release assets |
| Route returns `SERVER_WARMING` | graph still loading after a cold start | expected on free tier; the UI retries with backoff |
| Route returns `DATA_UNAVAILABLE` | no station data and no CAMS, or all readings stale | check `probe:keys`; confirm OpenAQ/CPCB keys and the data.gov.in resource id |
| Map is blank or shows "For development purposes only" | the Maps JavaScript key is missing, restricted to another referrer, or lacks the Maps JavaScript API | add `http://127.0.0.1:5173/*` and the Vercel domain under Credentials → HTTP referrers; enable **Maps JavaScript API** and **Places API (New)**. The app falls back to MapLibre automatically, so a blank canvas means the fallback also failed |
| Place search returns nothing | Places key rejected or quota exhausted | `npm run probe:keys` shows the exact Google error; search falls back to Photon, so results may still appear |
| "Using regional model data" banner | all station sources failed | expected degradation; CAMS is being used, no value is fabricated |
| Admin login fails | no `ADMIN_PASSWORD_HASH`, wrong `ADMIN_USERNAME`, or rate limited (10/15 min) | re-hash, redeploy, wait out the limiter |
| Insights show "deterministic" | no LLM key, budget exhausted, or the answer cited unknown evidence | expected fallback; the dashboard keeps working |
| Geocoding returns nothing | Photon blocked or the point is outside the bbox | the map pin still works |
| Memory warnings | graph larger than budget | tighten the bbox or simplify geometry, then rebuild data |

## Observability

`/api/admin/system` (admin JWT): uptime, RSS, versions, upstream status, cache entries, p50/p95 route
latency, LLM calls today, journeys recorded today. Logs are pino JSON with a request id; route searches
log stage timings and a warning when the latency budget is exceeded.

## Privacy checks

- No cookie, no analytics script, no user identifier anywhere in the SPA.
- `trip_events` contains H3 cells only. Verify with:
  `select origin_cell, dest_cell, modes_used, status, simulated from trip_events limit 5;`
- Dashboard cells below k = 5 are suppressed by the API, not hidden in the client.
