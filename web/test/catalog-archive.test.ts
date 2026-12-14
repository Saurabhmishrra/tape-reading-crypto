import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { binFor } from '../src/book/grid';
import { parseMarketCatalog, rememberMarket, type MarketEntry } from '../src/data/markets';
import { decodeSharedCvd, fetchSharedCvd } from '../src/data/sharedCvd';
import { ArchiveUnavailable, decodeBookMinutes, decodeSharedDepth, fetchBookMinutes, fetchSharedDepth } from '../src/data/sharedDepth';
import { ArchiveMarket } from '../src/server/catalogArchive';
import { router, streams, subscriptions } from '../src/server/catalogFeeds';
import { CatalogStore } from '../src/server/catalogStore';

const T = 1_800_000_000_000;
const feed = (wire: string, units = 1) => ({ wire, units, scale: 1, linear: true });
const market = (coin: string, price = 57.18, usd = 20e6): MarketEntry => ({
  coin, price, oi_usd: usd, oi: { binance_perp: usd },
  feeds: { binance_perp: feed(coin), binance_spot: feed(coin) },
});

describe('catalog archive', () => {
  it('accepts the expanded publication, strictly above $10M, with the old feed still usable', () => {
    const catalog = parseMarketCatalog({ version: 1, generated_ms: T, markets: [market('BTC', 60_000, 50e6)],
      additional_markets: [market('SOL'), market('SMALL', 1, 10e6), market('NEW', 1, 10e6 + 1)] }, T);
    expect(catalog.markets.map(m => m.coin)).toEqual(['BTC', 'SOL', 'NEW']);
  });

  it('rejects same-ticker instruments with different price conventions even in a cached catalog', () => {
    const meta = market('META', 680);
    meta.feeds.coinbase_spot = feed('META');
    const qnt = market('QNT', 115);
    qnt.feeds.okx_perp = feed('QNT');
    qnt.oi.okx_perp = 2e6;
    qnt.oi_usd += 2e6;
    const catalog = parseMarketCatalog({ version: 1, generated_ms: T, markets: [meta, qnt] }, T);
    expect(catalog.markets[0]!.feeds.coinbase_spot).toBeUndefined();
    expect(catalog.markets[1]!.feeds.okx_perp).toBeUndefined();
    expect(catalog.markets[1]!.oi_usd).toBe(20e6);
  });

  it('requests the three series for a selected market and handles an older collector', async () => {
    rememberMarket(market('SOL'));
    const urls: string[] = [];
    const get: typeof fetch = async url => {
      urls.push(String(url));
      return new Response(null, { status: 404 });
    };
    await expect(fetchSharedDepth('SOL', 1, 2, get, 'https://test/')).rejects.toBeInstanceOf(ArchiveUnavailable);
    await expect(fetchBookMinutes('SOL', null, null, get, 'https://test')).rejects.toBeInstanceOf(ArchiveUnavailable);
    expect(await fetchSharedCvd('SOL', get, 'https://test')).toBeNull();
    expect(urls).toEqual(['https://test/SOL?after=1&until=2', 'https://test/SOL?series=book1m', 'https://test/SOL?series=cvd']);
  });

  it('regrids recorded dollar values for both resolutions including fractional origins', () => {
    rememberMarket(market('SOL'));
    const row = [T, 57.14, 2, [120, 60], [0, 80]];
    const payload = { version: 1, market: 'SOL', columns: [[...row, .01]] };
    const [sec] = decodeSharedDepth(payload, 'SOL', T);
    const [min] = decodeBookMinutes({ ...payload, step: 60_000, columns: [[...row, 20, .01]] }, 'SOL', T);
    for (const col of [sec!, min!]) {
      expect(col.bin).toBe(.02);
      expect([...col.bids]).toEqual([180]);
      expect([...col.asks]).toEqual([80]);
    }
    rememberMarket(market('PEPE', .000003));
    const source = binFor('PEPE') * 2;
    const fine = decodeSharedDepth({ version: 1, market: 'PEPE', columns: [
      [T, 1501 * source, 1, [80], [100], source], [T - 1000, 1.5 * source, 1, [4], [3], source],
    ] }, 'PEPE', T);
    expect(fine).toHaveLength(1);
    expect([...fine[0]!.bids]).toEqual([40, 40]);
    expect([...fine[0]!.asks]).toEqual([50, 50]);
  });

  it('routes lot contracts without changing USD and keeps a book for a sole Bitget listing', () => {
    const m = market('PEPE', .000003);
    m.feeds.binance_perp = feed('1000PEPE', 1000);
    const gas = { ...market('NATGAS'), feeds: { bitget_perp: feed('NATGAS') } };
    const groups = [...streams([m, gas], new Set(['binance_perp'])).values()];
    expect(groups.find(g => g.venue === 'bitget_perp')!.routes[0]!.book).toBe(true);
    const trade = router(groups.find(g => g.venue === 'binance_perp' && !g.depthOnly)!);
    const msg = { e: 'aggTrade', T, p: '0.003', q: '10000', m: false, a: 17 };
    expect(trade(JSON.stringify({ ...msg, s: 'SOLUSDT' }))).toEqual([]);
    expect(trade(JSON.stringify({ ...msg, s: '1000PEPEUSDT' }))[0]).toMatchObject({
      kind: 'trade', coin: 'PEPE', side: 'buy', px: .000003, usd: 30,
    });
    const depth = router(groups.find(g => g.depthOnly)!);
    expect(depth(JSON.stringify({ data: { s: '1000PEPEUSDT', e: 'depthUpdate', E: T, u: 2, U: 1,
      b: [['.003', '5']], a: [['.004', '6']] } }))[0]).toMatchObject({
      kind: 'snapshot', coin: 'PEPE', partialBook: true, bids: [[.000003, 5000]], asks: [[.000004, 6000]],
    });
  });

  it('isolates busy depth from trade subscriptions, independent of listing order', () => {
    const markets = ['SOL', 'AAPL', 'TSLA', 'AMD', 'XAU', 'NEAR'].map(coin => ({
      ...market(coin), feeds: { bybit_perp: feed(coin), okx_perp: feed(coin), okx_spot: feed(coin) },
    }));
    const venues = new Set(['bybit_perp', 'okx_perp'] as const);
    const groups = streams(markets, venues);
    expect(groups).toEqual(streams([...markets].reverse(), venues));
    for (const venue of venues) {
      const selected = [...groups.values()].filter(g => g.venue === venue);
      expect(selected.filter(g => g.depthOnly).length).toBeGreaterThan(1);
      for (const depthOnly of [true, false]) {
        const lane = selected.filter(g => g.depthOnly === depthOnly);
        expect(lane.flatMap(g => g.routes.map(r => r.coin)).sort()).toEqual(markets.map(m => m.coin).sort());
        for (const group of lane) {
          expect(group.routes.every(r => r.book === depthOnly)).toBe(true);
          const jobs = JSON.stringify(subscriptions(group));
          expect(/orderbook\.1000\.|"books"/.test(jobs)).toBe(depthOnly);
          expect(/publicTrade\.|"trades"/.test(jobs)).toBe(!depthOnly);
        }
      }
    }
    const spot = [...groups.values()].filter(g => g.venue === 'okx_spot');
    expect(spot.every(g => !g.depthOnly && JSON.stringify(subscriptions(g)).includes('"trades"'))).toBe(true);
  });

  it('restores observed seconds, minutes and deduplicated signed flow after restart, with gaps and expiry', () => {
    const dir = mkdtempSync(join(tmpdir(), 'catalog-'));
    const path = join(dir, 'depth.sqlite3');
    let db = new CatalogStore(path), now = T;
    try {
      rememberMarket(market('SOL'));
      const recorder = new ArchiveMarket('SOL', db, () => now);
      const book = () => recorder.event({ kind: 'snapshot', coin: 'SOL', venue: 'binance_perp', t: now,
        partialBook: true, seq: 1, bids: [[57.18, 100]], asks: [[57.2, 200]] });
      const sample = () => db.sample(now, () => recorder.sample(now));
      book(); sample();
      const print = { kind: 'trade', coin: 'SOL', t: T, id: '1', side: 'buy', usd: 500, px: 57.18, venue: 'binance_perp' } as const;
      recorder.event(print); recorder.event(print);
      recorder.event({ ...print, coin: 'BTC', id: '2' });
      recorder.event({ ...print, venue: 'binance_spot', usd: 120, side: 'sell' });
      for (let i = 1; i <= 12; i++) { now = T + i * 1000; sample(); }
      recorder.disconnect('binance_perp');
      now = T + 13_000; sample();
      now = T + 60_000; book(); sample();
      db.close();
      db = new CatalogStore(path);
      const get = (series: string | null, after = -1, until = now) => JSON.parse(db.payload('SOL', series, after, until, now));
      const cols = decodeSharedDepth(get(null, T, T + 13_000), 'SOL', now);
      expect(cols).toHaveLength(12);
      expect(cols[0]!.bids.reduce((x, y) => x + y)).toBe(5718);
      expect(decodeBookMinutes(get('book1m'), 'SOL', now)[0]).toMatchObject({ t: T, n: 13, bin: .02 });
      db.flow('SOL', T + 45_000, -5, 0, 1, true);
      const flow = decodeSharedCvd(get('cvd'), 'SOL', now).toJSON();
      expect(flow.perp[0]).toBe(500);
      expect(flow.spot[0]).toBe(-120);
      expect(flow.coverage[0]).toBe(65);
      expect(flow.breaks).toContain(T + 45_000);
      expect(JSON.parse(db.payload('OTHER', null, -1, now, now)).columns).toEqual([]);
      now += 24 * 3_600_000;
      db.sample(now, () => {});
      expect(get(null).columns).toEqual([]);
      expect(get('book1m').columns).toEqual([]);
      expect(get('cvd').keys).toEqual([]);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
