import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import getLocalISOMod from '../dist/helpers/getLocalISO.js';
import {
  formatWarsawDateTime,
  normalizeUtcIso,
  parseUtcTimestampMs,
} from '../dist/helpers/normalizeUtcIso.js';

const getLocalISO = getLocalISOMod.default ?? getLocalISOMod;

const __dirname = dirname(fileURLToPath(import.meta.url));
const helperPath = resolve(__dirname, '../dist/helpers/normalizeUtcIso.js');

describe('Printer-Service date & time helpers', () => {
  it('getLocalISO always returns canonical ISO-8601 UTC ending with Z and dot milliseconds', () => {
    const sample = new Date('2026-12-13T21:13:13.456Z');
    const iso = getLocalISO(sample);
    assert.equal(iso, '2026-12-13T21:13:13.456Z');
    assert.match(getLocalISO(), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  });

  it('normalizeUtcIso converts naive Python telemetry timestamps to canonical UTC ISO with Z', () => {
    assert.equal(
      normalizeUtcIso('2026-12-13T21:13:13.123456'),
      '2026-12-13T21:13:13.123Z'
    );
    assert.equal(
      normalizeUtcIso('2026-07-15T18:00:00'),
      '2026-07-15T18:00:00.000Z'
    );
    assert.equal(
      normalizeUtcIso('2026-07-15T20:00:00+02:00'),
      '2026-07-15T18:00:00.000Z'
    );
  });

  it('normalizeUtcIso falls back cleanly when timestamp is missing or invalid', () => {
    const fallback = '2026-12-13T22:00:00.000Z';
    assert.equal(normalizeUtcIso(undefined, fallback), fallback);
    assert.equal(normalizeUtcIso('', fallback), fallback);
    assert.equal(normalizeUtcIso('invalid-date', fallback), fallback);
  });

  it('parseUtcTimestampMs computes accurate elapsed time for stall detection across naive & Z timestamps', () => {
    const startedMs = parseUtcTimestampMs('2026-12-13T21:00:00.000000');
    const nowMs = parseUtcTimestampMs('2026-12-13T21:20:00.000Z');
    assert.notEqual(startedMs, null);
    assert.notEqual(nowMs, null);
    assert.equal(nowMs - startedMs, 20 * 60 * 1000);
    assert.equal(parseUtcTimestampMs(undefined), null);
    assert.equal(parseUtcTimestampMs('bad'), null);
  });

  it('parseUtcTimestampMs handles legacy sv-SE comma-ms Warsaw timestamps without 1h/2h drift', () => {
    // 16:32:40 Warsaw winter (CET = UTC+1) === 15:32:40 UTC
    assert.equal(
      normalizeUtcIso('2025-12-01T16:32:40,153Z'),
      '2025-12-01T15:32:40.153Z'
    );
    // 16:32:40 Warsaw summer (CEST = UTC+2) === 14:32:40 UTC
    assert.equal(
      normalizeUtcIso('2026-05-10T16:32:40,153Z'),
      '2026-05-10T14:32:40.153Z'
    );
  });

  it('formatWarsawDateTime formats alert email timestamps in Europe/Warsaw for both CET and CEST', () => {
    assert.match(formatWarsawDateTime('2026-12-13T21:13:13.123456', 'pl-PL'), /13\.12\.2026.*22:13/);
    assert.match(formatWarsawDateTime('2026-07-15T18:00:00Z', 'pl-PL'), /15\.07\.2026.*20:00/);
  });

  it('schedule comparison semantics: UTC ISO strings sort chronologically across DST & timezones', () => {
    // User in Warsaw schedules for 22:30 CET (21:30Z); at 22:15 CET (21:15Z) it must NOT trigger yet
    const scheduledUtc = '2026-12-13T21:30:00.000Z';
    const beforeUtc = getLocalISO(new Date('2026-12-13T21:15:00.000Z'));
    const afterUtc = getLocalISO(new Date('2026-12-13T21:31:00.000Z'));
    assert.equal(scheduledUtc <= beforeUtc, false);
    assert.equal(scheduledUtc <= afterUtc, true);
  });

  it('is completely invariant to container/host TZ environment variable', () => {
    const script = `
      const { normalizeUtcIso, formatWarsawDateTime } = require(${JSON.stringify(helperPath)});
      console.log(JSON.stringify([
        normalizeUtcIso('2026-12-13T21:13:13.123456'),
        normalizeUtcIso('2025-12-01T16:32:40,153Z'),
        formatWarsawDateTime('2026-12-13T21:13:13.123456', 'pl-PL'),
      ]));
    `;

    const outputs = ['UTC', 'America/Los_Angeles', 'Europe/Warsaw'].map((tz) =>
      execFileSync(process.execPath, ['-e', script], {
        env: { ...process.env, TZ: tz },
        encoding: 'utf8',
      }).trim()
    );

    assert.equal(outputs[0], outputs[1]);
    assert.equal(outputs[1], outputs[2]);
  });
});
