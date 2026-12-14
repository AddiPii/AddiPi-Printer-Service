const WARSAW_TZ = 'Europe/Warsaw';

function warsawWallTimeToUtcIso(wallIsoWithoutTz: string): string {
    const utcGuess = new Date(`${wallIsoWithoutTz}Z`);
    if (Number.isNaN(utcGuess.getTime())) return wallIsoWithoutTz;

    const warsawFormatted = new Intl.DateTimeFormat('sv-SE', {
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false,
        timeZone: WARSAW_TZ,
    })
        .format(utcGuess)
        .replace(' ', 'T');

    const warsawAsUtc = new Date(`${warsawFormatted}Z`);
    const roundedOffsetMs =
        Math.round((warsawAsUtc.getTime() - utcGuess.getTime()) / 60000) * 60000;
    return new Date(utcGuess.getTime() - roundedOffsetMs).toISOString();
}

export function parseUtcTimestampMs(timestamp?: string): number | null {
    if (!timestamp || typeof timestamp !== 'string') return null;

    let normalized = timestamp.trim();
    if (!normalized) return null;

    // Legacy sv-SE getLocalISO() format: Warsaw wall time with comma ms + fake trailing 'Z'
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2},\d{3}Z$/.test(normalized)) {
        const wallTime = normalized.replace(/,(\d{3})Z$/, '.$1');
        normalized = warsawWallTimeToUtcIso(wallTime);
    } else {
        normalized = normalized.replace(/,(\d+)(Z|[+-]\d{2}:?\d{2})?$/, '.$1$2');
        if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(normalized)) {
            normalized += 'Z';
        }
    }

    const ms = Date.parse(normalized);
    return Number.isNaN(ms) ? null : ms;
}

export function normalizeUtcIso(
    timestamp?: string,
    fallbackIso: string = new Date().toISOString()
): string {
    const ms = parseUtcTimestampMs(timestamp);
    return ms === null ? fallbackIso : new Date(ms).toISOString();
}

export function formatWarsawDateTime(
    timestamp: string | undefined,
    locale: 'pl-PL' | 'en-US',
    fallbackDate: Date = new Date()
): string {
    const ms = parseUtcTimestampMs(timestamp);
    const date = ms === null ? fallbackDate : new Date(ms);
    return date.toLocaleString(locale, {
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        timeZone: WARSAW_TZ,
    });
}
