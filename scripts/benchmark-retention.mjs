import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { BoundedPlanStore } from '../dist/safe/BoundedPlanStore.js';
import { sourceCache } from '../dist/lib/sourceCache.js';

assert.equal(typeof globalThis.gc, 'function', 'Run with node --expose-gc scripts/benchmark-retention.mjs');

const rounds = 5;
const batchesPerRound = 12;
const planLimit = 32;
const planPayloadBytes = 24 * 1024;
const ttlMs = 1000;
const cacheEntryLimit = 16;
const cacheByteLimit = 192 * 1024;
const cacheKeys = Array.from({ length: 64 }, (_, index) => `benchmark-source-${index}`);
let planNow = 0;
let cacheNow = 0;
let releasedPayloads = 0;
const plans = new BoundedPlanStore(planLimit, () => planNow, (plan) => {
  assert.equal(plan.payload?.length, planPayloadBytes, 'Expiry must release each payload once');
  delete plan.payload;
  releasedPayloads += 1;
});

sourceCache.configure({
  maxEntries: cacheEntryLimit,
  maxItemBytes: 16 * 1024,
  maxTotalBytes: cacheByteLimit,
  ttlMs,
  now: () => cacheNow,
});

function planCounts() {
  let planPayloads = 0;
  let expiredPlans = 0;
  for (const plan of plans.entries.values()) {
    if (plan.payload !== undefined) planPayloads += 1;
    if (plan.status === 'EXPIRED') expiredPlans += 1;
  }
  return { planEntries: plans.entries.size, planPayloads, expiredPlans, releasedPayloads };
}

function cacheCounts() {
  let cacheEntries = 0;
  let cacheBytes = 0;
  for (const key of cacheKeys) {
    const source = sourceCache.get(key);
    if (source === undefined) continue;
    cacheEntries += 1;
    cacheBytes += Buffer.byteLength(source, 'utf8');
  }
  return { cacheEntries, cacheBytes };
}

function writeSource(index, sourceBytes) {
  const key = cacheKeys[index % cacheKeys.length];
  const buffer = Buffer.alloc(sourceBytes, 'A');
  buffer.write(`${index}:`);
  const source = buffer.toString('utf8');
  assert.equal(sourceCache.set(key, source), true);
  assert.ok(sourceCache.get(key) === source, 'Fresh source must be readable');
}

function churn(round, sourceBytes, cacheCapacity) {
  const writes = batchesPerRound * planLimit;
  const offset = (round - 1) * writes;
  for (let index = 0; index < writes; index += 1) {
    const id = `plan-${offset + index}`;
    plans.set(id, {
      status: 'PREVIEWED',
      expiresAtMs: planNow + ttlMs,
      payload: Buffer.alloc(planPayloadBytes, index % 256),
    });
    assert.equal(plans.get(id)?.status, 'PREVIEWED');
    assert.ok(plans.entries.size <= planLimit, 'Plan store exceeded its entry limit');
    if (index >= planLimit) assert.equal(plans.get(`plan-${offset + index - planLimit}`), undefined);

    writeSource(index, sourceBytes);
    if (index >= cacheCapacity) {
      assert.equal(sourceCache.get(cacheKeys[(index - cacheCapacity) % cacheKeys.length]), undefined);
    }
    if ((index + 1) % planLimit === 0 && index + 1 < writes) planNow += ttlMs;
  }

  assert.throws(() => plans.set('overflow', { status: 'PREVIEWED', expiresAtMs: planNow + ttlMs }), {
    code: 'PLAN_CAPACITY_FULL',
  });
  assert.equal(plans.get('overflow'), undefined);
  assert.deepEqual(planCounts(), {
    planEntries: planLimit,
    planPayloads: planLimit,
    expiredPlans: 0,
    releasedPayloads: round * writes - planLimit,
  });
  assert.deepEqual(cacheCounts(), { cacheEntries: cacheCapacity, cacheBytes: cacheCapacity * sourceBytes });
}

function expire(round) {
  planNow += ttlMs;
  cacheNow += ttlMs;
  const lastId = round * batchesPerRound * planLimit;
  for (let index = lastId - planLimit; index < lastId; index += 1) {
    const plan = plans.get(`plan-${index}`);
    assert.equal(plan?.status, 'EXPIRED');
    assert.equal(plan.payload, undefined);
  }
  assert.deepEqual(planCounts(), {
    planEntries: planLimit,
    planPayloads: 0,
    expiredPlans: planLimit,
    releasedPayloads: lastId,
  });
  assert.deepEqual(cacheCounts(), { cacheEntries: 0, cacheBytes: 0 });
}

function verifyCacheReuse(sourceBytes, cacheCapacity) {
  for (let index = 0; index < cacheCapacity; index += 1) writeSource(index, sourceBytes);
  const refilled = cacheCounts();
  assert.deepEqual(refilled, { cacheEntries: cacheCapacity, cacheBytes: cacheCapacity * sourceBytes });
  sourceCache.clear();
  assert.deepEqual(cacheCounts(), { cacheEntries: 0, cacheBytes: 0 });
  return refilled.cacheEntries;
}

async function sample(round, phase, counts) {
  globalThis.gc();
  await setImmediate();
  globalThis.gc();
  const { heapUsed, rss, arrayBuffers } = process.memoryUsage();
  const toMiB = (bytes) => Number((bytes / (1024 * 1024)).toFixed(2));
  console.log(JSON.stringify({
    round, phase, ...counts,
    heapUsedMiB: toMiB(heapUsed), rssMiB: toMiB(rss), arrayBuffersMiB: toMiB(arrayBuffers),
  }));
}

console.log('Cache counts cover all synthetic keys via get(), including lazy TTL eviction. Post-GC memory is observational.');
await sample(0, 'baseline', { ...planCounts(), ...cacheCounts() });
for (let round = 1; round <= rounds; round += 1) {
  const sourceBytes = (round % 2 === 1 ? 8 : 16) * 1024;
  const cacheCapacity = Math.min(cacheEntryLimit, Math.floor(cacheByteLimit / sourceBytes));
  const started = performance.now();
  churn(round, sourceBytes, cacheCapacity);
  const churnMs = Number((performance.now() - started).toFixed(2));
  await sample(round, 'active', { ...planCounts(), ...cacheCounts(), churnMs });
  expire(round);
  await sample(round, 'expired', { ...planCounts(), ...cacheCounts() });
  console.log(JSON.stringify({ round, cacheRefilled: verifyCacheReuse(sourceBytes, cacheCapacity), cacheAfterClear: 0 }));
}
console.log(`PASS: ${rounds} rounds, ${releasedPayloads} plan payloads released`);
