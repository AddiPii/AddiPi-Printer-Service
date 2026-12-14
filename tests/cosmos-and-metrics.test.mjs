import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  disposeCosmosClients,
  getCosmosClient,
  initCosmosContainer,
} from '../dist/db/initCosmosContainer.js';
import {
  getMetricsCached,
  invalidateMetricsCache,
} from '../dist/services/metricsCache.js';

const DUMMY_ENDPOINT = 'https://localhost:8081/';
// Valid base64 dummy master key (CosmosClient validates URL format only at construction)
const DUMMY_KEY = 'C2y6yDjf5/R+ob0N8A7Cgv30VRDJIWEHLM+4QDU5DE2nQ9nDuVTqobD4b8mGGyPMbIZnqyMsEcaGQy67XIw/Jw==';

describe('CosmosClient singleton & metricsCache', () => {
  afterEach(() => {
    disposeCosmosClients();
    invalidateMetricsCache();
  });

  it('reuses a single CosmosClient and cached Container instances across repeated calls', () => {
    const jobsA = initCosmosContainer(DUMMY_ENDPOINT, DUMMY_KEY);
    const jobsB = initCosmosContainer(DUMMY_ENDPOINT, DUMMY_KEY, 'jobs');
    const users = initCosmosContainer(DUMMY_ENDPOINT, DUMMY_KEY, 'users');

    assert.strictEqual(jobsA, jobsB, 'Expected identical Container reference for jobs');
    assert.notStrictEqual(jobsA, users, 'Expected distinct Container references for jobs vs users');

    const clientA = getCosmosClient(DUMMY_ENDPOINT, DUMMY_KEY);
    const clientB = getCosmosClient(DUMMY_ENDPOINT, DUMMY_KEY);
    assert.strictEqual(clientA, clientB, 'Expected singleton CosmosClient instance');
    assert.strictEqual(jobsA.database.client, users.database.client, 'Expected shared CosmosClient across containers');
  });

  it('disposeCosmosClients disposes active timers and resets the singleton cache cleanly', () => {
    const firstClient = getCosmosClient(DUMMY_ENDPOINT, DUMMY_KEY);
    disposeCosmosClients();
    const secondClient = getCosmosClient(DUMMY_ENDPOINT, DUMMY_KEY);
    assert.notStrictEqual(firstClient, secondClient);
  });

  it('getMetricsCached parallelizes queries, deduplicates concurrent callers, and respects invalidation', async () => {
    let queryCalls = 0;
    let multiplier = 1;

    const fakeContainer = {
      items: {
        query(sql) {
          return {
            async fetchAll() {
              queryCalls += 1;
              await new Promise((r) => setTimeout(r, 15));
              if (sql.includes("'printing'")) return { resources: [1 * multiplier] };
              if (sql.includes("'completed'")) return { resources: [12 * multiplier] };
              if (!sql.includes('WHERE')) return { resources: [21 * multiplier] };
              return { resources: [0] };
            },
          };
        },
      },
    };

    // Fire 5 concurrent requests — should only run the 9 queries ONCE (9 calls total, not 45)
    const results = await Promise.all(
      Array.from({ length: 5 }, () => getMetricsCached(fakeContainer, 5_000))
    );

    assert.equal(queryCalls, 9);
    for (const res of results) {
      assert.equal(res.metrics.printing, 1);
      assert.equal(res.metrics.completed, 12);
      assert.equal(res.metrics.total, 21);
    }

    // Subsequent call within TTL hits RAM cache (0 extra DB queries)
    multiplier = 2;
    const cached = await getMetricsCached(fakeContainer, 5_000);
    assert.equal(queryCalls, 9);
    assert.equal(cached.metrics.completed, 12);

    // After invalidation, next call fetches fresh counts
    invalidateMetricsCache();
    const refreshed = await getMetricsCached(fakeContainer, 5_000);
    assert.equal(queryCalls, 18);
    assert.equal(refreshed.metrics.printing, 2);
    assert.equal(refreshed.metrics.completed, 24);
    assert.equal(refreshed.metrics.total, 42);
  });
});
