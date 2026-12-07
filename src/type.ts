export interface configType {
    IOT_HUB_SERVICE_CS: string,
    IOT_HUB_EVENT_HUB_CS: string,
    COSMOS_ENDPOINT: string,
    COSMOS_KEY: string,
    AUTH_SERVICE_URL: string,
    EMAIL_USER?: string,
    EMAIL_PASSWORD?: string,
    ADMIN_EMAILS: string[],
    FRONTEND_URL: string,
    ALERT_WEBHOOK_URL?: string,
    ADMIN_ALERT_EMAILS?: string,
    PORT: number,
}

export type healthMessageType = {
    ok: boolean,
    time: string
}

export type StallReasonCode =
    | 'nozzle_cooled_bed_hot'
    | 'printer_idle_job_still_printing'
    | 'printer_paused'
    | 'printer_error_or_offline'
    | 'agent_unreachable'
    | 'progress_stalled';

export interface StallDetails {
    progress?: number;
    printerState?: string;
    nozzleTemp?: number;
    bedTemp?: number;
    stalledMinutes: number;
}

export interface TelemetryMessage {
    event: string;
    timestamp: string;
    deviceId: string;
    jobId?: string;
    fileId?: string;
    progress?: number;
    printTime?: number;
    printTimeLeft?: number;
    state?: string;
    printDuration?: number;
    success?: boolean;
    reason?: string;
}