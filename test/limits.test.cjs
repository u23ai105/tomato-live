const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Buckets } = require('../dist/limits');
const { travelSeconds } = require('../dist/tracking/snapshot');

test('bucket refill, isolation, memory ceiling and idle replacement', () => {
  const buckets = new Buckets(2);
  assert.equal(buckets.consume('a',1,1,0),0);
  assert.equal(buckets.consume('a',1,1,150),1);
  assert.equal(buckets.consume('a',1,1,999),1);
  assert.equal(buckets.consume('a',1,1,1000),0);
  assert.equal(buckets.consume('b',1,1,1000),0);
  assert.equal(buckets.consume('c',1,1,1001),1);
  assert.equal(buckets.consume('c',1,1,121001),0);
});

test('ETA accounts for service and falls back on implausible speeds', () => {
  assert.equal(travelSeconds(3000,null,120),870);
  assert.equal(travelSeconds(2000,5,0),500);
  assert.equal(travelSeconds(2000,0,0),500);
  assert.equal(travelSeconds(2000,1000,0),500);
  assert.equal(travelSeconds(2000,10,0),250);
});
