import nodemailer, { type Transporter } from 'nodemailer';
import { CosmosClient, type Container } from '@azure/cosmos';
import { CONFIG } from '../config/config.js';
import type { StallDetails, StallReasonCode } from '../type.js';

const cosmosClient = new CosmosClient({
  endpoint: CONFIG.COSMOS_ENDPOINT,
  key: CONFIG.COSMOS_KEY,
});
const usersContainer: Container = cosmosClient.database('addipi').container('users');

let cachedTransporter: Transporter | null = null;

function getMailTransporter(): Transporter | null {
  if (!CONFIG.EMAIL_USER || !CONFIG.EMAIL_PASSWORD) {
    return null;
  }
  if (!cachedTransporter) {
    cachedTransporter = nodemailer.createTransport({
      service: 'gmail',
      auth: {
        user: CONFIG.EMAIL_USER,
        pass: CONFIG.EMAIL_PASSWORD,
      },
    });
  }
  return cachedTransporter;
}

const escapeHtml = (value: string): string =>
  value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

function normalizeUtcTimestamp(timestamp?: string): Date {
  if (!timestamp) return new Date();
  let normalized = timestamp.trim();
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?$/.test(normalized)) {
    normalized += 'Z';
  }
  const parsed = new Date(normalized);
  return Number.isNaN(parsed.getTime()) ? new Date() : parsed;
}

function formatWarsawDateTime(timestamp: string | undefined, locale: 'pl-PL' | 'en-US'): string {
  const date = normalizeUtcTimestamp(timestamp);
  return date.toLocaleString(locale, {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'Europe/Warsaw',
  });
}

function formatDurationHuman(seconds?: number): string {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) {
    return '—';
  }
  const totalSeconds = Math.round(seconds);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const secs = totalSeconds % 60;

  if (hours > 0) {
    return `${hours}h ${minutes}m`;
  }
  if (minutes > 0) {
    return `${minutes}m ${secs}s`;
  }
  return `${secs}s`;
}

function describeFailureReason(reason?: string): { pl: string; en: string } {
  const raw = (reason || 'Unknown error').trim();
  const normalized = raw.toLowerCase();

  if (normalized === 'printer_not_ready') {
    return {
      pl: 'Drukarka nie była w stanie gotowości do rozpoczęcia druku (printer_not_ready).',
      en: 'The printer was not ready to start printing (printer_not_ready).',
    };
  }
  if (normalized === 'download_failed') {
    return {
      pl: 'Nie udało się pobrać pliku G-code z magazynu na Raspberry Pi (download_failed).',
      en: 'Failed to download the G-code file from storage onto the Raspberry Pi (download_failed).',
    };
  }
  if (normalized === 'upload_to_octoprint_failed') {
    return {
      pl: 'Nie udało się przesłać pliku G-code do OctoPrinta (upload_to_octoprint_failed).',
      en: 'Failed to upload the G-code file to OctoPrint (upload_to_octoprint_failed).',
    };
  }
  if (normalized === 'start_print_failed') {
    return {
      pl: 'OctoPrint odrzucił komendę rozpoczęcia druku (start_print_failed).',
      en: 'OctoPrint rejected the start print command (start_print_failed).',
    };
  }
  if (normalized.startsWith('printer_error')) {
    return {
      pl: `Drukarka lub OctoPrint zgłosiły błąd podczas pracy (${raw}).`,
      en: `The printer or OctoPrint reported an error during operation (${raw}).`,
    };
  }

  return {
    pl: raw,
    en: raw,
  };
}

async function getDbAdminEmails(): Promise<string[]> {
  try {
    const { resources } = await usersContainer.items
      .query<{ email?: string }>({
        query: 'SELECT c.email FROM c WHERE c.role = @role',
        parameters: [{ name: '@role', value: 'admin' }],
      })
      .fetchAll();

    return resources
      .map((admin) => admin.email?.trim().toLowerCase())
      .filter((email): email is string => Boolean(email));
  } catch (error) {
    console.warn(
      '[AlertMail] Failed to query admin emails from users container:',
      error instanceof Error ? error.message : error
    );
    return [];
  }
}

export async function resolveAlertRecipients(jobUserEmail?: string): Promise<string[]> {
  const dbAdminEmails = await getDbAdminEmails();
  const candidates = [
    jobUserEmail?.trim().toLowerCase(),
    ...CONFIG.ADMIN_EMAILS,
    ...dbAdminEmails,
  ].filter((email): email is string => Boolean(email));

  return Array.from(new Set(candidates));
}

export interface StallEmailInput {
  jobId: string;
  fileName?: string;
  userEmail?: string;
  recipients?: string[];
  reasonCode: StallReasonCode;
  messagePl: string;
  messageEn: string;
  details: StallDetails;
}

export async function sendPrintStallEmail(input: StallEmailInput): Promise<boolean> {
  const transporter = getMailTransporter();
  if (!transporter) {
    console.warn(
      '[AlertMail] EMAIL_USER or EMAIL_PASSWORD is not configured. Skipping stall email alert.'
    );
    return false;
  }

  const recipients = input.recipients ?? (await resolveAlertRecipients(input.userEmail));
  if (recipients.length === 0) {
    console.warn('[AlertMail] No recipients found for stall email alert.');
    return false;
  }

  const displayFile = escapeHtml(input.fileName || input.jobId);
  const safeJobId = escapeHtml(input.jobId);
  const safeUser = escapeHtml(input.userEmail || 'N/A');
  const safeMsgPl = escapeHtml(input.messagePl);
  const safeMsgEn = escapeHtml(input.messageEn);
  const progressText =
    typeof input.details.progress === 'number'
      ? `${input.details.progress.toFixed(1)}%`
      : 'N/A';
  const tempTextPl =
    typeof input.details.nozzleTemp === 'number' || typeof input.details.bedTemp === 'number'
      ? `Dysza: ${input.details.nozzleTemp?.toFixed(1) ?? '—'} °C, Stół: ${input.details.bedTemp?.toFixed(1) ?? '—'} °C`
      : 'Brak odczytu';
  const tempTextEn =
    typeof input.details.nozzleTemp === 'number' || typeof input.details.bedTemp === 'number'
      ? `Nozzle: ${input.details.nozzleTemp?.toFixed(1) ?? '—'} °C, Bed: ${input.details.bedTemp?.toFixed(1) ?? '—'} °C`
      : 'Unavailable';
  const printUrl = `${CONFIG.FRONTEND_URL}/print?jobId=${encodeURIComponent(input.jobId)}`;

  const mailOptions = {
    from: CONFIG.EMAIL_USER,
    to: recipients.join(', '),
    subject: `[AddiPi] Uwaga: zatrzymanie druku / Print stall detected (${input.fileName || input.jobId})`,
    html: `
      <div style="font-family: Arial, sans-serif; max-width: 640px; line-height: 1.5; color: #1f2937;">
        <h2 style="color: #d97706; margin-bottom: 8px;">⚠️ Wykryto zatrzymanie postępu druku</h2>
        <p style="margin-top: 0;"><strong>Diagnoza:</strong> ${safeMsgPl}</p>
        <ul>
          <li><strong>Plik:</strong> ${displayFile}</li>
          <li><strong>ID zadania:</strong> ${safeJobId}</li>
          <li><strong>Użytkownik:</strong> ${safeUser}</li>
          <li><strong>Postęp:</strong> ${progressText} (brak zmiany od ok. ${input.details.stalledMinutes} min)</li>
          <li><strong>Temperatury:</strong> ${escapeHtml(tempTextPl)}</li>
        </ul>
        <p>
          <a href="${printUrl}" style="display: inline-block; padding: 10px 16px; background: #2563eb; color: #ffffff; text-decoration: none; border-radius: 6px;">
            Otwórz podgląd wydruku / Open Print Control
          </a>
        </p>

        <hr style="border: none; border-top: 1px solid #e5e7eb; margin: 24px 0;" />

        <h2 style="color: #d97706; margin-bottom: 8px;">⚠️ Print progress stall detected</h2>
        <p style="margin-top: 0;"><strong>Diagnosis:</strong> ${safeMsgEn}</p>
        <ul>
          <li><strong>File:</strong> ${displayFile}</li>
          <li><strong>Job ID:</strong> ${safeJobId}</li>
          <li><strong>User:</strong> ${safeUser}</li>
          <li><strong>Progress:</strong> ${progressText} (no change for ~${input.details.stalledMinutes} min)</li>
          <li><strong>Temperatures:</strong> ${escapeHtml(tempTextEn)}</li>
        </ul>
      </div>
    `,
  };

  try {
    await transporter.sendMail(mailOptions);
    console.log(
      `[AlertMail] Sent stall alert email for job ${input.jobId} to: ${recipients.join(', ')}`
    );
    return true;
  } catch (error) {
    console.error('[AlertMail] Failed to send stall alert email:', error);
    return false;
  }
}

export interface CompletedEmailInput {
  jobId: string;
  fileName?: string;
  userEmail?: string;
  printDuration?: number;
  completedAt?: string;
}

export async function sendPrintCompletedEmail(input: CompletedEmailInput): Promise<boolean> {
  const transporter = getMailTransporter();
  if (!transporter) {
    console.warn(
      '[AlertMail] EMAIL_USER or EMAIL_PASSWORD is not configured. Skipping print completed email.'
    );
    return false;
  }

  const recipient = input.userEmail?.trim().toLowerCase();
  if (!recipient) {
    console.warn(`[AlertMail] Job ${input.jobId} has no userEmail. Skipping print completed email.`);
    return false;
  }

  const displayFile = escapeHtml(input.fileName || input.jobId);
  const safeJobId = escapeHtml(input.jobId);
  const durationText = escapeHtml(formatDurationHuman(input.printDuration));
  const completedPl = escapeHtml(formatWarsawDateTime(input.completedAt, 'pl-PL'));
  const completedEn = escapeHtml(formatWarsawDateTime(input.completedAt, 'en-US'));
  const printUrl = `${CONFIG.FRONTEND_URL}/print?jobId=${encodeURIComponent(input.jobId)}`;

  const mailOptions = {
    from: CONFIG.EMAIL_USER,
    to: recipient,
    subject: `[AddiPi] Wydruk zakończony / Print completed (${input.fileName || input.jobId})`,
    html: `
      <div style="font-family: Arial, sans-serif; max-width: 640px; line-height: 1.5; color: #1f2937;">
        <h2 style="color: #16a34a; margin-bottom: 8px;">✅ Twój wydruk został zakończony</h2>
        <p style="margin-top: 0;">Zadanie drukowania dobiegło końca. Pamiętaj o odebraniu wydruku ze stołu drukarki, aby kolejne zadania z kolejki mogły zostać uruchomione.</p>
        <ul>
          <li><strong>Plik:</strong> ${displayFile}</li>
          <li><strong>ID zadania:</strong> ${safeJobId}</li>
          <li><strong>Czas druku:</strong> ${durationText}</li>
          <li><strong>Zakończono:</strong> ${completedPl}</li>
        </ul>
        <p>
          <a href="${printUrl}" style="display: inline-block; padding: 10px 16px; background: #16a34a; color: #ffffff; text-decoration: none; border-radius: 6px;">
            Zobacz szczegóły wydruku / View Print Details
          </a>
        </p>

        <hr style="border: none; border-top: 1px solid #e5e7eb; margin: 24px 0;" />

        <h2 style="color: #16a34a; margin-bottom: 8px;">✅ Your print has completed</h2>
        <p style="margin-top: 0;">Your print job has finished. Please remember to remove the print from the printer bed so upcoming queued jobs can start.</p>
        <ul>
          <li><strong>File:</strong> ${displayFile}</li>
          <li><strong>Job ID:</strong> ${safeJobId}</li>
          <li><strong>Print duration:</strong> ${durationText}</li>
          <li><strong>Completed at:</strong> ${completedEn}</li>
        </ul>
      </div>
    `,
  };

  try {
    await transporter.sendMail(mailOptions);
    console.log(`[AlertMail] Sent print completed email for job ${input.jobId} to: ${recipient}`);
    return true;
  } catch (error) {
    console.error('[AlertMail] Failed to send print completed email:', error);
    return false;
  }
}

export interface FailedEmailInput {
  jobId: string;
  fileName?: string;
  userEmail?: string;
  reason?: string;
  progress?: number;
  failedAt?: string;
}

export async function sendPrintFailedEmail(input: FailedEmailInput): Promise<boolean> {
  const transporter = getMailTransporter();
  if (!transporter) {
    console.warn(
      '[AlertMail] EMAIL_USER or EMAIL_PASSWORD is not configured. Skipping print failed email.'
    );
    return false;
  }

  const recipients = await resolveAlertRecipients(input.userEmail);
  if (recipients.length === 0) {
    console.warn(`[AlertMail] No recipients found for print failed email (job ${input.jobId}).`);
    return false;
  }

  const displayFile = escapeHtml(input.fileName || input.jobId);
  const safeJobId = escapeHtml(input.jobId);
  const safeUser = escapeHtml(input.userEmail || 'N/A');
  const reasonText = describeFailureReason(input.reason);
  const safeReasonPl = escapeHtml(reasonText.pl);
  const safeReasonEn = escapeHtml(reasonText.en);
  const progressText =
    typeof input.progress === 'number' ? `${input.progress.toFixed(1)}%` : '0.0%';
  const failedPl = escapeHtml(formatWarsawDateTime(input.failedAt, 'pl-PL'));
  const failedEn = escapeHtml(formatWarsawDateTime(input.failedAt, 'en-US'));
  const printUrl = `${CONFIG.FRONTEND_URL}/print?jobId=${encodeURIComponent(input.jobId)}`;

  const mailOptions = {
    from: CONFIG.EMAIL_USER,
    to: recipients.join(', '),
    subject: `[AddiPi] Błąd wydruku / Print failed (${input.fileName || input.jobId})`,
    html: `
      <div style="font-family: Arial, sans-serif; max-width: 640px; line-height: 1.5; color: #1f2937;">
        <h2 style="color: #dc2626; margin-bottom: 8px;">❌ Wydruk zakończył się błędem</h2>
        <p style="margin-top: 0;"><strong>Powód:</strong> ${safeReasonPl}</p>
        <ul>
          <li><strong>Plik:</strong> ${displayFile}</li>
          <li><strong>ID zadania:</strong> ${safeJobId}</li>
          <li><strong>Użytkownik:</strong> ${safeUser}</li>
          <li><strong>Ostatni postęp:</strong> ${progressText}</li>
          <li><strong>Czas wystąpienia:</strong> ${failedPl}</li>
        </ul>
        <p>
          <a href="${printUrl}" style="display: inline-block; padding: 10px 16px; background: #dc2626; color: #ffffff; text-decoration: none; border-radius: 6px;">
            Otwórz zadanie w panelu / Open Job in Panel
          </a>
        </p>

        <hr style="border: none; border-top: 1px solid #e5e7eb; margin: 24px 0;" />

        <h2 style="color: #dc2626; margin-bottom: 8px;">❌ Print job failed</h2>
        <p style="margin-top: 0;"><strong>Reason:</strong> ${safeReasonEn}</p>
        <ul>
          <li><strong>File:</strong> ${displayFile}</li>
          <li><strong>Job ID:</strong> ${safeJobId}</li>
          <li><strong>User:</strong> ${safeUser}</li>
          <li><strong>Last progress:</strong> ${progressText}</li>
          <li><strong>Failed at:</strong> ${failedEn}</li>
        </ul>
      </div>
    `,
  };

  try {
    await transporter.sendMail(mailOptions);
    console.log(
      `[AlertMail] Sent print failed email for job ${input.jobId} to: ${recipients.join(', ')}`
    );
    return true;
  } catch (error) {
    console.error('[AlertMail] Failed to send print failed email:', error);
    return false;
  }
}
