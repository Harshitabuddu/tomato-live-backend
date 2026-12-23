import fs from 'node:fs';
import path from 'node:path';

function loadDotEnv(filePath = path.resolve(process.cwd(), '.env')) {
  if (!fs.existsSync(filePath)) return;
  const content = fs.readFileSync(filePath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = line.slice(0, eqIndex).trim();
    let value = line.slice(eqIndex + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

function toBool(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  return ['true', '1', 'yes', 'on'].includes(String(value).trim().toLowerCase());
}

function toInt(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = Number.parseInt(String(value), 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function toFloat(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = Number.parseFloat(String(value));
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function loadConfig(overrides = {}) {
  loadDotEnv();
  const env = { ...process.env };
  const base = {
    port: toInt(env.PORT, 3000),
    host: env.HOST || '0.0.0.0',
    nodeEnv: env.NODE_ENV || 'development',
    dbPath: env.DB_PATH || './data/tomato-live.db',

    jwtSecret: env.JWT_SECRET || 'tomato-live-dev-secret-change-me',
    jwtTtlSeconds: toInt(env.JWT_TTL_SECONDS, 86400),

    enableEvalHooks: toBool(env.ENABLE_EVAL_HOOKS, true),

    paymentWebhookSecret: env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test',
    webhookToleranceSeconds: toInt(env.WEBHOOK_TOLERANCE_SECONDS, 300),

    riderOfflineSeconds: toInt(env.RIDER_OFFLINE_SECONDS, 60),
    locationFlushIntervalMs: toInt(env.LOCATION_FLUSH_INTERVAL_MS, 1000),
    locationSweepIntervalMs: toInt(env.LOCATION_SWEEP_INTERVAL_MS, 5000),
    geohashPrecision: toInt(env.GEOHASH_PRECISION, 6),

    dispatchRadiusKm: toFloat(env.DISPATCH_RADIUS_KM, 5),
    dispatchMaxRadiusKm: toFloat(env.DISPATCH_MAX_RADIUS_KM, 20),
    offerTimeoutSeconds: toInt(env.OFFER_TIMEOUT_SECONDS, 30),
    dispatchPollIntervalMs: toInt(env.DISPATCH_POLL_INTERVAL_MS, 200),
    dispatchRetryDelayMs: toInt(env.DISPATCH_RETRY_DELAY_MS, 2000),
    dispatchConcurrency: toInt(env.DISPATCH_CONCURRENCY, 16),

    enableBatching: toBool(env.ENABLE_BATCHING, true),
    batchMaxPickupDetourKm: toFloat(env.BATCH_MAX_PICKUP_DETOUR_KM, 2.0),
    batchMaxDropoffDetourKm: toFloat(env.BATCH_MAX_DROPOFF_DETOUR_KM, 3.0),

    rateLimitEnabled: toBool(env.RATE_LIMIT_ENABLED, true),
    rateLimitWindowMs: toInt(env.RATE_LIMIT_WINDOW_MS, 60000),
    rateLimitMaxRequests: toInt(env.RATE_LIMIT_MAX_REQUESTS, 6000),

    geminiApiKey: env.GEMINI_API_KEY || '',
    geminiModel: env.GEMINI_MODEL || 'gemini-2.5-flash',
    baseUrl: env.PUBLIC_BASE_URL || ''
  };
  return { ...base, ...overrides };
}
