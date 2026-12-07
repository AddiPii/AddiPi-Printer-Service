import nodemailer from 'nodemailer';
import { CosmosClient, type Container } from '@azure/cosmos';
import { CONFIG } from '../config/config.js';
import type { StallDetails, StallReasonCode } from '../type.js';

const cosmosClient = new CosmosClient({
  endpoint: CONFIG.COSMOS_ENDPOINT,
  key: CONFIG.COSMOS_KEY,
});
const usersContainer: Container = cosmosClient.database('addipi').container('users');

const escapeHtml = (value: string): string =>
  value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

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
  if (!CONFIG.EMAIL_USER || !CONFIG.EMAIL_PASSWORD) {
    console.warn(
      '[AlertMail] EMAIL_USER or EMAIL_PASSWORD is not configured. Skipping email alert.'
    );
    return false;
  }

  const recipients = input.recipients ?? (await resolveAlertRecipients(input.userEmail));
  if (recipients.length === 0) {
    console.warn('[AlertMail] No recipients found for stall email alert.');
    return false;
  }

  const transporter = nodemailer.createTransport({
    service: 'gmail',
    auth: {
      user: CONFIG.EMAIL_USER,
      pass: CONFIG.EMAIL_PASSWORD,
    },
  });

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
