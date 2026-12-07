import type { configType } from "../type.js";

const getRequired = (name: string) => {
  const v = process.env[name];

  if (!v) {
    throw new Error(`Missing env var: ${name}`);
  } 

  return v;
};

const parseEmailList = (...rawValues: Array<string | undefined>): string[] => {
  return Array.from(
    new Set(
      rawValues
        .flatMap((val) => (val ? val.split(',') : []))
        .map((email) => email.trim().toLowerCase())
        .filter(Boolean)
    )
  );
};

export const CONFIG: configType = {
  IOT_HUB_SERVICE_CS: getRequired('IOT_HUB_SERVICE_CS'),
  IOT_HUB_EVENT_HUB_CS: getRequired('IOT_HUB_EVENT_HUB_CS'),
  COSMOS_ENDPOINT: getRequired('COSMOS_ENDPOINT'),
  COSMOS_KEY: getRequired('COSMOS_KEY'),
  AUTH_SERVICE_URL: process.env.AUTH_SERVICE_URL ?? 'http://host.docker.internal:3001',
  EMAIL_USER: process.env.EMAIL_USER,
  EMAIL_PASSWORD: process.env.EMAIL_PASSWORD,
  ADMIN_EMAILS: parseEmailList(process.env.ADMIN_EMAIL, process.env.ADMIN_ALERT_EMAILS),
  FRONTEND_URL: (process.env.FRONTEND_URL || 'http://localhost:5173').replace(/\/+$/, ''),
  ALERT_WEBHOOK_URL: process.env.ALERT_WEBHOOK_URL,
  ADMIN_ALERT_EMAILS: process.env.ADMIN_ALERT_EMAILS,
  PORT: Number(process.env.PRINTER_PORT || 3050),
};
