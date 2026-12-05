import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createRequest } from '../src/request.js';
import { initFairState } from '../src/fairness.js';
import { planBatches, planNaiveBatches } from '../src/planner.js';

const baseConfig = {
  maxBatchSize: 4,
  maxSlots: 4,
  baseLatency: 2,
  latencyPerToken: 0.01,
  starvationWait: 5,
};

function makeRequests(specs) {
  return specs.map((spec, index) =>
    createRequest({
      id: spec.id ?? `r${index + 1}`,
      tenant: spec.tenant,
      length: spec.length,
      arrivedAt: spec.arrivedAt ?? 0,
      deadline: spec.deadline ?? Infinity,
    }),
  );
}

describe('planBatches 长短混排分桶', () => {
  it('把长短序列拆到不同 batch，短请求不被长序列 pad', () => {
    const requests = makeRequests([
      { id: 's1', tenant: 'a', length: 10 },
      { id: 's2', tenant: 'a', length: 12 },
      { id: 's3', tenant: 'a', length: 14 },
      { id: 'l1', tenant: 'b', length: 1024 },
    ]);
    const batches = planBatches(
      requests,
      0,
      baseConfig,
      initFairState({ a: 1, b: 1 }),
    );

    assert.equal(batches.length, 2);
    const shortBatch = batches.find((batch) => batch.requests.includes('s1'));
    const longBatch = batches.find((batch) => batch.requests.includes('l1'));
    assert.equal(shortBatch.padLength, 14);
    assert.equal(longBatch.padLength, 1024);
    assert.equal(longBatch.slotsUsed, 1);
    // 长请求独占一个 batch 时自身没有 padding，
    // 关键在于短请求没有被 pad 到 1024（naive 混排则会）。
    assert.ok(shortBatch.padLength < 64);
    assert.equal(shortBatch.padding.paddingTokens, 6);
  });

  it('maxBatches=1 时只规划一个 batch，其余请求保持 pending', () => {
    const requests = makeRequests([
      { id: 's1', tenant: 'a', length: 10 },
      { id: 'l1', tenant: 'b', length: 512 },
    ]);
    const batches = planBatches(
      requests,
      0,
      { ...baseConfig, maxBatches: 1 },
      initFairState({ a: 1, b: 1 }),
    );
    assert.equal(batches.length, 1);
    assert.equal(
      requests.filter((request) => request.status === 'pending').length,
      1,
    );
  });

  it('等待超过 starvationWait 的长请求被标记饥饿并强制优先', () => {
    const requests = makeRequests([
      { id: 'long', tenant: 'b', length: 512, arrivedAt: 0 },
      { id: 'fresh-short', tenant: 'a', length: 10, arrivedAt: 10 },
    ]);
    const batches = planBatches(
      requests,
      10,
      { ...baseConfig, maxBatches: 1 },
      initFairState({ a: 1, b: 1 }),
    );
    const longRequest = requests.find((request) => request.id === 'long');
    assert.equal(longRequest.starved, true);
    assert.deepEqual(batches[0].requests, ['long']);
  });

  it('忽略未到达、已取消和已过期的请求', () => {
    const requests = makeRequests([
      { id: 'ready', tenant: 'a', length: 10, arrivedAt: 0 },
      { id: 'future', tenant: 'a', length: 10, arrivedAt: 99 },
      { id: 'expired', tenant: 'a', length: 10, arrivedAt: 0, deadline: 1 },
    ]);
    requests[2].status = 'canceled';
    const batches = planBatches(
      requests,
      5,
      baseConfig,
      initFairState({ a: 1 }),
    );
    assert.deepEqual(batches[0].requests, ['ready']);
  });
});

describe('planNaiveBatches 基线对比', () => {
  it('长短混排时产生明显更高的 padding waste', () => {
    const specs = [
      { id: 's1', tenant: 'a', length: 10 },
      { id: 's2', tenant: 'a', length: 12 },
      { id: 's3', tenant: 'a', length: 14 },
      { id: 'l1', tenant: 'b', length: 1024 },
    ];
    const naiveRequests = makeRequests(specs);
    const naive = planNaiveBatches(
      naiveRequests,
      0,
      baseConfig,
      initFairState({ a: 1, b: 1 }),
    );

    const bucketedRequests = makeRequests(specs);
    const bucketed = planBatches(
      bucketedRequests,
      0,
      baseConfig,
      initFairState({ a: 1, b: 1 }),
    );

    const naivePadding = naive[0].padding.paddingRatio;
    const bucketedPadding =
      bucketed.reduce(
        (sum, batch) => sum + batch.padding.paddingTokens,
        0,
      ) /
      bucketed.reduce(
        (sum, batch) => sum + batch.padding.paddedTokens,
        0,
      );

    assert.ok(naivePadding > 0.5);
    assert.ok(bucketedPadding < naivePadding);
  });
});
