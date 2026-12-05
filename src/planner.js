import { lengthBucket } from './buckets.js';

export const DEFAULT_CONFIG = Object.freeze({
  maxBatchSize: 8,
  maxSlots: 8,
  maxSequenceLength: 4096,
  bucketBase: 2,
  bucketSize: 0,
  baseLatency: 2,
  latencyPerToken: 0.01,
  starvationWait: 30,
});

function mergeConfig(config = {}) {
  return { ...DEFAULT_CONFIG, ...config };
}

function eligibleRequests(requests, now) {
  return requests.filter(
    (request) =>
      request.status === 'pending' &&
      request.arrivedAt <= now &&
      request.deadline > now,
  );
}

/**
 * 加权公平份额比较器：
 * 1. 饥饿请求强制优先（避免长请求被短请求持续插队而饿死）
 * 2. 租户赤字（应得份额 - 已服务份额）高者优先
 * 3. 截止时间紧者优先（EDF）
 * 4. 短序列优先（让短请求快速释放 slot）
 * 5. id 字典序，保证结果确定性
 */
function buildComparator(fairState) {
  return (left, right) => {
    const leftStarved = Number(left.starved);
    const rightStarved = Number(right.starved);
    if (leftStarved !== rightStarved) {
      return rightStarved - leftStarved;
    }

    const leftTenant = fairState[left.tenant];
    const rightTenant = fairState[right.tenant];
    const leftDeficit =
      leftTenant === undefined ? Infinity : leftTenant.weightShare - leftTenant.servedShare;
    const rightDeficit =
      rightTenant === undefined ? Infinity : rightTenant.weightShare - rightTenant.servedShare;
    if (leftDeficit !== rightDeficit) {
      return rightDeficit - leftDeficit;
    }

    if (left.deadline !== right.deadline) {
      return left.deadline < right.deadline ? -1 : 1;
    }
    if (left.length !== right.length) {
      return left.length - right.length;
    }
    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
  };
}

function buildBatch(entries, batchId, now, kind, config, fairState) {
  const requests = entries.map((entry) => entry.request);
  const padLength = Math.max(...requests.map((request) => request.length));
  const sequenceCost =
    config.baseLatency + config.latencyPerToken * padLength;
  const slotsUsed = requests.length;
  const usefulTokens = requests.reduce((sum, request) => sum + request.length, 0);
  const paddedTokens = slotsUsed * padLength;

  for (const entry of entries) {
    const request = entry.request;
    request.status = 'scheduled';
    request.scheduledAt = now;
    request.batchId = batchId;
    request.waited = now - request.arrivedAt;
    request._bucket = entry.bucket;
    request._padLength = padLength;

    const tenant = fairState[request.tenant];
    if (tenant !== undefined) {
      tenant.served += 1;
    }
  }

  return {
    id: batchId,
    kind,
    plannedAt: now,
    padLength,
    slotsUsed,
    slotsWasted: config.maxSlots - slotsUsed,
    sequenceCost,
    bucket: entries[0].bucket,
    requests: requests.map((request) => request.id),
    padding: {
      usefulTokens,
      paddedTokens,
      paddingTokens: paddedTokens - usefulTokens,
      paddingRatio: (paddedTokens - usefulTokens) / paddedTokens,
    },
    deadlineMisses: requests
      .filter((request) => now + sequenceCost > request.deadline)
      .map((request) => request.id),
  };
}

/**
 * 分桶动态 batch 规划（推荐策略）。
 *
 * 同一时间点把所有可调度请求按长度桶分组，组内按公平/EDF 排序，
 * 再逐组按 maxBatchSize / maxSlots 切 batch。桶之间只在 slot 富余时
 * 才允许跨桶填充，从而避免短请求的 slot 被长序列大量 padding 占满。
 *
 * @param {Array} requests 请求数组（会原地更新调度状态）
 * @param {number} now 当前模拟时间
 * @param {object} [config]
 * @param {object} [fairState] 公平份额状态（来自 fairness.js 的 initFairState）
 * @returns {Array<object>} 本时刻规划出的 batch 列表
 */
export function planBatches(requests, now, config = {}, fairState = {}) {
  const merged = mergeConfig(config);
  const eligible = eligibleRequests(requests, now);
  if (eligible.length === 0) {
    return [];
  }

  for (const request of eligible) {
    if (!request.starved && now - request.arrivedAt >= merged.starvationWait) {
      request.starved = true;
    }
  }

  const groups = new Map();
  for (const request of eligible) {
    const bucket = lengthBucket(request.length, merged);
    if (!groups.has(bucket)) {
      groups.set(bucket, []);
    }
    groups.get(bucket).push({ request, bucket });
  }

  const comparator = buildComparator(fairState);
  for (const entries of groups.values()) {
    entries.sort((a, b) => comparator(a.request, b.request));
  }

  const orderedBuckets = [...groups.keys()].sort((bucketA, bucketB) => {
    const groupA = groups.get(bucketA);
    const groupB = groups.get(bucketB);
    if (groupA.some((entry) => entry.request.starved)) {
      return -1;
    }
    if (groupB.some((entry) => entry.request.starved)) {
      return 1;
    }
    if (bucketA !== bucketB) {
      return bucketA - bucketB;
    }
    return groupA[0].request.deadline - groupB[0].request.deadline;
  });

  const batches = [];
  let batchSequence = 0;
  const nextId = () => `batch-${String(++batchSequence).padStart(3, '0')}`;

  for (const bucket of orderedBuckets) {
    const entries = groups.get(bucket);
    while (entries.length > 0) {
      const capacity = Math.min(merged.maxBatchSize, merged.maxSlots);
      const chunk = entries.splice(0, capacity);
      batches.push(buildBatch(chunk, nextId(), now, 'bucketed', merged, fairState));
      if (
        merged.maxBatches !== undefined &&
        batches.length >= merged.maxBatches
      ) {
        return batches;
      }
    }
  }

  return batches;
}

/**
 * Naive 基线：不分桶，所有可调度请求按 EDF 直接合并、按 maxBatchSize 切分。
 * 长短序列会被 pad 到同一长度，用于和分桶策略对比 padding waste。
 */
export function planNaiveBatches(requests, now, config = {}, fairState = {}) {
  const merged = mergeConfig(config);
  const eligible = eligibleRequests(requests, now)
    .slice()
    .sort((left, right) => {
      if (left.deadline !== right.deadline) {
        return left.deadline < right.deadline ? -1 : 1;
      }
      if (left.length !== right.length) {
        return left.length - right.length;
      }
      return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
    });

  if (eligible.length === 0) {
    return [];
  }

  const batches = [];
  let batchSequence = 0;
  const capacity = Math.min(merged.maxBatchSize, merged.maxSlots);
  let cursor = 0;
  while (cursor < eligible.length) {
    const chunk = eligible
      .slice(cursor, cursor + capacity)
      .map((request) => ({
        request,
        bucket: lengthBucket(request.length, merged),
      }));
    cursor += capacity;
    batches.push(
      buildBatch(
        chunk,
        `naive-${String(++batchSequence).padStart(3, '0')}`,
        now,
        'naive',
        merged,
        fairState,
      ),
    );
    if (
      merged.maxBatches !== undefined &&
      batches.length >= merged.maxBatches
    ) {
      return batches;
    }
  }
  return batches;
}
