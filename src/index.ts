//AddiPi Printer Service
import cron from 'node-cron';
import express from 'express';
import type { Request, Response } from 'express';
import cors from 'cors';
import { CONFIG } from './config/config.js';
import { disposeCosmosClients } from './db/initCosmosContainer.js';
import { startScheduledJobs } from './services/startScheludedJobs.js';
import type { healthMessageType } from './type.js';
import { TelemetryListener } from './services/telemetryListener.js';
import { printerRouter } from './routes/printerRoutes.js';
import { monitorPrinterReadiness } from './services/printerReadinessMonitor.js';
import { monitorStalledPrints } from './services/printStallMonitor.js';
import { stopAllStatusPolling } from './services/printerStatusCache.js';

const PORT: number = CONFIG.PORT;

function withoutOverlap(taskName: string, fn: () => Promise<void>): () => Promise<void> {
  let running = false;
  return async () => {
    if (running) {
      console.warn(`[Cron] Skipping ${taskName} — previous execution is still running`);
      return;
    }
    running = true;
    try {
      await fn();
    } catch (err) {
      console.error(`[Cron] Unhandled error in ${taskName}:`, err);
    } finally {
      running = false;
    }
  };
}

const telemetryListener = new TelemetryListener(CONFIG.IOT_HUB_EVENT_HUB_CS);
telemetryListener.start().catch((err) => {
  console.error('Failed to start Telemetry Listener: ', err);
});

const scheduledJobsTask = cron.schedule(
  '* * * * *',
  withoutOverlap('startScheduledJobs', startScheduledJobs)
);
console.log('Scheduler runs every minute');

const readinessTask = cron.schedule(
  '*/5 * * * *',
  withoutOverlap('monitorPrinterReadiness', monitorPrinterReadiness)
);
console.log('Readiness monitor runs every 5 minutes');

const stallTask = cron.schedule(
  '*/2 * * * *',
  withoutOverlap('monitorStalledPrints', monitorStalledPrints)
);
console.log('Stall monitor runs every 2 minutes');

const app = express();

app.use(express.json());
app.use(cors());

app.get('/', (request: Request, response: Response<string>): void => {
  response.json('Addipi Printer Service działa! 🚀');
});

app.get('/printer/health', (request: Request, response: Response<healthMessageType>): void => {
  response.json({
    ok: true,
    time: new Date().toLocaleString('pl-PL', { timeZone: 'Europe/Warsaw' }),
  });
});

app.use('/printer', printerRouter);

// app.get('/printer/devices', (request, response) => {
// TODO: lista zarejestrowanych drukarek/urządzeń (statusy, lastSeen, capabilities) — może pobierać z IoT Hub
// })

app.use((request: Request, response: Response<{ error: string }>): void => {
  response.status(404).json({ error: 'Endpoint not found' });
});

const server = app.listen(PORT, (): void => {
  console.log(`Serwer działa na porcie ${PORT}`);
});

let shuttingDown = false;
async function gracefulShutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;

  console.log(`${signal} received, shutting down...`);
  scheduledJobsTask.stop();
  readinessTask.stop();
  stallTask.stop();
  stopAllStatusPolling();

  await telemetryListener.stop().catch((err) => {
    console.error('Error stopping telemetry listener:', err);
  });
  disposeCosmosClients();

  server.close(() => {
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 5_000).unref();
}

process.on('SIGTERM', () => {
  void gracefulShutdown('SIGTERM');
});

process.on('SIGINT', () => {
  void gracefulShutdown('SIGINT');
});

