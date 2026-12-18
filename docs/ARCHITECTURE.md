# Architecture

## Shape

```
Browser (React SPA, Vercel or Cloudflare Pages)
   │  HTTPS + JSON
   ▼
Render Web Service (Fastify, native Node)
   ├─ Routing engine      in-memory typed-array graph from data/graph.bin
   ├─ Transit engine      patterns + frequency bands from data/transit.bin
   ├─ Exposure model      live concentration grid + per-segment model
   ├─ Upstream cache      OpenAQ, CPCB, Open-Meteo, CAMS, Photon, TomTom (SWR + breaker)
   ├─ Admin API           aggregates, hotspots, gaps, insights
   └─ Neon Postgres       anonymised journey aggregates, validation, insights
                  │
                  ▼
        OpenAQ · data.gov.in · Open-Meteo (weather + CAMS) · Photon · TomTom · Gemini/Groq
```

Offline (GitHub Actions, manual + monthly): OSM extract + GTFS feeds → `graph.bin` and
`transit.bin` → GitHub Release with a sha256 manifest. The Render build streams the release assets
into `apps/api/data` (`scripts/fetch-data.ts`); nothing is downloaded at boot.

## Repository layout

```
apps/web/                 React SPA
apps/api/                 Fastify API
  src/config/             env.ts (zod), model.config.json, modes.json
  src/engine/             graph, transit, grid, exposure, aqi, search, corridor, validation
  src/ingest/             openaq, cpcb, openmeteo, forecast, traffic, photon, bmtclive, normalize
  src/routes/             public, admin, internal
  src/admin/              aggregate, hotspots, gaps, evidence, insights, auth
  src/db/                 store (Postgres + in-memory fallback), migrations
  src/seed/               simulated dataset generator
  src/util/               cache, singleflight, breaker, heap, h3, logger, http, problem, queue
packages/shared/          zod schemas + types + class/flag tables shared by API and web
data-pipeline/            graph + transit builders, verify, binary format notes
tests/                    unit, routing and fixture code (never imported by app code)
docs/                     architecture, methodology, sources, runbook
scripts/                  probe-keys, smoke, fetch-data, hash-password, contrast, purity
```

## Request flow: POST /api/route

1. zod validation (`packages/shared`), bbox check → `OUT_OF_SERVICE_AREA`.
2. `/readyz` gate → `SERVER_WARMING` (503, retryable).
3. `AirService.ensureFresh()`: TTL + single-flight; a failed refresh keeps the previous grid only while
   inside `field.staleHours`, otherwise `DATA_UNAVAILABLE` (never a fabricated value).
4. Field selection: current grid, scaled by the CAMS hourly forecast when departure is more than an
   hour ahead.
5. Snap origin and destination to the walk network (`service.snapRadiusM`) → `NO_WALK_ACCESS`; snap
   separately to the car network for Car → `CAR_NOT_ACCESSIBLE`.
6. Build the search corridor (ellipse around the straight line + `routing.corridorWidthM`).
7. Queue the search (`MAX_CONCURRENT_SEARCHES`, bounded queue → `RATE_LIMITED`).
8. `planRoutes` runs, per objective weight, one walk Dijkstra, one car Dijkstra and one RAPTOR-style
   transit scan; returns 1–3 routes (merged when identical).
9. Response includes confidence, data-as-of and source mode. The anonymised event is written
   asynchronously and never blocks or fails the response.

## Engine details

- **Graph** — CSR adjacency in `Uint32Array`, node coordinates and geometry as `Int32Array`
  microdegrees (geometry delta-encoded), per-edge class/flags/speed/dmax/green as `Uint8`/`Float32`.
  A reverse CSR serves the egress walk search. Snapping uses a uniform node grid.
- **Search** — binary heap over primitives; scratch arrays reused per search; cost is
  `time + λ · dose`. λ = 0 is fastest; a large λ is cleanest; the time guard bisects λ (six iterations);
  balanced sweeps the configured weights and normalises dose/time to pick the knee.
- **Transit** — patterns are scanned in stop order per round; boarding adds `headway / 2` wait and the
  stop's waiting dose; transfers add walking time plus `routing.minTransferS`, capped at
  `routing.maxTransfers`. Ride time comes from hop length and the band speed factor.
- **Geometry** — assembled from stored edge polylines and hop shapes in travel order; walk legs are
  dashed in the UI; nothing is straightened or re-snapped by the client.
- **Exposure** — see `METHODOLOGY.md`. The field is one `Float32Array` on a 250 m grid; edge lookups
  are bilinear; per-request concentration memoisation keeps repeated lookups cheap.

## Data artifacts

`graph.bin` (magic `CLRG`, 128-byte header) and `transit.bin` (magic `CLRT`, 160-byte header) are
little-endian, 8-byte aligned, and read with zero parsing. The full header table and the access rules
are in [`data-pipeline/README.md`](../data-pipeline/README.md).

## Budgets and degradation

- Route latency budget: `routing.latencyBudgetMs` (2.5 s); breaches are logged with stage timings.
- Node heap capped by `NODE_OPTIONS=--max-old-space-size=256 --max-semi-space-size=8`, so the young
generation cannot grow the RSS past the 512 MB free instance; RSS is logged at boot with graph size
  and the estimated runtime memory (graph bytes × 1.9).
- Station sources: if all fail, the CAMS regional field is used and the UI shows "Using regional model
  data". If CAMS also fails and the last grid is stale, the API returns `DATA_UNAVAILABLE`.
- LLM: Gemini → Groq → deterministic template. Any answer citing an evidence key that was not supplied
  is rejected. A daily call budget lives in config.
- Database: without `DATABASE_URL` the API uses an in-memory store and logs a warning. This is for
  local development only; Render sets the Neon URL.

## Security

- zod validation on every endpoint, parameterised SQL only, Helmet defaults, CORS allow-list from
  `ALLOWED_ORIGINS`, global rate limit plus a login limiter (10 per 15 min per IP, in memory).
- Admin JWT (HS256, 8 h) signed with `JWT_SECRET`; `scrypt` password hash compared in constant time.
- `/internal/refresh` requires `X-Cron-Secret`, compared in constant time.
- The web build sets CSP, `X-Frame-Options: DENY`, a strict referrer policy and long-lived hashed asset
  caching via `apps/web/public/_headers`.
