/**
 * 租户加权公平份额（weighted fair share）。
 *
 * 每个租户有一个权重 weight，期望份额 weightShare = weight / Σweight。
 * 已服务份额 servedShare = served / Σserved。
 * 份额偏差 deviation = servedShare - expectedShare：
 *   负值表示该租户拿得比应得少（under-served）。
 * expectedShare 是需求感知的：租户需求量低于权重份额时，
 * 其期望份额被限制在需求份额内，剩余份额按比例让给其他租户。
 *
 * 取消和未完成的请求不计入 served。
 */
export function initFairState(tenants) {
  const entries = Object.entries(tenants);
  if (entries.length === 0) {
    throw new RangeError('至少需要配置一个租户');
  }

  const totalWeight = entries.reduce((sum, [, weight]) => {
    if (!(Number.isFinite(weight) && weight > 0)) {
      throw new RangeError(
        `租户权重必须是正数，实际收到: ${String(weight)}`,
      );
    }
    return sum + weight;
  }, 0);

  const state = {};
  for (const [tenant, weight] of entries) {
    state[tenant] = {
      weight,
      weightShare: weight / totalWeight,
      served: 0,
      servedShare: 0,
      deviation: 0,
    };
  }
  return state;
}

function finalizeShares(fairState) {
  const totalServed = Object.values(fairState).reduce(
    (sum, tenant) => sum + tenant.served,
    0,
  );
  for (const tenant of Object.values(fairState)) {
    tenant.servedShare = totalServed === 0 ? 0 : tenant.served / totalServed;
    tenant.deviation = tenant.servedShare - tenant.weightShare;
  }
  return totalServed;
}

/**
 * 评估公平性并挑出不公平请求。
 *
 * @param {object} fairState initFairState 产生并被调度器更新过的状态
 * @param {Array} requests 全量请求（含已完成 / 已取消）
 * @param {object} [options]
 * @param {number} [options.underServedTolerance=0.1] 偏差低于 -tolerance 视为欠服务
 * @param {number} [options.starvationWait=30] 等待超过该值视为饥饿
 * @param {number} [options.maxWaitRatio=2] 等待超过同批平均等待的该倍数视为异常
 */
export function evaluateFairness(fairState, requests, options = {}) {
  const {
    underServedTolerance = 0.1,
    starvationWait = 30,
    maxWaitRatio = 2,
  } = options;

  const totalServed = finalizeShares(fairState);

  // 需求感知：某租户只提交了少量请求时，它的期望份额不能超过其需求份额，
  // 否则“需求量小”会被误判成被其他租户抢占。
  const demandByTenant = new Map();
  for (const request of requests) {
    if (request.status === 'canceled') {
      continue;
    }
    demandByTenant.set(
      request.tenant,
      (demandByTenant.get(request.tenant) ?? 0) + 1,
    );
  }
  const totalDemand = [...demandByTenant.values()].reduce(
    (sum, count) => sum + count,
    0,
  );

  const adjustedShares = {};
  for (const [name, tenant] of Object.entries(fairState)) {
    const demandShare =
      totalDemand === 0 ? 0 : (demandByTenant.get(name) ?? 0) / totalDemand;
    adjustedShares[name] = Math.min(tenant.weightShare, demandShare);
  }
  const adjustedTotal = Object.values(adjustedShares).reduce(
    (sum, share) => sum + share,
    0,
  );

  const tenants = Object.fromEntries(
    Object.entries(fairState).map(([name, tenant]) => [
      name,
      {
        weight: tenant.weight,
        weightShare: tenant.weightShare,
        demand: demandByTenant.get(name) ?? 0,
        demandShare:
          totalDemand === 0 ? 0 : (demandByTenant.get(name) ?? 0) / totalDemand,
        expectedShare:
          adjustedTotal === 0
            ? 0
            : adjustedShares[name] / adjustedTotal,
        served: tenant.served,
        servedShare: tenant.servedShare,
        deviation:
          adjustedTotal === 0
            ? 0
            : tenant.servedShare - adjustedShares[name] / adjustedTotal,
      },
    ]),
  );

  const completed = requests.filter(
    (request) => request.status === 'completed',
  );
  const averageWait =
    completed.length === 0
      ? 0
      : completed.reduce((sum, request) => sum + request.waited, 0) /
        completed.length;
  const waitFloor = Math.max(starvationWait * 0.5, 1);

  const unfairRequests = [];
  for (const request of completed) {
    const reasons = [];
    if (request.waited >= starvationWait) {
      reasons.push('starvation');
    }
    if (
      averageWait > 0 &&
      request.waited >= waitFloor &&
      request.waited > averageWait * maxWaitRatio
    ) {
      reasons.push('excess-wait');
    }
    if (
      request.deadline !== Infinity &&
      request.completedAt > request.deadline
    ) {
      reasons.push('deadline-miss');
    }
    if (reasons.length > 0) {
      unfairRequests.push({
        id: request.id,
        tenant: request.tenant,
        length: request.length,
        waited: request.waited,
        deadline: request.deadline,
        completedAt: request.completedAt,
        reasons,
      });
    }
  }

  const underServedTenants = Object.entries(tenants)
    .filter(
      ([, tenant]) =>
        tenant.demand > tenant.served &&
        tenant.deviation < -underServedTolerance,
    )
    .map(([name]) => name);

  for (const [name, tenant] of Object.entries(tenants)) {
    tenant.underServed = underServedTenants.includes(name);
  }

  return {
    totalServed,
    averageWait,
    underServedTolerance,
    tenants,
    underServedTenants,
    unfairRequests: unfairRequests.sort((left, right) =>
      left.id < right.id ? -1 : left.id > right.id ? 1 : 0,
    ),
    canceledRequests: requests
      .filter((request) => request.status === 'canceled')
      .map((request) => request.id),
    fair: underServedTenants.length === 0 && unfairRequests.length === 0,
  };
}
