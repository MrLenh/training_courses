'use strict';
// Dependency-free A/B statistics.

function normCdf(x) {
  // Abramowitz & Stegun 26.2.17 (abs error < 7.5e-8)
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const d = 0.3989422804014327 * Math.exp((-x * x) / 2);
  const p = d * t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  return x > 0 ? 1 - p : p;
}

function lnGamma(z) {
  const c = [76.18009172947146, -86.50532032941677, 24.01409824083091,
    -1.231739572450155, 0.1208650973866179e-2, -0.5395239384953e-5];
  let y = z, x = z;
  let tmp = x + 5.5;
  tmp -= (x + 0.5) * Math.log(tmp);
  let ser = 1.000000000190015;
  for (let j = 0; j < 6; j++) ser += c[j] / ++y;
  return -tmp + Math.log((2.5066282746310005 * ser) / x);
}

// Regularised upper incomplete gamma Q(a, x) (Numerical Recipes)
function gammaQ(a, x) {
  if (x <= 0) return 1;
  if (x < a + 1) {
    let sum = 1 / a, del = sum, ap = a;
    for (let n = 0; n < 200; n++) {
      ap += 1; del *= x / ap; sum += del;
      if (Math.abs(del) < Math.abs(sum) * 1e-12) break;
    }
    return 1 - sum * Math.exp(-x + a * Math.log(x) - lnGamma(a));
  }
  let b = x + 1 - a, c = 1 / 1e-300, d = 1 / b, h = d;
  for (let i = 1; i < 200; i++) {
    const an = -i * (i - a);
    b += 2;
    d = an * d + b; if (Math.abs(d) < 1e-300) d = 1e-300;
    c = b + an / c; if (Math.abs(c) < 1e-300) c = 1e-300;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < 1e-12) break;
  }
  return Math.exp(-x + a * Math.log(x) - lnGamma(a)) * h;
}

/** Two-sided two-proportion z-test of variant vs control. */
function compareProportions(control, variant) {
  const p1 = control.n ? control.x / control.n : 0;
  const p2 = variant.n ? variant.x / variant.n : 0;
  const res = { rateControl: p1, rateVariant: p2, z: null, pValue: null, uplift: null, ci: null, probBeatsControl: null };
  if (!control.n || !variant.n) return res;

  const pooled = (control.x + variant.x) / (control.n + variant.n);
  const se = Math.sqrt(pooled * (1 - pooled) * (1 / control.n + 1 / variant.n));
  if (se > 0) {
    res.z = (p2 - p1) / se;
    res.pValue = 2 * (1 - normCdf(Math.abs(res.z)));
  } else {
    res.pValue = 1;
  }
  const seU = Math.sqrt((p1 * (1 - p1)) / control.n + (p2 * (1 - p2)) / variant.n);
  res.ci = [p2 - p1 - 1.959964 * seU, p2 - p1 + 1.959964 * seU];
  res.uplift = p1 > 0 ? (p2 - p1) / p1 : null;

  // Bayesian P(variant > control), Beta(1+x, 1+n-x) posteriors, normal approximation.
  const post = (g) => {
    const a = 1 + g.x, b = 1 + g.n - g.x;
    return { mean: a / (a + b), v: (a * b) / ((a + b) ** 2 * (a + b + 1)) };
  };
  const A = post(control), B = post(variant);
  res.probBeatsControl = normCdf((B.mean - A.mean) / Math.sqrt(A.v + B.v));
  return res;
}

/** Visitors needed per variant to detect a relative lift (alpha .05 two-sided, power .8). */
function sampleSizePerVariant(baseline, relativeMde = 0.1) {
  const p1 = baseline, p2 = baseline * (1 + relativeMde);
  if (!(p1 > 0) || p2 >= 1) return null;
  const pbar = (p1 + p2) / 2;
  const za = 1.959964, zb = 0.841621;
  const num = za * Math.sqrt(2 * pbar * (1 - pbar)) + zb * Math.sqrt(p1 * (1 - p1) + p2 * (1 - p2));
  return Math.ceil((num * num) / ((p2 - p1) ** 2));
}

/** Sample-ratio-mismatch check: chi-square of visitor counts vs expected weights. */
function sampleRatioMismatch(counts, weights) {
  const total = counts.reduce((a, b) => a + b, 0);
  const wsum = weights.reduce((a, b) => a + b, 0);
  if (counts.length < 2 || total < 100) return { chi2: null, pValue: null, mismatch: false };
  let chi2 = 0;
  counts.forEach((c, i) => {
    const e = (total * weights[i]) / wsum;
    chi2 += ((c - e) ** 2) / e;
  });
  const df = counts.length - 1;
  const pValue = gammaQ(df / 2, chi2 / 2);
  return { chi2, pValue, mismatch: pValue < 0.001 };
}

module.exports = { normCdf, gammaQ, compareProportions, sampleSizePerVariant, sampleRatioMismatch };
