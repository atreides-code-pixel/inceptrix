# Zephyr

A clean-air, multimodal journey planner and city exposure dashboard for Bengaluru.

Pick two points, turn on the modes you accept (bus, metro, car — walking is always the connector), and
Zephyr returns three routes: **Cleanest** (lowest estimated PM2.5 dose), **Fastest**, and **Balanced**.
Every route shows time, distance, the estimated exposure change versus the fastest route, and the inhaled
dose per leg. The public planner needs no account, no cookie and no tracking.

The city dashboard (admin only) turns real searches plus a simulated demand dataset into exposure
hotspots, transit gaps and monitoring gaps, with evidence-grounded AI cards that never invent facts.

> Road-level values are **estimated exposure**, never measured street AQI. Reporting the error is part of
> the product: the Methodology page shows the leave-one-station-out error live.

## Stack

| Layer | Choice |
| --- | --- |
| Web | React 18, TypeScript, Vite, Tailwind (CSS-variable tokens), Radix primitives, TanStack Query, Zustand, MapLibre GL + OpenFreeMap, Recharts (admin, lazy) |
| API | Node 20+, TypeScript strict, Fastify 5, zod, pino, jose, undici, lru-cache, h3-js, pg |
| Data | Neon Postgres (admin analytics only), H3 cells only — no coordinates, no IPs |
| Offline | OSM (osmium-tool) + GTFS → `graph.bin` / `transit.bin`, built in GitHub Actions |
| Hosting | Render (API, native Node, no Docker) + Vercel (web; Cloudflare Pages config also kept) |
| LLM | Gemini free tier, Groq fallback, deterministic text last |

## Quick start

```bash
cp .env.example .env          # fill nothing to start: the API runs degraded without keys
npm install
npm run build:shared          # required before api/pipeline/test
npm run build:api
npm run dev:api               # http://127.0.0.1:8080  (expects apps/api/data/*.bin)
npm run dev:web               # http://127.0.0.1:5173
```

### Maps and place search

Google Maps Platform is the primary map and place provider; OpenFreeMap (MapLibre) and Photon are the
fallbacks. Two variables drive it:

- `VITE_GOOGLE_MAPS_API_KEY` — browser key for Maps JavaScript API. It is public by design, so restrict it
  in Google Cloud Console → **APIs & Services → Credentials → your browser key**:
  - **Application restrictions:** HTTP referrers, then add `http://127.0.0.1:5173/*` for local work and
    `https://<your-vercel-domain>/*` for production.
  - **API restrictions:** allow only **Maps JavaScript API** and **Places API (New)**.
  - Set a daily quota cap; the map is the largest billable surface in the app.
- `GOOGLE_MAPS_API_KEY` — server-side key for Places text search. Keep it server-only (no `VITE_` prefix).
- `VITE_MAP_PROVIDER` — `google` (default when a browser key exists) or `openfreemap`. If the Google
  script fails to load, the app falls back to the MapLibre styles in `apps/web/public/map/` automatically.

Route geometry, the air field and station readings always come from our own API; Google only supplies the
basemap, the camera and place search. See `docs/RUNBOOK.md` if the map renders blank.

The web app needs only the API URL (`VITE_API_BASE_URL`). Without graph data the API answers
`/healthz` instantly, `/readyz` stays `false`, and the UI shows the calm "Waking the server" state; no
route is fabricated.

### Produce the data files

```bash
# no osmium needed: clip a plain Geofabrik extract to the service box first
npx tsx data-pipeline/build-pbf-to-geojson.ts

OSM_GEOJSON="$PWD/data-pipeline/work/bengaluru.geojsonseq" OSM_SKIP_DOWNLOAD=1 npm run data:graph
GTFS_LOCAL_DIR="$PWD/data-pipeline/work" RAIL_GEOJSON="$PWD/data-pipeline/work/bengaluru.geojsonseq" npm run data:transit
npm run data:verify    # counts, memory estimate, geometry, headways, reference Dijkstra
```

Or download a published release: `npm run fetch:data`. With the API running, `npm run check:routes`
plans twenty real trips and checks the route geometry rules (300 m vertex gap, 15 m leg joins, bus-only
shapes). Full walkthrough: [`docs/HANDOVER.md`](docs/HANDOVER.md).

### Dashboard data

```bash
SEED_SIMULATED=true npm run dev:api   # seeds on first boot (capped, see config seed.bootJourneyCap)
npm run seed                          # full simulated dataset (real engine, simulated = true)
npm run seed:clear                    # removes every simulated row
```

## Scripts

| Command | Purpose |
| --- | --- |
| `npm run typecheck` | strict TS for shared, API and web |
| `npm test` | unit + routing tests on a hand-built graph (fixtures live only in `/tests`) |
| `npm run lint` | ESLint (flat config) |
| `npm run check:contrast` | WCAG AA check for every token pair, light and dark |
| `npm run check:purity` | fails on test imports in app code, hardcoded values, stray coordinates |
| `npm run data:localities` | rebuilds `apps/api/data/localities.json`, the OSM place gazetteer that names dashboard cells |
| `npm run probe:keys` | calls every configured service once, prints OK or the exact error |
| `npm run smoke -- <api> <web> "From" "To"` | deployed smoke test; geocodes the two places, runs a live route |
| `npm run hash:password -- "…"` | produces `ADMIN_PASSWORD_HASH` (scrypt) |

## Configuration

Local configuration is one file: the repo-root **`.env`**. `apps/web/vite.config.ts` sets `envDir: '../../'`, so Vite reads that root file and **not** `apps/web/.env` — every browser-facing `VITE_*` value (including `VITE_ADMIN_PREFILL_USERNAME` and `VITE_ADMIN_PREFILL_PASSWORD`) has to live at the root or it silently resolves to `undefined` in the bundle.

Everything numeric lives in **`apps/api/src/config/model.config.json`**: grid size, IDW power, decay
distance, road-class factors, near-road and greenery factors, time-of-day traffic profiles, inhalation
rates and infiltration factors, routing caps, k-anonymity, LLM budget and the NAQI breakpoints. Each
parameter carries a value, unit, source URL and a status of `measured`, `literature` or `assumption`.

Nothing in the engine or the UI hardcodes a coefficient, a station reading or a route. The Methodology
page renders this file live from `/api/meta`.

Mode metadata (labels, colours, line style) is in `apps/api/src/config/modes.json`.

## API

`GET /healthz`, `GET /readyz`, `GET /api/meta`, `GET /api/geocode`, `GET /api/reverse`,
`POST /api/route`, `GET /api/air/stations`, `GET /api/air/field`,
`POST /api/admin/login`, `/api/admin/{summary,hotspots,transit-gaps,monitoring-gaps,patterns,insights,insights/refresh,export,system}`,
`POST /internal/refresh` (X-Cron-Secret).

Stable error codes: `OUT_OF_SERVICE_AREA`, `NO_WALK_ACCESS`, `NO_ROUTE_WITH_MODES`,
`CAR_NOT_ACCESSIBLE`, `DATA_UNAVAILABLE`, `RATE_LIMITED`, `SERVER_WARMING`.

## Privacy

- No account, no cookie, no analytics, no user ID, no stored IP for public users.
- A search stores two H3 resolution-8 cells, the modes, the time band and the estimated outcome.
- Dashboard cells are hidden below k = 5 journeys.
- The admin account is a read-only viewer of aggregated, anonymised data.

## Admin pre-fill (read this)

`VITE_ADMIN_PREFILL_USERNAME` and `VITE_ADMIN_PREFILL_PASSWORD` are baked into the **public JavaScript
bundle**, so anyone can read them and sign in. That is only acceptable because the admin account can
only read aggregated, anonymised data. Use a unique password that is not reused anywhere, and leave
both variables empty to disable the pre-fill and restore a normal login. See `docs/RUNBOOK.md` for
rotation steps.

## Documentation

- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) — components, request flow, binary formats, budgets
- [`docs/METHODOLOGY.md`](docs/METHODOLOGY.md) — formulas, validation, sensitivity, limits
- [`docs/SOURCES.md`](docs/SOURCES.md) — every upstream, limits, licenses, check dates
- [`docs/RUNBOOK.md`](docs/RUNBOOK.md) — deploy, schedules, rotation, rollback, troubleshooting
- [`docs/HANDOVER.md`](docs/HANDOVER.md) — current status, blocked keys, data build, assumptions, next steps
- [`data-pipeline/README.md`](data-pipeline/README.md) — how the artifacts are built

## Known limitations

- Live station readings need an OpenAQ or data.gov.in key; without one the app labels exposure as a
  regional model estimate and shows no station gauges.
- The Google basemap needs a browser key restricted to your domains; an unrestricted or referrer-locked
  key shows a "for development purposes only" watermark or an empty map.
- Turn restrictions are not applied in this build.
- Bus patterns without a GTFS shape use straight hops between stops.
- Metro depth (underground/elevated) is not derived from OSM rail tags yet.
- Landuse proximity is not part of the per-edge model; evidence uses road class, congestion, weather,
  station geometry and transit access.
- Seeded days use the current field, not historical station archives.
- Retention prunes raw events after 90 days; rollups are computed at query time.

## License

MIT for the code. Data licences are listed on `/about` and in `docs/SOURCES.md`.
