import { describe, expect, it } from 'vitest';
import { synthetic } from '../src/dev/synthetic';

describe('synthetic', () => {
  it('is deterministic', () => {
    expect(synthetic(1)).toEqual(synthetic(1));
  });
  it('differs by seed and covers every level type', () => {
    expect(synthetic(2).candles).not.toEqual(synthetic(1).candles);
    const types = new Set(synthetic(1).levels.map((l) => l.type));
    expect(types.size).toBe(8);
  });
});
