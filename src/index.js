import { loadConfig } from './config.js';
import { createDatabase } from './db/database.js';
import { RealtimeHub } from './realtime/realtimeHub.js';
import { LocationStore } from './location/locationStore.js';
import { DispatchQueue } from './queue/dispatchQueue.js';
import { DispatchWorker } from './dispatch/dispatchWorker.js';
import { PaymentService } from './payments/paymentService.js';
import { AiSupportService } from './support/aiSupport.js';
import { RateLimiter } from './rateLimit/rateLimiter.js';
import { createApp } from './server.js';

export function buildTomatoLiveApp(configOverrides = {}) {
  const config = loadConfig(configOverrides);
  const database = createDatabase(config.dbPath);
  const realtimeHub = new RealtimeHub();
  const locationStore = new LocationStore(database, config, realtimeHub);
  const dispatchQueue = new DispatchQueue(database);
  const dispatchWorker = new DispatchWorker({
    database,
    config,
    queue: dispatchQueue,
    locationStore,
    realtimeHub
  });
  const paymentService = new PaymentService({ database, config, realtimeHub });
  const aiSupport = new AiSupportService({ database, config, locationStore });
  const rateLimiter = new RateLimiter({
    enabled: config.rateLimitEnabled,
    windowMs: config.rateLimitWindowMs,
    maxRequests: config.rateLimitMaxRequests
  });

  const server = createApp({
    config,
    database,
    locationStore,
    realtimeHub,
    dispatchQueue,
    dispatchWorker,
    paymentService,
    aiSupport,
    rateLimiter
  });

  function start() {
    realtimeHub.start();
    locationStore.start();
    dispatchWorker.start();
    return new Promise((resolve) => {
      server.listen(config.port, config.host, () => {
        const addr = server.address();
        resolve(addr);
      });
    });
  }

  function stop() {
    dispatchWorker.stop();
    locationStore.stop();
    realtimeHub.stop();
    rateLimiter.stop();
    return new Promise((resolve) => {
      server.close(() => {
        database.close();
        resolve();
      });
    });
  }

  return {
    config,
    database,
    locationStore,
    realtimeHub,
    dispatchQueue,
    dispatchWorker,
    paymentService,
    aiSupport,
    rateLimiter,
    server,
    start,
    stop
  };
}

// Start when executed directly
const isMain = process.argv[1] && process.argv[1].endsWith('index.js');
if (isMain) {
  const app = buildTomatoLiveApp();
  app.start().then((addr) => {
    const port = typeof addr === 'object' && addr ? addr.port : app.config.port;
    console.log(
      `Tomato Live backend listening on http://${app.config.host}:${port} (docs: /docs, evalHooks: ${app.config.enableEvalHooks}, batching: ${app.config.enableBatching})`
    );
  });

  const shutdown = async (signal) => {
    console.log(`\nReceived ${signal}, shutting down gracefully...`);
    await app.stop();
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}
