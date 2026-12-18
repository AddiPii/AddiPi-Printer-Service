import type { Container } from '@azure/cosmos';

export interface DashboardMetricsResponse {
    metrics: Record<string, number>;
    timestamp: string;
}

const DEFAULT_METRICS_CACHE_TTL_MS = Number(process.env.METRICS_CACHE_TTL_MS || 5_000);

const METRIC_QUERIES: Record<string, string> = {
    queued: `SELECT VALUE COUNT(1) FROM c WHERE c.status IN ('scheduled', 'pending', 'waiting_for_printer_ready', 'delayed')`,
    printing: `SELECT VALUE COUNT(1) FROM c WHERE c.status = 'printing'`,
    waitingForReady: `SELECT VALUE COUNT(1) FROM c WHERE c.status = 'waiting_for_printer_ready'`,
    delayed: `SELECT VALUE COUNT(1) FROM c WHERE c.status = 'delayed'`,
    completed: `SELECT VALUE COUNT(1) FROM c WHERE c.status = 'completed'`,
    failed: `SELECT VALUE COUNT(1) FROM c WHERE c.status = 'failed'`,
    cancelled: `SELECT VALUE COUNT(1) FROM c WHERE c.status = 'cancelled'`,
    failed24h: `
        SELECT VALUE COUNT(1) FROM c
        WHERE c.status = 'failed'
        AND c.failedAt >= DateTimeAdd('hh', -24, GetCurrentDateTime())
    `,
    total: `SELECT VALUE COUNT(1) FROM c`,
};

let cachedResponse: DashboardMetricsResponse | null = null;
let cachedAt = 0;
let inFlight: Promise<DashboardMetricsResponse> | null = null;

export function invalidateMetricsCache(): void {
    cachedResponse = null;
    cachedAt = 0;
}

export async function getMetricsCached(
    container: Pick<Container, 'items'>,
    ttlMs: number = DEFAULT_METRICS_CACHE_TTL_MS
): Promise<DashboardMetricsResponse> {
    const now = Date.now();
    if (cachedResponse && now - cachedAt < ttlMs) {
        return cachedResponse;
    }

    if (inFlight !== null) {
        return inFlight;
    }

    const promise = (async (): Promise<DashboardMetricsResponse> => {
        try {
            const entries = await Promise.all(
                Object.entries(METRIC_QUERIES).map(async ([key, query]) => {
                    const { resources } = await container.items.query(query).fetchAll();
                    return [key, Number(resources[0] || 0)] as const;
                })
            );

            const response: DashboardMetricsResponse = {
                metrics: Object.fromEntries(entries),
                timestamp: new Date().toISOString(),
            };

            cachedResponse = response;
            cachedAt = Date.now();
            return response;
        } finally {
            inFlight = null;
        }
    })();

    inFlight = promise;
    return promise;
}
