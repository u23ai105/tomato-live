const { test } = require('node:test');
const assert = require('node:assert/strict');
const { toPaise, toRupees } = require('../dist/money');

test('rupees convert to exact integer paise including the storage boundary', () => {
  for (const [value, paise] of [[249.99, 24999], ['1.1', 110], [0.29, 29],
    [0.01, 1], [1, 100], ['21474836.47', 2147483647]]) {
    assert.equal(toPaise(value), paise);
    assert.equal(toRupees(paise), Number(value));
  }
});

test('no rounding fractional paise or accepting overflow', () => {
  for (const value of [0, -1, 1.005, '2.000', '21474836.48', NaN, Infinity, '1e2', '']) {
    assert.throws(() => toPaise(value), RangeError);
  }
  assert.throws(() => toRupees(2.5), RangeError);
});
