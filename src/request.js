/**
 * 请求生命周期模型。
 *
 * status:
 *   pending   队列中等待调度（包含尚未到达到达时间的请求）
 *   scheduled 已进入某个正在运行的 batch，不可取消
 *   completed batch 运行结束
 *   canceled  在 pending 阶段被取消，永远不会进入 batch
 */

let idSequence = 0;

/**
 * @param {object} input
 * @param {string} [input.id] 不传则自动生成
 * @param {string} input.tenant 租户 id
 * @param {number} input.length 序列 token 长度
 * @param {number} [input.arrivedAt=0] 到达时间（模拟时钟）
 * @param {number} [input.deadline=Infinity] 绝对截止时间
 */
export function createRequest(input) {
  const {
    id = `r${++idSequence}`,
    tenant,
    length,
    arrivedAt = 0,
    deadline = Infinity,
  } = input ?? {};

  if (typeof tenant !== 'string' || tenant.trim() === '') {
    throw new TypeError(`tenant 必须是非空字符串，实际收到: ${String(tenant)}`);
  }
  if (!Number.isInteger(length) || length <= 0) {
    throw new RangeError(`length 必须是正整数，实际收到: ${String(length)}`);
  }
  if (!Number.isFinite(arrivedAt) || arrivedAt < 0) {
    throw new RangeError(`arrivedAt 必须是非负数，实际收到: ${String(arrivedAt)}`);
  }
  if (deadline < arrivedAt) {
    throw new RangeError(
      `deadline(${deadline}) 不能早于 arrivedAt(${arrivedAt})，请求 ${id}`,
    );
  }

  return {
    id,
    tenant,
    length,
    arrivedAt,
    deadline,
    status: 'pending',
    canceledAt: null,
    scheduledAt: null,
    completedAt: null,
    batchId: null,
    waited: 0,
    starved: false,
    _bucket: null,
  };
}

/**
 * 取消一个仍在队列中的请求。已经进入运行 batch 的请求无法取消。
 * @returns {boolean} true 表示取消成功
 */
export function cancelRequest(request, at) {
  if (request.status !== 'pending') {
    return false;
  }
  request.status = 'canceled';
  request.canceledAt = at;
  return true;
}
