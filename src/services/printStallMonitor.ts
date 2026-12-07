import { Client as ServiceClient } from 'azure-iothub';
import type { Container } from '@azure/cosmos';
import { initCosmosContainer } from '../db/initCosmosContainer.js';
import { CONFIG } from '../config/config.js';
import type { StallDetails, StallReasonCode } from '../type.js';
import { resolveAlertRecipients, sendPrintStallEmail } from './alertMailService.js';

const MINUTE = 60 * 1000;
export const STALL_THRESHOLD_MS = 15 * MINUTE;
const TELEMETRY_SILENCE_MS = 5 * MINUTE;
const DEFAULT_DEVICE_ID = 'raspberry-pi-mkt-01';

const serviceClient: ServiceClient = ServiceClient.fromConnectionString(
  CONFIG.IOT_HUB_SERVICE_CS
);
const jobsContainer: Container = initCosmosContainer(
  CONFIG.COSMOS_ENDPOINT,
  CONFIG.COSMOS_KEY
);

interface PrintingJob {
  id: string;
  fileId?: string;
  originalFileName?: string;
  userId?: string;
  userEmail?: string;
  status: string;
  progress?: number;
  deviceId?: string;
  startedAt?: string;
  readinessConfirmedAt?: string;
  createdAt?: string;
  lastUpdatedAt?: string;
  lastTelemetryAt?: string;
  lastProgressChangedAt?: string;
  isStalled?: boolean;
  stalledAt?: string;
  stallReason?: StallReasonCode;
  stallDetails?: StallDetails;
  stallAlertSentAt?: string;
}

interface LivePrinterStatus {
  printerState?: string;
  isPrinting?: boolean;
  progress?: number;
  temperature?: {
    nozzle?: number;
    bed?: number;
  };
}

export const STALL_MESSAGES: Record<StallReasonCode, { pl: string; en: string }> = {
  nozzle_cooled_bed_hot: {
    pl: 'Prawdopodobnie koniec filamentu lub pauza na ekranie LCD drukarki (dysza wystygła, a stół nadal grzeje). Sprawdź filament i panel drukarki.',
    en: 'Likely filament runout or pause on the printer LCD screen (nozzle cooled down while bed stays heated). Check filament and printer panel.',
  },
  printer_idle_job_still_printing: {
    pl: 'Drukarka zakończyła pracę (stan gotowości), ale zadanie nie zostało zamknięte. Sprawdź wydruk na stole.',
    en: 'The printer finished working (ready state), but the job was not closed. Check the print on the bed.',
  },
  printer_paused: {
    pl: 'Wydruk jest wstrzymany w OctoPrincie. Sprawdź drukarkę lub panel OctoPrint, aby go wznowić.',
    en: 'The print is paused in OctoPrint. Check the printer or OctoPrint panel to resume it.',
  },
  printer_error_or_offline: {
    pl: 'OctoPrint zgłasza błąd lub brak połączenia z drukarką. Sprawdź zasilanie i przewód USB drukarki.',
    en: 'OctoPrint reports an error or lost connection to the printer. Check printer power and USB cable.',
  },
  agent_unreachable: {
    pl: 'Utracono połączenie z agentem na Raspberry Pi — brak aktualizacji postępu i odpowiedzi z urządzenia.',
    en: 'Lost connection to the Raspberry Pi agent — no progress updates or response from the device.',
  },
  progress_stalled: {
    pl: 'Postęp wydruku nie zmienił się od ponad 15 minut mimo aktywnego stanu drukowania. Sprawdź podgląd kamery lub drukarkę.',
    en: 'Print progress has not changed for over 15 minutes despite active printing state. Check the camera feed or printer.',
  },
};

export function parseUtcTimestampMs(timestamp?: string): number | null {
  if (!timestamp) return null;
  let normalized = timestamp.trim();
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?$/.test(normalized)) {
    normalized += 'Z';
  }
  const ms = Date.parse(normalized);
  return Number.isNaN(ms) ? null : ms;
}

async function fetchLiveDeviceStatus(deviceId: string): Promise<LivePrinterStatus | null> {
  try {
    const methodParams = {
      methodName: 'getStatus',
      payload: {},
      responseTimeoutInSeconds: 20,
    };

    const result = (await serviceClient.invokeDeviceMethod(deviceId, methodParams)) as any;
    const methodResult = result?.result;

    if (methodResult && methodResult.status === 200) {
      const payload =
        typeof methodResult.payload === 'string'
          ? JSON.parse(methodResult.payload)
          : methodResult.payload;
      return payload as LivePrinterStatus;
    }
    return null;
  } catch (error) {
    console.warn(
      `[StallMonitor] getStatus failed for ${deviceId}:`,
      error instanceof Error ? error.message : error
    );
    return null;
  }
}

function classifyStallReason(
  liveStatus: LivePrinterStatus | null,
  telemetrySilent: boolean
): StallReasonCode {
  if (!liveStatus) {
    return 'agent_unreachable';
  }

  const state = (liveStatus.printerState || '').trim().toLowerCase();
  const nozzle = liveStatus.temperature?.nozzle;
  const bed = liveStatus.temperature?.bed;

  if (state === 'operational' || state === 'ready') {
    return 'printer_idle_job_still_printing';
  }

  if (state.includes('error') || state.includes('offline')) {
    return 'printer_error_or_offline';
  }

  if (state.includes('paused') || state.includes('pausing')) {
    if (typeof nozzle === 'number' && typeof bed === 'number' && nozzle < 60 && bed >= 40) {
      return 'nozzle_cooled_bed_hot';
    }
    return 'printer_paused';
  }

  if (typeof nozzle === 'number' && typeof bed === 'number' && nozzle < 60 && bed >= 40) {
    return 'nozzle_cooled_bed_hot';
  }

  if (telemetrySilent && liveStatus.isPrinting === false) {
    return 'printer_idle_job_still_printing';
  }

  return 'progress_stalled';
}

async function sendStallAlert(
  job: PrintingJob,
  reasonCode: StallReasonCode,
  details: StallDetails
): Promise<void> {
  const messages = STALL_MESSAGES[reasonCode];
  const needsRecipients =
    Boolean(CONFIG.EMAIL_USER && CONFIG.EMAIL_PASSWORD) || Boolean(CONFIG.ALERT_WEBHOOK_URL);
  const recipients = needsRecipients ? await resolveAlertRecipients(job.userEmail) : [];

  await sendPrintStallEmail({
    jobId: job.id,
    fileName: job.originalFileName || job.fileId,
    userEmail: job.userEmail,
    recipients,
    reasonCode,
    messagePl: messages.pl,
    messageEn: messages.en,
    details,
  });

  if (CONFIG.ALERT_WEBHOOK_URL) {
    const payload = {
      event: 'print_stalled',
      jobId: job.id,
      fileId: job.fileId,
      originalFileName: job.originalFileName,
      userEmail: job.userEmail,
      adminEmails: recipients,
      stallReason: reasonCode,
      stallDetails: details,
      message: `${messages.pl} / ${messages.en}`,
      messagePl: messages.pl,
      messageEn: messages.en,
      timestamp: new Date().toISOString(),
    };

    try {
      const response = await fetch(CONFIG.ALERT_WEBHOOK_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      if (!response.ok) {
        console.error(
          '[StallMonitor] Webhook notification failed:',
          response.status,
          response.statusText
        );
      }
    } catch (error) {
      console.error('[StallMonitor] Webhook notification error:', error);
    }
  }
}

export async function monitorStalledPrints(): Promise<void> {
  const container: Container = jobsContainer;

  if (!container) {
    console.error('[StallMonitor] Cosmos DB container not initialized.');
    return;
  }

  const now = new Date();
  const nowMs = now.getTime();
  const nowIso = now.toISOString();

  try {
    const { resources: printingJobs } = await container.items
      .query<PrintingJob>(`SELECT * FROM c WHERE c.status = 'printing'`)
      .fetchAll();

    for (const job of printingJobs) {
      if (!job.id) continue;

      const lastProgressMs =
        parseUtcTimestampMs(job.lastProgressChangedAt) ??
        parseUtcTimestampMs(job.startedAt) ??
        parseUtcTimestampMs(job.readinessConfirmedAt) ??
        parseUtcTimestampMs(job.createdAt);

      if (!lastProgressMs) {
        job.lastProgressChangedAt = nowIso;
        await container.item(job.id, job.id).replace(job);
        continue;
      }

      const elapsedWithoutProgressMs = nowMs - lastProgressMs;
      if (elapsedWithoutProgressMs < STALL_THRESHOLD_MS) {
        continue;
      }

      const lastTelemetryMs =
        parseUtcTimestampMs(job.lastTelemetryAt) ??
        parseUtcTimestampMs(job.lastUpdatedAt);
      const telemetrySilent =
        lastTelemetryMs !== null ? nowMs - lastTelemetryMs >= TELEMETRY_SILENCE_MS : true;

      const shouldQueryDevice =
        !job.isStalled ||
        !job.stallReason ||
        job.stallReason === 'progress_stalled' ||
        job.stallReason === 'agent_unreachable';

      const deviceId = job.deviceId || DEFAULT_DEVICE_ID;
      const liveStatus = shouldQueryDevice ? await fetchLiveDeviceStatus(deviceId) : null;

      if (
        liveStatus &&
        typeof liveStatus.progress === 'number' &&
        typeof job.progress === 'number' &&
        liveStatus.progress - job.progress >= 0.05
      ) {
        job.progress = liveStatus.progress;
        job.lastProgressChangedAt = nowIso;
        job.isStalled = false;
        job.stalledAt = undefined;
        job.stallReason = undefined;
        job.stallDetails = undefined;
        job.stallAlertSentAt = undefined;
        await container.item(job.id, job.id).replace(job);
        continue;
      }

      const nextReasonCode: StallReasonCode = shouldQueryDevice
        ? classifyStallReason(liveStatus, telemetrySilent)
        : job.stallReason!;

      const stalledMinutes = Math.max(15, Math.round(elapsedWithoutProgressMs / MINUTE));
      const nextDetails: StallDetails = {
        progress: liveStatus?.progress ?? job.progress,
        printerState: liveStatus?.printerState ?? job.stallDetails?.printerState,
        nozzleTemp: liveStatus?.temperature?.nozzle ?? job.stallDetails?.nozzleTemp,
        bedTemp: liveStatus?.temperature?.bed ?? job.stallDetails?.bedTemp,
        stalledMinutes,
      };

      const shouldSendAlert = !job.stallAlertSentAt;
      const prevMinutes = job.stallDetails?.stalledMinutes ?? 0;
      const shouldUpdateRecord =
        !job.isStalled ||
        job.stallReason !== nextReasonCode ||
        shouldSendAlert ||
        Math.abs(stalledMinutes - prevMinutes) >= 5;

      if (!shouldUpdateRecord) {
        continue;
      }

      job.isStalled = true;
      job.stalledAt = job.stalledAt || nowIso;
      job.stallReason = nextReasonCode;
      job.stallDetails = nextDetails;

      if (shouldSendAlert) {
        job.stallAlertSentAt = nowIso;
      }

      await container.item(job.id, job.id).replace(job);

      if (shouldSendAlert) {
        await sendStallAlert(job, nextReasonCode, nextDetails);
        console.warn(
          `[StallMonitor] Job ${job.id} marked as stalled (${nextReasonCode}) after ${stalledMinutes}m without progress.`
        );
      }
    }
  } catch (error) {
    console.error('[StallMonitor] Error checking stalled prints:', error);
  }
}
