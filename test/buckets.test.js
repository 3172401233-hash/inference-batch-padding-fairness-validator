import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { lengthBucket } from '../src/buckets.js';

describe('lengthBucket 长度分桶', () => {
  it('按 2 的幂对齐序列长度', () => {
    assert.equal(lengthBucket(1), 1);
    assert.equal(lengthBucket(2), 2);
    assert.equal(lengthBucket(3), 4);
    assert.equal(lengthBucket(5), 8);
    assert.equal(lengthBucket(1024), 1024);
    assert.equal(lengthBucket(1025), 2048);
  });

  it('支持固定宽度桶', () => {
    const options = { bucketSize: 64 };
    assert.equal(lengthBucket(1, options), 64);
    assert.equal(lengthBucket(64, options), 64);
    assert.equal(lengthBucket(65, options), 128);
  });

  it('桶边界不超过 maxSequenceLength', () => {
    assert.equal(
      lengthBucket(3000, { maxSequenceLength: 4096 }),
      4096,
    );
    assert.throws(
      () => lengthBucket(5000, { maxSequenceLength: 4096 }),
      RangeError,
    );
  });

  it('拒绝非法长度', () => {
    assert.throws(() => lengthBucket(0), RangeError);
    assert.throws(() => lengthBucket(-3), RangeError);
    assert.throws(() => lengthBucket(1.5), RangeError);
  });
});
