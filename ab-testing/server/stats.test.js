'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { normCdf, compareProportions, sampleSizePerVariant, sampleRatioMismatch } = require('./stats');

const close = (a, b, eps) => assert.ok(Math.abs(a - b) <= eps, `${a} not within ${eps} of ${b}`);

test('normCdf known values', () => {
  close(normCdf(0), 0.5, 1e-7);
  close(normCdf(1.959964), 0.975, 1e-5);
  close(normCdf(-1), 0.158655, 1e-5);
});

test('compareProportions: clear winner is significant', () => {
  // 10% vs 12% on 5000 visitors each => z ~ 3.2
  const r = compareProportions({ n: 5000, x: 500 }, { n: 5000, x: 600 });
  close(r.uplift, 0.2, 1e-9);
  assert.ok(r.pValue < 0.01);
  assert.ok(r.probBeatsControl > 0.99);
  assert.ok(r.ci[0] > 0);
});

test('compareProportions: identical rates are not significant', () => {
  const r = compareProportions({ n: 1000, x: 100 }, { n: 1000, x: 100 });
  close(r.pValue, 1, 1e-6);
  close(r.probBeatsControl, 0.5, 1e-6);
});

test('compareProportions: handles empty groups and zero conversions', () => {
  const empty = compareProportions({ n: 0, x: 0 }, { n: 0, x: 0 });
  assert.equal(empty.pValue, null);
  const zero = compareProportions({ n: 100, x: 0 }, { n: 100, x: 0 });
  assert.equal(zero.pValue, 1);
  assert.equal(zero.uplift, null);
});

test('sampleSizePerVariant: textbook value', () => {
  // baseline 5%, +10% relative (5% -> 5.5%): ~31,200 per arm
  const n = sampleSizePerVariant(0.05, 0.1);
  assert.ok(n > 30000 && n < 33000, `got ${n}`);
  assert.equal(sampleSizePerVariant(0), null);
});

test('sampleRatioMismatch flags a skewed 50/50 split only', () => {
  assert.equal(sampleRatioMismatch([5000, 5030], [1, 1]).mismatch, false);
  assert.equal(sampleRatioMismatch([5000, 5600], [1, 1]).mismatch, true);
  // chi2 for df=1 at 3.841 should give p ~ 0.05
  const r = sampleRatioMismatch([1000, 1000 + 2 * Math.round(Math.sqrt(3.841 * 2000) / 2)], [1, 1]);
  assert.ok(r.pValue > 0.03 && r.pValue < 0.08, `p=${r.pValue}`);
});
