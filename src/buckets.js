/**
 * 序列长度分桶。
 *
 * 动态 batching 中同一个 batch 内所有序列要 pad 到同一长度，
 * 把长度接近的请求放进同一个桶，可以显著降低 padding waste。
 *
 * @param {number} length 真实序列长度（正整数 token 数）
 * @param {object} [options]
 * @param {number} [options.bucketBase=2] 2 的幂次桶（默认），桶边界 1,2,4,8...
 * @param {number} [options.bucketSize=0] 大于 0 时使用固定宽度桶，忽略 bucketBase
 * @param {number} [options.maxSequenceLength=4096] 硬上限，桶边界不超过该值
 * @returns {number} 该长度所属桶的 pad 边界
 */
export function lengthBucket(length, options = {}) {
  const { bucketBase = 2, bucketSize = 0, maxSequenceLength = 4096 } = options;

  if (!Number.isInteger(length) || length <= 0) {
    throw new RangeError(`length 必须是正整数，实际收到: ${String(length)}`);
  }
  if (length > maxSequenceLength) {
    throw new RangeError(
      `length=${length} 超过 maxSequenceLength=${maxSequenceLength}`,
    );
  }

  let boundary;
  if (bucketSize > 0) {
    boundary = Math.ceil(length / bucketSize) * bucketSize;
  } else {
    boundary = 1;
    while (boundary < length) {
      boundary *= bucketBase;
    }
  }
  return Math.min(boundary, maxSequenceLength);
}
