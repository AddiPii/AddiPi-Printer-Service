import type { Container, SqlQuerySpec } from '@azure/cosmos';
import { initCosmosContainer } from '../db/initCosmosContainer.js';
import { CONFIG } from '../config/config.js';
import getLocalISO from '../helpers/getLocalISO.js';
import { invalidateMetricsCache } from './metricsCache.js';

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const READINESS_STATUS_FILTER = "(c.status = 'waiting_for_printer_ready' OR c.status = 'delayed')";

const container: Container = initCosmosContainer(CONFIG.COSMOS_ENDPOINT, CONFIG.COSMOS_KEY);

type ReadyJob = {
  id: string;
  userEmail?: string;
  status: string;
  waitingStartedAt?: string;
  reminder60SentAt?: string;
  reminder3hSentAt?: string;
  reminder12hSentAt?: string;
  delayedAt?: string;
  autoCancelledAt?: string;
};

type ReadinessStageField =
  | 'autoCancelledAt'
  | 'reminder12hSentAt'
  | 'reminder3hSentAt'
  | 'reminder60SentAt';

const ALLOWED_READINESS_FIELDS = new Set<ReadinessStageField>([
  'autoCancelledAt',
  'reminder12hSentAt',
  'reminder3hSentAt',
  'reminder60SentAt',
]);

function buildReadinessQuery(cutoffIso: string, fieldName: ReadinessStageField): SqlQuerySpec {
  if (!ALLOWED_READINESS_FIELDS.has(fieldName)) {
    throw new Error(`Unsupported readiness field: ${fieldName}`);
  }

  return {
    query: `
      SELECT * FROM c
      WHERE ${READINESS_STATUS_FILTER}
        AND IS_DEFINED(c.waitingStartedAt)
        AND c.waitingStartedAt <= @cutoffIso
        AND (NOT IS_DEFINED(c.${fieldName}) OR IS_NULL(c.${fieldName}))
      ORDER BY c.waitingStartedAt ASC
    `,
    parameters: [{ name: '@cutoffIso', value: cutoffIso }],
  };
}

function getAdminRecipients(): string[] {
  if (!CONFIG.ADMIN_ALERT_EMAILS) return [];
  return CONFIG.ADMIN_ALERT_EMAILS
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

async function notifyReadinessEvent(job: ReadyJob, stage: string, message: string): Promise<void> {
  const payload = {
    event: 'printer_readiness_gate',
    stage,
    jobId: job.id,
    userEmail: job.userEmail,
    adminEmails: getAdminRecipients(),
    message,
    timestamp: new Date().toISOString(),
  };

  if (!CONFIG.ALERT_WEBHOOK_URL) {
    console.warn('[ReadinessMonitor] ALERT_WEBHOOK_URL not set. Fallback log:', payload);
    return;
  }

  try {
    const response = await fetch(CONFIG.ALERT_WEBHOOK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });

    if (!response.ok) {
      console.error('[ReadinessMonitor] Webhook notification failed:', response.status, response.statusText);
    }
  } catch (error) {
    console.error('[ReadinessMonitor] Webhook notification error:', error);
  }
}

export async function monitorPrinterReadiness(): Promise<void> {
  if (!container) {
    console.error('[ReadinessMonitor] Cosmos DB container not initialized.');
    return;
  }

  const now = new Date();
  const nowMs = now.getTime();
  const nowIso = now.toISOString();

  const readinessStages = [
    {
      query: buildReadinessQuery(getLocalISO(new Date(nowMs - 48 * HOUR)), 'autoCancelledAt'),
      handle: async (job: ReadyJob) => {
        const updatedJob = {
          ...job,
          status: 'cancelled',
          autoCancelledAt: nowIso,
          cancelledAt: nowIso,
          delayedReason: 'Auto-cancelled after 48h without readiness confirmation.',
        };
        await container.item(job.id, job.id).replace(updatedJob);
        invalidateMetricsCache();
        await notifyReadinessEvent(job, '48h-cancelled', 'Job auto-cancelled after 48 hours without confirmation.');
      },
    },
    {
      query: buildReadinessQuery(getLocalISO(new Date(nowMs - 12 * HOUR)), 'reminder12hSentAt'),
      handle: async (job: ReadyJob) => {
        const updatedJob = {
          ...job,
          status: 'delayed',
          delayedAt: job.delayedAt || nowIso,
          reminder60SentAt: job.reminder60SentAt || nowIso,
          reminder3hSentAt: job.reminder3hSentAt || nowIso,
          reminder12hSentAt: nowIso,
          delayedReason: 'No readiness confirmation after 12h.',
        };
        await container.item(job.id, job.id).replace(updatedJob);
        invalidateMetricsCache();
        await notifyReadinessEvent(job, '12h-delayed', 'Job delayed after 12 hours without confirmation.');
      },
    },
    {
      query: buildReadinessQuery(getLocalISO(new Date(nowMs - 3 * HOUR)), 'reminder3hSentAt'),
      handle: async (job: ReadyJob) => {
        const updatedJob = {
          ...job,
          reminder3hSentAt: nowIso,
        };
        await container.item(job.id, job.id).replace(updatedJob);
        await notifyReadinessEvent(job, '3h-reminder', '3-hour reminder for readiness confirmation.');
      },
    },
    {
      query: buildReadinessQuery(getLocalISO(new Date(nowMs - 60 * MINUTE)), 'reminder60SentAt'),
      handle: async (job: ReadyJob) => {
        const updatedJob = {
          ...job,
          reminder60SentAt: nowIso,
        };
        await container.item(job.id, job.id).replace(updatedJob);
        await notifyReadinessEvent(job, '60m-reminder', '60-minute reminder for readiness confirmation.');
      },
    },
  ];

  try {
    for (const stage of readinessStages) {
      const { resources: jobs } = (await container.items.query(stage.query).fetchAll()) as {
        resources: ReadyJob[];
      };

      if (!jobs.length) {
        continue;
      }

      for (const job of jobs) {
        await stage.handle(job);
      }
    }
  } catch (error) {
    console.error('[ReadinessMonitor] Error checking printer readiness:', error);
  }
}
