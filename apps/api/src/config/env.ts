import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { z } from 'zod';

function loadDotEnv(): void {
  let dir = process.cwd();
  for (let i = 0; i < 6; i += 1) {
    const candidate = resolve(dir, '.env');
    if (existsSync(candidate)) {
      // The file is authoritative for local runs: a stale value exported in the
      // shell must not silently shadow the key the owner just put in .env.
      // Production deployments have no .env, so their environment variables apply.
      for (const line of readFileSync(candidate, 'utf8').split(/\r?\n/)) {
        const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
        if (!match) continue;
        const [, key, raw] = match;
        const value = raw.trim().replace(/^["']|["']$/g, '');
        // An empty line means "not configured" and leaves a real env var alone.
        if (value === '') continue;
        process.env[key] = value;
      }
      return;
    }
    const parent = dirname(dir);
    if (parent === dir) return;
    dir = parent;
  }
}

loadDotEnv();

// Empty strings (common in CI and hosting dashboards) must behave like unset.
const positiveInt = (fallback: number) =>
  z.preprocess(
    // Some CI and hosting environments export PORT=0; treat it as unset so the
    // documented default port is used instead of an ephemeral one.
    (value) =>
      value === '' || value === '0' || value === null || value === undefined ? undefined : value,
    z.coerce.number().int().positive().default(fallback),
  );

const optionalPositiveInt = z.preprocess(
  (value) => (value === '' || value === null || value === undefined ? undefined : value),
  z.coerce.number().int().positive().optional(),
);

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: positiveInt(8080),
  // Render and other hosts need 0.0.0.0 to reach the service; local runs stay on loopback.
  HOST: z.string().default(process.env.NODE_ENV === 'production' ? '0.0.0.0' : '127.0.0.1'),
  ALLOWED_ORIGINS: z
    .string()
    .default('http://localhost:5173,http://127.0.0.1:5173,http://localhost:4173,http://127.0.0.1:4173'),

  DATABASE_URL: z.string().url().optional(),
  // Direct (non-pooled) Neon connection used for bulk inserts and long-running jobs.
  DIRECT_DATABASE_URL: z.string().url().optional(),
  ADMIN_USERNAME: z.string().default('admin'),
  ADMIN_PASSWORD_HASH: z.string().optional(),
  ADMIN_PASSWORD: z.string().optional(),
  JWT_SECRET: z.string().optional(),
  CRON_SECRET: z.string().optional(),

  OPENAQ_API_KEY: z.string().optional(),
  DATAGOVIN_API_KEY: z.string().optional(),
  DATAGOVIN_RESOURCE_ID: z.string().default('3b01bcb8-0b14-4abf-b6f2-c1bfd384ba69'),
  // CPCB station mirror used when the two official keys above are unusable.
  XKDR_API_KEY: z.string().optional(),
  XKDR_URL: z.string().url().default('https://airquality.xkdr.org'),
  OPEN_METEO_URL: z.string().url().default('https://api.open-meteo.com/v1'),
  OPEN_METEO_AQ_URL: z.string().url().default('https://air-quality-api.open-meteo.com/v1'),
  PHOTON_URL: z.string().url().default('https://photon.komoot.io'),

  TOMTOM_API_KEY: z.string().optional(),
  BMTC_LIVE_BASE: z.string().optional(),

  // Google Places (server-side place search). The Maps JavaScript key is a browser
  // key and is only used by apps/web through VITE_GOOGLE_MAPS_API_KEY.
  GOOGLE_MAPS_API_KEY: z.string().optional(),
  GOOGLE_PLACES_URL: z.string().url().default('https://places.googleapis.com/v1'),
  PLACES_PROVIDER: z.enum(['google', 'photon']).default('google'),

  GEMINI_API_KEY: z.string().optional(),
  GEMINI_MODEL: z.string().default('gemini-2.0-flash'),
  GROQ_API_KEY: z.string().optional(),
  GROQ_MODEL: z.string().default('llama-3.3-70b-versatile'),

  DATA_RELEASE_TAG: z.string().default('data-latest'),
  GITHUB_REPO: z.string().optional(),

  SEED_SIMULATED: z
    .string()
    .optional()
    .transform((v) => v === 'true' || v === '1'),
  SEED_JOURNEYS: optionalPositiveInt,
  MAX_CONCURRENT_SEARCHES: positiveInt(2),
  LOG_LEVEL: z.string().default('info'),
});

const parsed = EnvSchema.safeParse(process.env);
if (!parsed.success) {
  const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
  throw new Error(`Invalid environment: ${issues}`);
}

export const env = parsed.data;

export const allowedOrigins = env.ALLOWED_ORIGINS.split(',')
  .map((o) => o.trim())
  .filter(Boolean);

const localOrigin = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;
const publicOrigins = allowedOrigins.filter((origin) => !localOrigin.test(origin));

if (env.NODE_ENV === 'production') {
  if (env.ADMIN_PASSWORD && !env.ADMIN_PASSWORD_HASH) {
    console.warn('ADMIN_PASSWORD is set in production. Use ADMIN_PASSWORD_HASH instead.');
  }
  // Say every missing item in one error, so a first deploy is fixed in one pass.
  // Without these the API would run on the in-memory store, reject every browser
  // origin, or expose an unprotected cron endpoint - all silently.
  const missing: string[] = [];
  if (!env.DATABASE_URL) missing.push('DATABASE_URL (Neon pooled connection string)');
  if (!env.JWT_SECRET) missing.push('JWT_SECRET (32+ random characters)');
  if (!env.ADMIN_PASSWORD_HASH && !env.ADMIN_PASSWORD) {
    missing.push('ADMIN_PASSWORD_HASH (create it with: npm run hash:password)');
  }
  if (!env.CRON_SECRET) missing.push('CRON_SECRET (sent as the X-Cron-Secret header)');
  if (publicOrigins.length === 0) missing.push('ALLOWED_ORIGINS (the https origin that serves the web app)');
  if (missing.length > 0) {
    throw new Error(
      `Invalid production environment. Set these variables in the host dashboard:\n  - ${missing.join('\n  - ')}`,
    );
  }
}
if (env.GOOGLE_MAPS_API_KEY && process.env.VITE_GOOGLE_MAPS_API_KEY === env.GOOGLE_MAPS_API_KEY) {
  console.warn(
    'GOOGLE_MAPS_API_KEY equals VITE_GOOGLE_MAPS_API_KEY. The browser key is public, so give the server its own key with an IP restriction.',
  );
}

export const placesConfigured = {
  google: env.PLACES_PROVIDER === 'google' && Boolean(env.GOOGLE_MAPS_API_KEY),
  photon: Boolean(env.PHOTON_URL),
};

export const upstreamUrls = {
  openAq: 'https://api.openaq.org/v3',
  dataGov: 'https://api.data.gov.in/resource',
  openMeteo: env.OPEN_METEO_URL,
  openMeteoAq: env.OPEN_METEO_AQ_URL,
  photon: env.PHOTON_URL,
  xkdr: env.XKDR_URL,
  tomtom: 'https://api.tomtom.com',
  googlePlaces: env.GOOGLE_PLACES_URL,
};
