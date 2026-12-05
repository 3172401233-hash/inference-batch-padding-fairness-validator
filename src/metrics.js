/**
 * 聚合一组 batch 的 padding 与利用指标。
 *
 * 关键区分：
 * - 物理占用 = paddedTokens（GPU kernel 实际算的 token 数，含 padding）
 * - 有效工作 = usefulTokens（真实序列 token 数）
 * 只看 paddedTokens 会得到“GPU 很忙”的假象，effectiveUtilization
 * 把 padding 和空 slot 都扣除，反映真实有效利用率。
 */
export function summarizeBatches(batches, config) {
  const totalSlots = batches.length * config.maxSlots;
  const slotsUsed = batches.reduce((sum, batch) => sum + batch.slotsUsed, 0);
  const usefulTokens = batches.reduce(
    (sum, batch) => sum + batch.padding.usefulTokens,
    0,
  );
  const paddedTokens = batches.reduce(
    (sum, batch) => sum + batch.padding.paddedTokens,
    0,
  );
  const paddingTokens = paddedTokens - usefulTokens;
  const totalSequenceCost = batches.reduce(
    (sum, batch) => sum + batch.sequenceCost,
    0,
  );

  return {
    batchCount: batches.length,
    slotsUsed,
    slotsTotal: totalSlots,
    slotsWasted: totalSlots - slotsUsed,
    slotUtilization: totalSlots === 0 ? 0 : slotsUsed / totalSlots,
    usefulTokens,
    paddedTokens,
    paddingTokens,
    paddingRatio: paddedTokens === 0 ? 0 : paddingTokens / paddedTokens,
    // GPU 时间维度上的有效利用率：有效 token 占理论满载 token 的比例
    effectiveUtilization:
      totalSlots === 0
        ? 0
        : usefulTokens /
          batches.reduce(
            (sum, batch) => sum + config.maxSlots * batch.padLength,
            0,
          ),
    // 仅衡量“已使用 slot 内部”被 padding 稀释的程度
    computeEfficiency: paddedTokens === 0 ? 0 : usefulTokens / paddedTokens,
    totalSequenceCost,
    deadlineMissCount: batches.reduce(
      (sum, batch) => sum + batch.deadlineMisses.length,
      0,
    ),
  };
}

/**
 * 单个请求级别的 padding 明细，便于定位“谁在为谁 padding”。
 */
export function requestPaddingReport(requests) {
  return requests
    .filter((request) => request.status === 'completed')
    .map((request) => {
      const padLength = request._padLength ?? request.length;
      return {
        id: request.id,
        tenant: request.tenant,
        length: request.length,
        padLength,
        paddingTokens: padLength - request.length,
        paddingRatio: (padLength - request.length) / padLength,
        waited: request.waited,
        starved: request.starved,
        batchId: request.batchId,
      };
    });
}
