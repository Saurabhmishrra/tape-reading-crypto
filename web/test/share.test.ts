import { describe, expect, it } from 'vitest';
import { CARD_H, CARD_W, shareLayout } from '../src/ui/lab/share';

describe('shareLayout', () => {
  it('last row stays above the explainer line and the right column fits the card', () => {
    for (const n of [1, 3, 6, 8, 20]) {
      const L = shareLayout(n);
      expect(L.rows).toBeLessThanOrEqual(6);
      expect(L.lastBottom).toBeLessThan(L.explainerY - 10);
      expect(L.explainerY).toBeLessThan(CARD_H);
      expect(L.rightEdge).toBeLessThanOrEqual(CARD_W - 24);
    }
  });
});
