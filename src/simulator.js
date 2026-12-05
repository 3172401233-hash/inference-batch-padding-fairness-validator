import {
  DEFAULT_CONFIG,
  planBatches,
  planNaiveBatches,
} from './planner.js';
import { cancelRequest, createRequest } from './request.js';
import { requestPaddingReport, summarizeBatches } from './metrics.js';
import { evaluateFairness, initFairState } from './fairness.js';

function normalizeRequests(requests) {
  return requests.map((request) =>
    request && request.status !== undefined ? request : createRequest(request),
  );
}

/**
 * 离线模拟一次动态 batching 调度。
 *
 * 纯数学模型，不启动任何推理引擎 / GPU kernel：
 * batch 运行时长用 baseLatency + latencyPerToken * padLength 估算。
 * 每个时刻只规划 batch，然后时钟整体推进一个 batch 的运行时长，
 * 以反映真实 GPU 一次只跑一个 batch 的串行事实。
 *
 * @param {object} options
 * @param {Array} options.requests 请求或请求描述
 * @param {object} options.tenants 租户权重表 { tenant: weight }
 * @param {object} [options.config] 调度配置
 * @param {Array} [options.cancellations] [{ id, at }] 在给定时间取消请求
 * @param {'bucketed'|'naive'|'both'} [options.strategy='bucketed']
 * @param {number} [options.maxTime=10000] 防止配置错误导致死循环
 */
export function simulate(options = {}) {
  const config = { ...DEFAULT_CONFIG, ...(options.config ?? {}) };
  const requests = normalizeRequests(options.requests ?? []);
  const tenants = options.tenants ?? {};
  const cancellations = options.cancellations ?? [];
  const strategy = options.strategy ?? 'bucketed';

  const runStrategy = (planner, kind) => {
    const working = requests.map((request) => ({
      ...request,
      status: 'pending',
      canceledAt: null,
      scheduledAt: null,
      completedAt: null,
      batchId: null,
      waited: 0,
      starved: false,
      _bucket: null,
      _padLength: null,
    }));
    const fairState = initFairState(tenants);
    const batches = [];
    let now = 0;
    let idleTime = 0;
    const localCancellations = cancellations.map((cancellation) => ({
      ...cancellation,
      _applied: false,
    }));

    const applyCancellations = () => {
      for (const cancellation of localCancellations) {
        if (cancellation.at <= now && !cancellation._applied) {
          cancellation._applied = true;
          const target = working.find((request) => request.id === cancellation.id);
          if (target !== undefined) {
            cancelRequest(target, now);
          }
        }
      }
    };

    let guard = 0;
    while (
      working.some((request) => request.status === 'pending') &&
      now < (options.maxTime ?? 10000)
    ) {
      if (++guard > 100000) {
        throw new Error('模拟超过最大迭代次数，请检查到达时间 / maxTime 配置');
      }
      applyCancellations();

      const planned = planner(
        working,
        now,
        { ...config, maxBatches: 1 },
        fairState,
      );
      if (planned.length === 0) {
        const nextArrival = working
          .filter((request) => request.status === 'pending')
          .reduce(
            (minimum, request) => Math.min(minimum, request.arrivedAt),
            Infinity,
          );
        if (!Number.isFinite(nextArrival)) {
          break;
        }
        idleTime += nextArrival - now;
        now = nextArrival;
        continue;
      }

      // GPU 一次只运行一个 batch：只执行本轮最高优先级 batch，
      // 其余候选请求回到队列，下一个时间点重新规划（届时取消/到达可能已变化）。
      const batch = planned[0];
      const cost = batch.sequenceCost;
      batches.push(batch);
      for (const id of batch.requests) {
        const request = working.find((candidate) => candidate.id === id);
        request.status = 'completed';
        request.completedAt = now + cost;
      }
      now += cost;
    }

    applyCancellations();

    return {
      kind,
      requests: working,
      batches,
      metrics: summarizeBatches(batches, config),
      fairness: evaluateFairness(fairState, working, {
        starvationWait: config.starvationWait,
      }),
      paddingReport: requestPaddingReport(working),
      timeline: { finishedAt: now, idleTime },
    };
  };

  const results = {};
  if (strategy === 'naive' || strategy === 'both') {
    results.naive = runStrategy(planNaiveBatches, 'naive');
  }
  if (strategy === 'bucketed' || strategy === 'both') {
    results.bucketed = runStrategy(planBatches, 'bucketed');
  }
  return results;
}
