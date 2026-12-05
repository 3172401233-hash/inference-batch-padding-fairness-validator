import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { cancelRequest, createRequest } from '../src/request.js';

describe('请求生命周期与取消', () => {
  it('创建合法请求并带默认值', () => {
    const request = createRequest({
      id: 'r1',
      tenant: 'tenant-a',
      length: 100,
    });
    assert.equal(request.status, 'pending');
    assert.equal(request.arrivedAt, 0);
    assert.equal(request.deadline, Infinity);
  });

  it('拒绝非法 tenant / length / 时间倒挂', () => {
    assert.throws(
      () => createRequest({ tenant: '', length: 10 }),
      TypeError,
    );
    assert.throws(
      () => createRequest({ tenant: 'a', length: 0 }),
      RangeError,
    );
    assert.throws(
      () =>
        createRequest({
          tenant: 'a',
          length: 10,
          arrivedAt: 50,
          deadline: 10,
        }),
      RangeError,
    );
  });

  it('pending 请求可以取消，scheduled 请求不可取消', () => {
    const request = createRequest({
      id: 'r2',
      tenant: 'tenant-a',
      length: 10,
    });
    assert.equal(cancelRequest(request, 5), true);
    assert.equal(request.status, 'canceled');
    assert.equal(request.canceledAt, 5);

    request.status = 'scheduled';
    assert.equal(cancelRequest(request, 6), false);
    assert.equal(request.status, 'scheduled');
  });
});
