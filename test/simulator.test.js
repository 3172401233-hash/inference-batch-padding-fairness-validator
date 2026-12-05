import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { simulate } from '../src/simulator.js';

const config = {
  maxBatchSize: 4,
  maxSlots: 4,
  baseLatency: 2,
  latencyPerToken: 0.01,
  starvationWait: 20,
};

describe('simulate 端到端模拟', () => {
  it('长短混排：分桶策略的 padding 浪费显著低于 naive', () => {
    const requests = [
      { id: 's1', tenant: 'a', length: 10 },
      { id: 's2', tenant: 'a', length: 12 },
      { id: 's3', tenant: 'a', length: 14 },
      { id: 'l1', tenant: 'b', length: 1024 },
    ];
    const result = simulate({
      requests,
      tenants: { a: 1, b: 1 },
      config,
      strategy: 'both',
    });

    assert.ok(
      result.bucketed.metrics.paddingRatio <
        result.naive.metrics.paddingRatio,
    );
    assert.ok(result.naive.metrics.paddingRatio > 0.5);
    assert.ok(result.bucketed.metrics.paddingRatio < 0.2);

    const longBatch = result.bucketed.batches.find((batch) =>
      batch.requests.includes('l1'),
    );
    assert.equal(longBatch.requests.length, 1);
    assert.equal(longBatch.padLength, 1024);
  });

  it('公平份额：需求充足时高权重租户拿到对应比例的 slot', () => {
    const requests = [];
    for (let index = 0; index < 6; index += 1) {
      requests.push({
        id: `a${index}`,
        tenant: 'a',
        length: 10,
      });
    }
    for (let index = 0; index < 2; index += 1) {
      requests.push({
        id: `b${index}`,
        tenant: 'b',
        length: 10,
      });
    }

    const result = simulate({
      requests,
      tenants: { a: 3, b: 1 },
      config,
      strategy: 'bucketed',
    });
    const { fairness } = result.bucketed;
    assert.equal(fairness.tenants.a.served, 6);
    assert.equal(fairness.tenants.b.served, 2);
    assert.equal(fairness.tenants.a.servedShare, 0.75);
    assert.equal(fairness.fair, true);
  });

  it('取消：调度前取消的请求不进 batch，调度中的请求不可取消', () => {
    const requests = [
      { id: 's1', tenant: 'a', length: 10 },
      { id: 's2', tenant: 'a', length: 12 },
      { id: 's3', tenant: 'a', length: 14 },
      { id: 's4', tenant: 'a', length: 16 },
      { id: 'drop', tenant: 'a', length: 512 },
      { id: 'keep', tenant: 'a', length: 600, arrivedAt: 5 },
    ];
    const result = simulate({
      requests,
      tenants: { a: 1 },
      config,
      cancellations: [
        { id: 'drop', at: 1 },
        { id: 'keep', at: 15 },
      ],
      strategy: 'bucketed',
    });

    const { fairness, requests: finalRequests } = result.bucketed;
    assert.deepEqual(fairness.canceledRequests, ['drop']);
    const drop = finalRequests.find((request) => request.id === 'drop');
    const keep = finalRequests.find((request) => request.id === 'keep');
    assert.equal(keep.status, 'completed');
    assert.equal(drop.status, 'canceled');
    assert.equal(fairness.canceledRequests.length, 1);
  });

  it('长请求饥饿：等待超过阈值后被标记 starved 并插队优先执行', () => {
    const requests = [
      { id: 'long', tenant: 'b', length: 512, arrivedAt: 0 },
      ...Array.from({ length: 12 }, (_, index) => ({
        id: `short-${index}`,
        tenant: 'a',
        length: 10,
        arrivedAt: Math.floor(index / 4) * 2,
      })),
    ];
    const result = simulate({
      requests,
      tenants: { a: 1, b: 1 },
      config: { ...config, starvationWait: 5 },
      strategy: 'bucketed',
    });

    const longRequest = result.bucketed.requests.find(
      (request) => request.id === 'long',
    );
    assert.equal(longRequest.starved, true);
    const unfair = result.bucketed.fairness.unfairRequests.find(
      (item) => item.id === 'long',
    );
    assert.ok(unfair.reasons.includes('starvation'));

    const longBatchIndex = result.bucketed.batches.findIndex((batch) =>
      batch.requests.includes('long'),
    );
    const longScheduledAt = result.bucketed.batches[longBatchIndex].plannedAt;
    assert.ok(longScheduledAt >= 5);
  });

  it('deadline：无法在截止时间内完成的请求被记入 deadlineMisses', () => {
    const requests = [
      { id: 'tight', tenant: 'a', length: 1024, arrivedAt: 0, deadline: 5 },
      { id: 'loose', tenant: 'a', length: 16, arrivedAt: 0, deadline: 100 },
    ];
    const result = simulate({
      requests,
      tenants: { a: 1 },
      config,
      strategy: 'bucketed',
    });
    assert.ok(result.bucketed.metrics.deadlineMissCount >= 1);
    const tight = result.bucketed.requests.find(
      (request) => request.id === 'tight',
    );
    assert.ok(tight.completedAt > tight.deadline);
  });

  it('利用率：指标区分 slot 占用与有效 token 利用率', () => {
    const requests = [
      { id: 's1', tenant: 'a', length: 10 },
      { id: 's2', tenant: 'a', length: 12 },
      { id: 's3', tenant: 'a', length: 14 },
      { id: 'l1', tenant: 'a', length: 1024 },
    ];
    const result = simulate({
      requests,
      tenants: { a: 1 },
      config,
      strategy: 'naive',
    });
    const { metrics } = result.naive;
    assert.equal(metrics.slotUtilization, 1);
    assert.ok(metrics.effectiveUtilization < metrics.slotUtilization);
    assert.ok(metrics.computeEfficiency < 0.3);
    assert.ok(metrics.paddingRatio > 0.7);
  });
});
