import { simulate } from './simulator.js';

/**
 * 演示场景：短请求洪流 + 少量长请求，含取消与不同权重租户。
 * 纯离线模拟，不连接任何真实推理引擎。
 */
const requests = [
  { id: 'short-1', tenant: 'tenant-a', length: 12, arrivedAt: 0, deadline: 60 },
  { id: 'short-2', tenant: 'tenant-a', length: 20, arrivedAt: 0, deadline: 60 },
  { id: 'short-3', tenant: 'tenant-a', length: 16, arrivedAt: 0, deadline: 60 },
  { id: 'short-4', tenant: 'tenant-b', length: 24, arrivedAt: 0, deadline: 60 },
  { id: 'short-5', tenant: 'tenant-b', length: 18, arrivedAt: 0, deadline: 60 },
  { id: 'short-6', tenant: 'tenant-b', length: 30, arrivedAt: 2, deadline: 60 },
  { id: 'long-1', tenant: 'tenant-c', length: 1024, arrivedAt: 0, deadline: 120 },
  { id: 'long-2', tenant: 'tenant-c', length: 2048, arrivedAt: 1, deadline: 120 },
  { id: 'late-1', tenant: 'tenant-a', length: 40, arrivedAt: 45, deadline: 70 },
  { id: 'cancel-1', tenant: 'tenant-b', length: 22, arrivedAt: 0, deadline: 90 },
];

const result = simulate({
  requests,
  tenants: { 'tenant-a': 3, 'tenant-b': 1, 'tenant-c': 2 },
  config: {
    maxBatchSize: 4,
    maxSlots: 4,
    baseLatency: 2,
    latencyPerToken: 0.01,
    starvationWait: 20,
  },
  cancellations: [{ id: 'cancel-1', at: 3 }],
  strategy: 'both',
});
const maxSlots = 4;

const formatPercent = (value) => `${(value * 100).toFixed(1)}%`;

for (const [label, run] of [
  ['NAIVE 基线（长短混 padding）', result.naive],
  ['分桶策略（按长度桶调度）', result.bucketed],
]) {
  console.log(`\n=== ${label} ===`);
  for (const batch of run.batches) {
    console.log(
      `  ${batch.id} t=${batch.plannedAt} pad=${batch.padLength} ` +
        `slots=${batch.slotsUsed}/${maxSlots} ` +
        `requests=[${batch.requests.join(', ')}] ` +
        `paddingRatio=${formatPercent(batch.padding.paddingRatio)} ` +
        `cost=${batch.sequenceCost.toFixed(2)}`,
    );
  }
  const { metrics, fairness, timeline } = run;
  console.log(
    `  指标: batch=${metrics.batchCount} slotUtil=${formatPercent(metrics.slotUtilization)} ` +
      `paddingRatio=${formatPercent(metrics.paddingRatio)} ` +
      `effectiveUtil=${formatPercent(metrics.effectiveUtilization)} ` +
      `deadlineMiss=${metrics.deadlineMissCount} 完成时刻=${timeline.finishedAt}`,
  );
  console.log(
    `  公平: fair=${fairness.fair} 欠服务租户=[${fairness.underServedTenants.join(', ')}] ` +
      `取消=[${fairness.canceledRequests.join(', ')}]`,
  );
  for (const [name, tenant] of Object.entries(fairness.tenants)) {
    console.log(
      `    ${name}: 权重份额=${formatPercent(tenant.weightShare)} ` +
        `实际份额=${formatPercent(tenant.servedShare)} 偏差=${tenant.deviation.toFixed(3)}`,
    );
  }
  if (fairness.unfairRequests.length > 0) {
    console.log('  不公平请求:');
    for (const item of fairness.unfairRequests) {
      console.log(
        `    ${item.id} (${item.tenant}) 等待=${item.waited} 原因=[${item.reasons.join(', ')}]`,
      );
    }
  }
}

console.log(
  '\n说明: 本程序只做数学模拟与指标计算，不调用任何真实推理引擎或 GPU。',
);
