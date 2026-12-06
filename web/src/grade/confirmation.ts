/** Exact one-sided sign test on pre-aggregated chronological block effects. */
export function signP(blocks: number[], direction: number): number {
  const nonZero = blocks.filter(b => Math.abs(b) > 1e-10);
  const n = nonZero.length, signs = nonZero.filter(b => b * direction > 0).length;
  let mass = 2 ** -n, probability = 0;
  for (let k = 0; k <= n; k++) {
    if (k >= signs) probability += mass;
    mass *= (n - k) / (k + 1);
  }
  return Math.min(1, probability);
}

export function holm(values: number[], alpha = .05): Set<number> {
  const sorted = values.map((p, i) => ({ p, i })).sort((a, b) => a.p - b.p);
  const confirmed = new Set<number>();
  for (const [rank, { p, i }] of sorted.entries()) {
    if (p > alpha / (sorted.length - rank)) break;
    confirmed.add(i);
  }
  return confirmed;
}
