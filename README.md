# inference-batch-padding-fairness-validator

动态 batching 的 **padding 浪费、GPU 有效利用率与租户加权公平性** 离线校验器。

## 背景

动态 batch 把长短不一的序列放进同一批并 pad 到相同长度时，会出现三个典型问题：

1. **Padding waste**：短序列被 pad 到批内最长序列，大量算力消耗在补零 token 上。
2. **Slot 被长序列占满**：短请求的 slot 被长请求“稀释”，长短请求的推理延迟差距被放大。
3. **利用率假象**：只看 GPU kernel 占用会觉得“很忙”，但其中相当一部分是 padding 计算，
   真实有效利用率被掩盖。

本项目用一个**纯数学调度模型**复现这些现象，并对比两种策略：

- `naive`：所有请求按截止时间（EDF）直接混排，长短序列 pad 到同一长度（基线）。
- `bucketed`：先按序列长度分桶，同桶请求组 batch，并结合租户权重、deadline、
  饥饿保护与取消来规划布局（推荐策略）。

## 不调用真实推理引擎

本仓库 **不依赖、不启动、也不连接任何真实推理引擎或 GPU**，零第三方依赖。

- 不加载模型、不分配显存、不执行 kernel。
- batch 运行时长用解析公式估算：
  `sequenceCost = baseLatency + latencyPerToken * padLength`。
- 所有“利用率 / 延迟 / 公平性”数字都是该模型下的离线计算结果，
  用于策略对比和容量规划，而不是性能基准。

## 处理的问题

- **Padding waste**：按 2 的幂（或固定宽度）长度桶分组，避免短请求被长序列 pad。
- **长请求饥饿**：等待时间超过 `starvationWait` 的请求被标记 `starved`，
  下一轮规划强制插队优先，避免短请求洪流把长请求无限期压在队列里。
- **请求取消**：`pending` 阶段的请求可以取消且不会进入 batch；
  一旦进入运行中的 batch（`scheduled`）则不可取消。
- **Deadline**：记录无法在截止时间前完成的请求（`deadlineMisses` / `deadline-miss`）。
- **加权公平份额**：按租户权重计算期望份额，并做**需求感知**修正——
  租户自身需求量小于权重份额时，其期望份额被限制在需求份额内，
  不会把“请求量少”误判为“被抢占”。

## 核心指标

| 指标 | 含义 |
| --- | --- |
| `slotUtilization` | 已使用 slot / 总 slot，只反映 slot 占用 |
| `paddingRatio` | padding token / 物理计算 token，衡量补零浪费 |
| `computeEfficiency` | 有效 token / 物理计算 token，即已用 slot 内的真实算力占比 |
| `effectiveUtilization` | 有效 token / 理论满载 token，同时扣除空 slot 与 padding |
| `deadlineMissCount` | 预计无法满足 deadline 的请求数 |
| `underServedTenants` | 实际份额低于期望份额超过容差的租户 |
| `unfairRequests` | 触发饥饿、超长等待或 deadline miss 的请求及原因 |

关键区别：`slotUtilization` 高不代表有效利用高。短请求与长序列混排时，
slot 可能是满的，但 `effectiveUtilization` 很低——这正是 padding 掩盖真实利用率的情形。

## 目录结构

```
src/
  buckets.js     长度分桶（2 的幂 / 固定宽度，受 maxSequenceLength 约束）
  request.js     请求模型与生命周期（pending/scheduled/completed/canceled）
  planner.js     planBatches（分桶）与 planNaiveBatches（基线）
  metrics.js     padding、slot 与有效利用率聚合
  fairness.js    加权公平份额初始化与公平性评估
  simulator.js   串行 batch 模拟驱动（含取消、饥饿、deadline、naive 对比）
  demo.js        可运行的演示场景
test/            node:test 测试（长短混排、公平份额、饥饿、取消、deadline、利用率）
```

## 使用方式

环境：Node.js 24.16.0（仅使用内置模块，Node 20+ 即可运行）。

```bash
npm test     # 运行 node:test 测试套件（24 个用例）
npm start    # 运行演示，对比 naive 与分桶策略的布局和指标
```

编程调用：

```js
import { simulate } from './src/simulator.js';

const result = simulate({
  requests: [
    { id: 's1', tenant: 'tenant-a', length: 12, arrivedAt: 0, deadline: 60 },
    { id: 'l1', tenant: 'tenant-b', length: 1024, arrivedAt: 0, deadline: 120 },
  ],
  tenants: { 'tenant-a': 3, 'tenant-b': 1 },
  config: {
    maxBatchSize: 4,
    maxSlots: 4,
    baseLatency: 2,
    latencyPerToken: 0.01,
    starvationWait: 20,
  },
  cancellations: [{ id: 's1', at: 3 }],
  strategy: 'both', // 'bucketed' | 'naive' | 'both'
});

console.log(result.bucketed.batches);   // batch 布局
console.log(result.bucketed.metrics);   // padding 与利用率
console.log(result.bucketed.fairness);  // 欠服务租户与不公平请求
```

## 输出内容

每次模拟输出每个策略的：

- **Batch 布局**：`padLength`、占用 / 空闲 slot、包含的请求、单 batch padding 比例与估算耗时。
- **利用率汇总**：slot 利用率、padding 比例、有效利用率、deadline 未命中数。
- **公平性报告**：各租户权重份额 / 实际份额 / 偏差、欠服务租户、
  不公平请求（含 `starvation`、`excess-wait`、`deadline-miss` 原因）以及已取消请求。
