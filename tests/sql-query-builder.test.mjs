import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildGetAllJobsQuery,
  QueryValidationError,
  MAX_JOBS_LIMIT,
} from '../dist/helpers/jobQueryBuilder.js';

describe('Printer-Service buildGetAllJobsQuery', () => {
  it('uses safe defaults and parameterized pagination when params are omitted', () => {
    const { querySpec, countQuerySpec, limit, offset } = buildGetAllJobsQuery({});

    assert.equal(limit, 50);
    assert.equal(offset, 0);
    assert.equal(
      querySpec.query,
      'SELECT * FROM c ORDER BY c._ts DESC OFFSET @offset LIMIT @limit'
    );
    assert.deepEqual(querySpec.parameters, [
      { name: '@offset', value: 0 },
      { name: '@limit', value: 50 },
    ]);
    assert.deepEqual(countQuerySpec, {
      query: 'SELECT VALUE COUNT(1) FROM c',
      parameters: [],
    });
  });

  it('parameterizes valid status, limit, and offset', () => {
    const { querySpec, countQuerySpec, limit, offset } = buildGetAllJobsQuery({
      status: 'printing',
      limit: '25',
      offset: '10',
    });

    assert.equal(limit, 25);
    assert.equal(offset, 10);
    assert.equal(
      querySpec.query,
      'SELECT * FROM c WHERE c.status = @status ORDER BY c._ts DESC OFFSET @offset LIMIT @limit'
    );
    assert.deepEqual(querySpec.parameters, [
      { name: '@status', value: 'printing' },
      { name: '@offset', value: 10 },
      { name: '@limit', value: 25 },
    ]);
    assert.deepEqual(countQuerySpec, {
      query: 'SELECT VALUE COUNT(1) FROM c WHERE c.status = @status',
      parameters: [{ name: '@status', value: 'printing' }],
    });
  });

  it('keeps SQL injection payloads in status strictly inside @status parameter', () => {
    const payload = 'printing" OR 1=1 --';
    const { querySpec } = buildGetAllJobsQuery({ status: payload });

    assert.equal(
      querySpec.query,
      'SELECT * FROM c WHERE c.status = @status ORDER BY c._ts DESC OFFSET @offset LIMIT @limit'
    );
    assert.equal(querySpec.query.includes(payload), false);
    assert.deepEqual(querySpec.parameters?.[0], { name: '@status', value: payload });
  });

  it('rejects non-string status values', () => {
    assert.throws(
      () => buildGetAllJobsQuery({ status: ['printing', 'failed'] }),
      QueryValidationError
    );
  });

  it('rejects SQL injection and invalid values in limit and offset', () => {
    for (const badLimit of ['10 OR 1=1', '0', '-5', 'abc', '1.5', ['10', '20']]) {
      assert.throws(
        () => buildGetAllJobsQuery({ limit: badLimit }),
        QueryValidationError
      );
    }

    for (const badOffset of ['0; DROP', '-1', '1.5', ['0']]) {
      assert.throws(
        () => buildGetAllJobsQuery({ offset: badOffset }),
        QueryValidationError
      );
    }
  });

  it('clamps large valid limit to MAX_JOBS_LIMIT', () => {
    const { querySpec, limit } = buildGetAllJobsQuery({ limit: '99999' });

    assert.equal(limit, MAX_JOBS_LIMIT);
    assert.deepEqual(querySpec.parameters, [
      { name: '@offset', value: 0 },
      { name: '@limit', value: MAX_JOBS_LIMIT },
    ]);
  });
});
