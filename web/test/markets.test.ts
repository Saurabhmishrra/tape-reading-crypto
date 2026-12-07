import { describe, expect, it } from 'vitest';
import { parseMarketCatalog, rememberMarket } from '../src/data/markets';
import { binFor } from '../src/book/grid';

const now = 1_800_000_000_000;
const pepe = {
  coin: 'PEPE', price: .000004, oi_usd: 61_000_000,
  oi: { binance_perp: 31_000_000, hyperliquid_perp: 30_000_000 },
  feeds: {
    binance_perp: { wire: '1000PEPE', units: 1000, scale: 1, linear: false },
    hyperliquid_perp: { wire: 'kPEPE', units: 1000, scale: 1, linear: false },
  },
};

describe('perpetual market catalog', () => {
  it('requires a real USD total from tracked perpetuals and sizes low-priced assets', () => {
    const valid = parseMarketCatalog({ version: 1, generated_ms: now, markets: [pepe,
      { ...pepe, coin: 'LOW', oi_usd: 49_000_000 },
      { ...pepe, coin: 'MISMATCH', oi_usd: 150_000_000 },
      { ...pepe, coin: 'NOFEED', feeds: {} },
    ] }, now);
    expect(valid.markets.map(({ coin }) => coin)).toEqual(['PEPE']);
    expect(valid.markets[0]?.feeds.binance_perp?.wire).toBe('1000PEPE');
    rememberMarket(valid.markets[0]!);
    expect(binFor('PEPE')).toBeGreaterThan(0);
    expect(binFor('PEPE')).toBeLessThan(.000004);
    expect(binFor('BTC')).toBe(10);
    expect(binFor('ETH')).toBe(.5);
  });
});
