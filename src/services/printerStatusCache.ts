import { Client as ServiceClient } from 'azure-iothub';
import { CONFIG } from '../config/config.js';
import { normalizeUtcIso } from '../helpers/normalizeUtcIso.js';

export const DEFAULT_DEVICE_ID = 'raspberry-pi-mkt-01';

// Interwał odpytywania IoT Hub w tle, gdy przynajmniej jedna przeglądarka ogląda aplikację
const POLL_INTERVAL_MS = Number(process.env.STATUS_POLL_INTERVAL_MS || 15_000);
// Po jakim czasie bez zapytań z przeglądarek zatrzymać odpytywanie IoT Hub
const IDLE_TIMEOUT_MS = Number(process.env.STATUS_IDLE_TIMEOUT_MS || 30_000);
// Cooldown błędu (chroni przed bombardowaniem IoT Hub, gdy RPi jest offline lub limit przekroczony)
const ERROR_COOLDOWN_MS = Number(process.env.STATUS_ERROR_COOLDOWN_MS || 15_000);

export const serviceClient: ServiceClient = ServiceClient.fromConnectionString(
    CONFIG.IOT_HUB_SERVICE_CS
);

export interface CachedPrinterStatusPayload {
    deviceId: string;
    isPrinting?: boolean;
    isConnected?: boolean;
    isConnecting?: boolean;
    connectionState?: string;
    currentJobId?: string | null;
    currentFileId?: string | null;
    printerState?: string;
    progress?: number;
    lightOn?: boolean;
    temperature?: {
        nozzle: number;
        bed: number;
    };
    timestamp?: string;
    [key: string]: unknown;
}

export interface CachedStatusError {
    httpStatus: 503 | 504;
    body: {
        error: string;
        message?: string;
        deviceId: string;
        methodResult?: unknown;
    };
    failedAt: number;
}

export type StatusFetchOutcome =
    | { ok: true; httpStatus: 200; body: CachedPrinterStatusPayload; fromCache: boolean }
    | { ok: false; httpStatus: 503 | 504; body: CachedStatusError['body']; fromCache: boolean };

export type StatusFetchSource = 'viewer' | 'monitor';

interface DeviceCacheEntry {
    data: CachedPrinterStatusPayload | null;
    fetchedAt: number;
    lastError: CachedStatusError | null;
    lastViewerAt: number;
    inFlight: Promise<StatusFetchOutcome> | null;
    pollTimer: ReturnType<typeof setInterval> | null;
}

const cache = new Map<string, DeviceCacheEntry>();

function getOrCreateEntry(deviceId: string): DeviceCacheEntry {
    let entry = cache.get(deviceId);
    if (!entry) {
        entry = {
            data: null,
            fetchedAt: 0,
            lastError: null,
            lastViewerAt: 0,
            inFlight: null,
            pollTimer: null,
        };
        cache.set(deviceId, entry);
    }
    return entry;
}

async function fetchStatusFromIoTHub(
    deviceId: string,
    entry: DeviceCacheEntry,
    source: StatusFetchSource = 'viewer'
): Promise<StatusFetchOutcome> {
    if (entry.inFlight !== null) {
        return entry.inFlight;
    }

    const promise = (async (): Promise<StatusFetchOutcome> => {
        try {
            const methodParams = {
                methodName: 'getStatus',
                payload: { source },
                responseTimeoutInSeconds: 20,
            };

            console.log('[StatusCache] Wywoluje metode getStatus w IoT Hub dla:', deviceId);
            const result = (await serviceClient.invokeDeviceMethod(deviceId, methodParams)) as any;
            const methodResult = result?.result;

            if (methodResult && methodResult.status === 200) {
                const parsed =
                    typeof methodResult.payload === 'string'
                        ? JSON.parse(methodResult.payload)
                        : methodResult.payload;

                const payload: CachedPrinterStatusPayload = {
                    deviceId,
                    ...parsed,
                    ...(parsed?.timestamp ? { timestamp: normalizeUtcIso(parsed.timestamp) } : {}),
                };

                entry.data = payload;
                entry.fetchedAt = Date.now();
                entry.lastError = null;

                return {
                    ok: true,
                    httpStatus: 200,
                    body: payload,
                    fromCache: false,
                };
            }

            const errObj: CachedStatusError = {
                httpStatus: 503,
                body: {
                    error: 'Device not responding',
                    deviceId,
                    methodResult,
                },
                failedAt: Date.now(),
            };
            entry.lastError = errObj;
            entry.data = null;

            return {
                ok: false,
                httpStatus: 503,
                body: errObj.body,
                fromCache: false,
            };
        } catch (error) {
            const errorMessage = error instanceof Error ? error.message : String(error);
            console.warn(`[StatusCache] Blad getStatus dla ${deviceId}: ${errorMessage}`);

            const isTimeout = errorMessage.includes('504') || errorMessage.includes('Timed out');
            const errObj: CachedStatusError = isTimeout
                ? {
                      httpStatus: 504,
                      body: {
                          error: 'Device timeout',
                          message: 'Device is not responding in time.',
                          deviceId,
                      },
                      failedAt: Date.now(),
                  }
                : {
                      httpStatus: 503,
                      body: {
                          error: 'Failed to get printer status',
                          message: errorMessage,
                          deviceId,
                      },
                      failedAt: Date.now(),
                  };

            entry.lastError = errObj;
            entry.data = null;

            return {
                ok: false,
                httpStatus: errObj.httpStatus,
                body: errObj.body,
                fromCache: false,
            };
        } finally {
            entry.inFlight = null;
        }
    })();

    entry.inFlight = promise;
    return promise;
}

function ensurePollingStarted(deviceId: string, entry: DeviceCacheEntry): void {
    if (entry.pollTimer) {
        return;
    }

    console.log(
        `[StatusCache] Aktywny widz wykryty — uruchamiam odswiezanie w tle co ${Math.round(
            POLL_INTERVAL_MS / 1000
        )}s dla ${deviceId}`
    );

    entry.pollTimer = setInterval(() => {
        const idleMs = Date.now() - entry.lastViewerAt;
        if (idleMs > IDLE_TIMEOUT_MS) {
            if (entry.pollTimer) {
                clearInterval(entry.pollTimer);
                entry.pollTimer = null;
            }
            console.log(
                `[StatusCache] Brak zapytan z przegladarek od ${Math.round(
                    idleMs / 1000
                )}s — usypiam odpytywanie IoT Hub dla ${deviceId}`
            );
            return;
        }

        void fetchStatusFromIoTHub(deviceId, entry, 'viewer');
    }, POLL_INTERVAL_MS);

    entry.pollTimer.unref?.();
}

/**
 * Obsługuje żądanie GET /printer/status z przeglądarki:
 * - rejestruje aktywnego widza i budzi pętlę odświeżania w tle (jeśli spała),
 * - zwraca dane z RAM-u, jeśli są świeże lub jeśli trwa cooldown błędu,
 * - w przeciwnym razie wykonuje jedno zdeduplikowane zapytanie do IoT Hub.
 */
export async function getPrinterStatusForViewer(
    deviceId: string = DEFAULT_DEVICE_ID
): Promise<StatusFetchOutcome> {
    const now = Date.now();
    const entry = getOrCreateEntry(deviceId);
    entry.lastViewerAt = now;

    ensurePollingStarted(deviceId, entry);

    if (entry.data && now - entry.fetchedAt < POLL_INTERVAL_MS) {
        return {
            ok: true,
            httpStatus: 200,
            body: entry.data,
            fromCache: true,
        };
    }

    if (
        entry.lastError &&
        entry.lastError.failedAt >= entry.fetchedAt &&
        now - entry.lastError.failedAt < ERROR_COOLDOWN_MS
    ) {
        return {
            ok: false,
            httpStatus: entry.lastError.httpStatus,
            body: entry.lastError.body,
            fromCache: true,
        };
    }

    return fetchStatusFromIoTHub(deviceId, entry, 'viewer');
}

/**
 * Rejestruje aktywność użytkownika z dowolnego żądania przeglądarki (/printer/*).
 * Podtrzymuje odświeżanie statusu w tle, dopóki lampka świeci bez aktywnego druku.
 */
export function recordViewerActivity(deviceId: string = DEFAULT_DEVICE_ID): void {
    const entry = getOrCreateEntry(deviceId);
    entry.lastViewerAt = Date.now();

    if (entry.data?.lightOn === true && !entry.data?.isPrinting) {
        ensurePollingStarted(deviceId, entry);
    }
}

/**
 * Pobiera status dla wewnętrznego monitora (np. printStallMonitor) bez budzenia pętli widzów.
 * Jeśli w cache'u są świeże dane, zwraca je bez dodatkowego wywołania IoT Hub.
 */
export async function getPrinterStatusForMonitor(
    deviceId: string = DEFAULT_DEVICE_ID,
    maxAgeMs: number = POLL_INTERVAL_MS + 5_000
): Promise<CachedPrinterStatusPayload | null> {
    const now = Date.now();
    const entry = getOrCreateEntry(deviceId);

    if (entry.data && now - entry.fetchedAt <= maxAgeMs) {
        return entry.data;
    }

    if (
        entry.lastError &&
        entry.lastError.failedAt >= entry.fetchedAt &&
        now - entry.lastError.failedAt < ERROR_COOLDOWN_MS
    ) {
        return null;
    }

    const outcome = await fetchStatusFromIoTHub(deviceId, entry, 'monitor');
    return outcome.ok ? outcome.body : null;
}

/**
 * Natychmiastowo aktualizuje pola w cache'u po akcjach użytkownika (np. setLight, connectPrinter)
 * lub przychodzącej telemetrii D2C, bez dodatkowych wywołań IoT Hub.
 */
export function patchCachedPrinterStatus(
    deviceId: string = DEFAULT_DEVICE_ID,
    patch: Partial<CachedPrinterStatusPayload>,
    clearError: boolean = true
): void {
    const entry = getOrCreateEntry(deviceId);
    if (clearError) {
        entry.lastError = null;
    }
    if (entry.data) {
        entry.data = {
            ...entry.data,
            ...patch,
            deviceId,
            timestamp: new Date().toISOString(),
        };
    }
}

export function clearPrinterStatusError(deviceId: string = DEFAULT_DEVICE_ID): void {
    const entry = cache.get(deviceId);
    if (entry) {
        entry.lastError = null;
    }
}

export function stopAllStatusPolling(): void {
    for (const [deviceId, entry] of cache.entries()) {
        if (entry.pollTimer) {
            clearInterval(entry.pollTimer);
            entry.pollTimer = null;
            console.log(`[StatusCache] Zatrzymano timer odpytywania dla ${deviceId}`);
        }
    }
}
