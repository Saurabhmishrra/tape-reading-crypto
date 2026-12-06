export class ColumnScheduler {
  private last: number | null = null;
  constructor(private intervalMs = 1000) {}

  tick(now: number): 'emit' | 'skip' | { gap: [from: number, to: number] } {
    const t = Math.floor(now / this.intervalMs) * this.intervalMs;
    const previous = this.last;
    if (previous !== null && t <= previous) return 'skip';
    this.last = t;
    return previous !== null && t - previous > 5000 ? { gap: [previous + this.intervalMs, t] } : 'emit';
  }
}
