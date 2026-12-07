import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const ALLOWED = new Set([
  'api.hyperliquid.xyz', 'stats-data.hyperliquid.xyz', 'fstream.binance.com',
  'fapi.binance.com', 'stream.binance.com', 'api.binance.com',
  'data-api.binance.vision', 'stream.bybit.com', 'api.bybit.com', 'ws.okx.com',
  'www.okx.com', 'ws-feed.exchange.coinbase.com', 'api.exchange.coinbase.com',
  'ws.bitget.com', 'api.bitget.com', 'www.deribit.com', 'ws.kraken.com', 'api.kraken.com',
  'api-pub.bitfinex.com', 'raw.githubusercontent.com', 'github.com',
]);
const URL_RE = /(?:https?|wss?):\/\/([A-Za-z0-9.-]+)/gi;
const BANNED = ['liquidity' + 'mapper', 'hyper' + 'tracker'];
const root = join(__dirname, '..');
const musicSource = join(root, 'src', 'ui', 'music.ts');
const musicHosts = new Set(['soundcloud.com', 'w.soundcloud.com', 'api.soundcloud.com']);

function walk(p: string): string[] {
  if (statSync(p).isFile()) return [p];
  return readdirSync(p).flatMap((n) => walk(join(p, n)));
}
const files = [...walk(join(root, 'src')), join(root, 'index.html')];

describe('independence', () => {
  it('scans some files', () => expect(files.length).toBeGreaterThan(3));
  it('hosts are allowlisted', () => {
    const bad: string[] = [];
    for (const f of files) {
      for (const m of readFileSync(f, 'utf8').matchAll(URL_RE)) {
        const host = m[1]!.toLowerCase();
        if (!ALLOWED.has(host) && !(f === musicSource && musicHosts.has(host))) bad.push(`${f}: ${host}`);
      }
    }
    expect(bad).toEqual([]);
  });
  it('no banned strings', () => {
    const bad: string[] = [];
    for (const f of files) {
      const t = readFileSync(f, 'utf8').toLowerCase();
      for (const w of BANNED) if (t.includes(w)) bad.push(`${f}: ${w}`);
    }
    expect(bad).toEqual([]);
  });
});
