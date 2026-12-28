import type { SqlQuerySpec } from '@azure/cosmos';

export const DEFAULT_JOBS_LIMIT = 50;
export const MAX_JOBS_LIMIT = 500;
export const DEFAULT_JOBS_OFFSET = 0;

/** Error thrown when job query parameters fail strict validation. */
export class QueryValidationError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'QueryValidationError';
    }
}

function parseNonNegativeInt(
    raw: unknown,
    defaultValue: number,
    minValue: number,
    errorMessage: string
): number {
    if (raw === undefined || raw === '') {
        return defaultValue;
    }

    if (typeof raw !== 'string' && typeof raw !== 'number') {
        throw new QueryValidationError(errorMessage);
    }

    const trimmed = String(raw).trim();
    if (!/^\d+$/.test(trimmed)) {
        throw new QueryValidationError(errorMessage);
    }

    const parsed = Number.parseInt(trimmed, 10);
    if (!Number.isSafeInteger(parsed) || parsed < minValue) {
        throw new QueryValidationError(errorMessage);
    }

    return parsed;
}

/**
 * Builds a parameterized Cosmos DB query spec for listing jobs with optional
 * status filtering and validated pagination bounds.
 */
export function buildGetAllJobsQuery(params: {
    status?: unknown;
    limit?: unknown;
    offset?: unknown;
}): {
    querySpec: SqlQuerySpec;
    countQuerySpec: SqlQuerySpec;
    limit: number;
    offset: number;
} {
    let trimmedStatus: string | undefined;

    if (params.status !== undefined && params.status !== '') {
        if (typeof params.status !== 'string') {
            throw new QueryValidationError('Invalid status parameter');
        }
        const normalized = params.status.trim();
        if (normalized.length > 0) {
            trimmedStatus = normalized;
        }
    }

    const parsedLimit = parseNonNegativeInt(
        params.limit,
        DEFAULT_JOBS_LIMIT,
        1,
        'Invalid limit parameter'
    );
    const limit = Math.min(parsedLimit, MAX_JOBS_LIMIT);

    const offset = parseNonNegativeInt(
        params.offset,
        DEFAULT_JOBS_OFFSET,
        0,
        'Invalid offset parameter'
    );

    if (trimmedStatus) {
        return {
            querySpec: {
                query: 'SELECT * FROM c WHERE c.status = @status ORDER BY c._ts DESC OFFSET @offset LIMIT @limit',
                parameters: [
                    { name: '@status', value: trimmedStatus },
                    { name: '@offset', value: offset },
                    { name: '@limit', value: limit },
                ],
            },
            countQuerySpec: {
                query: 'SELECT VALUE COUNT(1) FROM c WHERE c.status = @status',
                parameters: [{ name: '@status', value: trimmedStatus }],
            },
            limit,
            offset,
        };
    }

    return {
        querySpec: {
            query: 'SELECT * FROM c ORDER BY c._ts DESC OFFSET @offset LIMIT @limit',
            parameters: [
                { name: '@offset', value: offset },
                { name: '@limit', value: limit },
            ],
        },
        countQuerySpec: {
            query: 'SELECT VALUE COUNT(1) FROM c',
            parameters: [],
        },
        limit,
        offset,
    };
}
