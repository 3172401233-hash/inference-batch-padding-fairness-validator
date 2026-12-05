import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createRequest } from '../src/request.js';
import { evaluateFairness, initFairState } from '../src/fairness.js';

function servedRequest(id, tenant, waited, completedAt, deadline = Infinity) {
  const request = createRequest({ id, tenant, length: 10, deadline });
  request.status = 'completed';
  request.waited = waited;
  request.completedAt = completedAt;
  return request;
}

describe('initFairState 权重份额', () => {
  it('按权重计算期望份额', () => {
    const state = initFairState({ a: 3, b: 1 });
    assert.equal(state.a.weightShare, 0.75);
    assert.equal(state.b.weightShare, 0.25);
  });

  it('拒绝空租户表和非法权重', () => {
    assert.throws(() => initFairState({}), RangeError);
    assert.throws(() => initFairState({ a: 0 }), RangeError);
    assert.throws(() => initFairState({ a: -1 }), RangeError);
  });
});

describe('evaluateFairness 加权公平份额', () => {
  it('充足需求下按权重比例服务时判定为公平', () => {
    const state = initFairState({ a: 3, b: 1 });
    const requests = [];
    for (let index = 0; index < 6; index += 1) {
      const request = servedRequest(`a${index}`, 'a', 1, 2);
      requests.push(request);
      state.a.served += 1;
    }
    for (let index = 0; index < 2; index += 1) {
      const request = servedRequest(`b${index}`, 'b', 1, 2);
      requests.push(request);
      state.b.served += 1;
    }

    const report = evaluateFairness(state, requests, {
      starvationWait: 30,
    });
    assert.equal(report.fair, true);
    assert.deepEqual(report.underServedTenants, []);
    assert.equal(report.tenants.a.servedShare, 0.75);
    assert.equal(report.tenants.a.deviation, 0);
  });

  it('需求量小于权重份额时不会被误判为欠服务', () => {
    const state = initFairState({ a: 3, b: 1 });
    const requests = [];
    for (let index = 0; index < 6; index += 1) {
      const request = servedRequest(`a${index}`, 'a', 1, 2);
      requests.push(request);
      state.a.served += 1;
    }
    const bRequest = servedRequest('b0', 'b', 1, 2);
    requests.push(bRequest);
    state.b.served += 1;

    const report = evaluateFairness(state, requests, {
      starvationWait: 30,
    });
    assert.equal(report.tenants.b.demand, 1);
    assert.equal(report.tenants.b.underServed, false);
    assert.deepEqual(report.underServedTenants, []);
  });

  it('把饥饿、超长等待和 deadline miss 标记为不公平请求', () => {
    const state = initFairState({ a: 1 });
    state.a.served = 3;
    const requests = [
      servedRequest('fast', 'a', 1, 2),
      servedRequest('slow', 'a', 40, 42),
      servedRequest('late', 'a', 1, 20, 10),
    ];

    const report = evaluateFairness(state, requests, {
      starvationWait: 30,
      maxWaitRatio: 2,
    });
    const byId = Object.fromEntries(
      report.unfairRequests.map((item) => [item.id, item]),
    );
    assert.deepEqual(byId.slow.reasons, ['starvation', 'excess-wait']);
    assert.deepEqual(byId.late.reasons, ['deadline-miss']);
    assert.equal(byId.fast, undefined);
    assert.equal(report.fair, false);
  });

  it('取消的请求不计入需求与服务份额', () => {
    const state = initFairState({ a: 1, b: 1 });
    const canceled = createRequest({ id: 'c1', tenant: 'b', length: 10 });
    canceled.status = 'canceled';
    const request = servedRequest('a0', 'a', 1, 2);
    state.a.served = 1;

    const report = evaluateFairness(state, [request, canceled], {
      starvationWait: 30,
    });
    assert.equal(report.tenants.b.demand, 0);
    assert.deepEqual(report.canceledRequests, ['c1']);
  });
});
