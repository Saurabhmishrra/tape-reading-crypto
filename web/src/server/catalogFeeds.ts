import NodeWebSocket from 'ws';
import { VENUES } from '../config';
import type { FeedMarket, MarketEntry } from '../data/markets';
import * as binance from '../feeds/binance';
import * as bybit from '../feeds/bybit';
import * as bitget from '../feeds/bitget';
import * as okx from '../feeds/okx';
import * as hl from '../feeds/hyperliquid';
import * as deribit from '../feeds/deribit';
import * as kraken from '../feeds/kraken';
import * as coinbase from '../feeds/coinbase';
import * as bitfinex from '../feeds/bitfinex';
import { ReconnectingSocket } from '../feeds/socket';
import { normalizeEvent } from '../feeds/normalize';
import { decode, type FeedEvent } from '../feeds/types';
import type { VenueId } from '../types';

export type Route = FeedMarket & { coin: string; book: boolean };
type Stream = { venue: VenueId; routes: Route[]; depthOnly: boolean };
type Sink = { event(e: FeedEvent): boolean; disconnect(coin: string, venue: VenueId): void };

const urls: Record<VenueId, string> = {
  binance_perp: 'wss://fstream.binance.com/market/stream',
  binance_spot: 'wss://stream.binance.com:9443/stream',
  bybit_perp: bybit.urls(), bybit_spot: bybit.urls('bybit_spot'),
  bitget_perp: bitget.urls(), deribit_perp: deribit.urls(), hyperliquid_perp: hl.urls(),
  okx_perp: okx.urls(), okx_spot: okx.urls(), kraken_spot: kraken.urls(),
  bitfinex_spot: bitfinex.urls(), coinbase_spot: coinbase.urls(),
};

/** Stable partitions keep a new listing or rank change from resetting the entire exchange. */
export function streams(markets: MarketEntry[], venues: ReadonlySet<VenueId>) {
  const groups = new Map<string, Stream>();
  for (const m of markets) {
    // Mix the upper bits too. Many short exchange symbols share the same low two bits.
    let hash = 2166136261;
    for (const ch of m.coin) hash = Math.imul(hash ^ ch.charCodeAt(0), 16777619);
    hash = (hash ^ (hash >>> 16)) >>> 0;
    const perps = VENUES.filter(v => v.kind === 'perp' && m.feeds[v.id]);
    const fallback = perps.some(v => venues.has(v.id)) ? undefined : perps[0]?.id;
    for (const { id: venue, kind } of VENUES) {
      const spec = m.feeds[venue];
      if (!spec) continue;
      const book = kind === 'perp' && (venues.has(venue) || venue === fallback);
      // High-volume books get smaller partitions. A book resync must not reset the trade tape.
      const split = venue === 'binance_perp' || venue === 'bybit_perp' || venue === 'okx_perp';
      for (const depthOnly of split && book ? [false, true] : [false]) {
        const shards = venue === 'hyperliquid_perp' ? 1 : depthOnly || venue === 'bitfinex_spot' ? 8 : 4;
        const key = venue + '/' + hash % shards + (depthOnly ? '/depth' : '');
        const group = groups.get(key) ?? { venue, depthOnly, routes: [] };
        group.routes.push({ ...spec, coin: m.coin, book: split ? depthOnly : book });
        groups.set(key, group);
      }
    }
  }
  for (const group of groups.values()) group.routes.sort((a, b) => a.coin.localeCompare(b.coin));
  return groups;
}

export function subscriptions({ venue, routes, depthOnly }: Stream) {
  const names = routes.map(r => r.wire);
  switch (venue) {
    case 'binance_perp': case 'binance_spot':
      return [{ method: 'SUBSCRIBE', id: 1, params: names.map(w => w.toLowerCase() + 'usdt@' + (depthOnly ? 'depth20@500ms' : 'aggTrade')) }];
    case 'bybit_perp': case 'bybit_spot': {
      const args = names.map(w => (depthOnly ? 'orderbook.1000.' : 'publicTrade.') + w + 'USDT');
      const jobs = [];
      for (let i = 0; i < args.length; i += 10) jobs.push({ op: 'subscribe', args: args.slice(i, i + 10) });
      return jobs;
    }
    case 'okx_perp': case 'okx_spot':
      return [{ op: 'subscribe', args: names.map(w => ({ channel: depthOnly ? 'books' : 'trades',
        instId: w + (venue === 'okx_perp' ? '-USDT-SWAP' : '-USDT') })) }];
    case 'bitget_perp':
      return [{ op: 'subscribe', args: routes.flatMap(r => (r.book ? ['books', 'trade'] : ['trade'])
        .map(channel => ({ channel, instId: r.wire + 'USDT', instType: 'USDT-FUTURES' }))) }];
    case 'hyperliquid_perp':
      return routes.flatMap(r => [{ method: 'subscribe', subscription: { type: 'trades', coin: r.wire } },
        ...(r.book ? [{ method: 'subscribe', subscription: { type: 'l2Book', coin: r.wire, nSigFigs: hl.nSigFigsFor(r.coin) } }] : [])]);
    case 'deribit_perp':
      return [{ jsonrpc: '2.0', id: 1, method: 'public/set_heartbeat', params: { interval: 30 } },
        { jsonrpc: '2.0', id: 2, method: 'public/subscribe', params: { channels: routes.flatMap(r =>
          (r.book ? ['trades', 'book'] : ['trades']).map(ch => ch + '.' + r.wire + '-PERPETUAL.100ms')) } }];
    case 'coinbase_spot':
      return [{ type: 'subscribe', channels: ['matches', 'heartbeat'], product_ids: names.map(w => w + '-USD') }];
    case 'kraken_spot':
      return [{ method: 'subscribe', params: { channel: 'trade', symbol: names.map(w => w + '/USD'), snapshot: false } }];
    case 'bitfinex_spot':
      return names.map(w => ({ event: 'subscribe', channel: 'trades', symbol: 't' + w + (w.length > 3 ? ':' : '') + 'USD' }));
  }
}

/** Route only subscribed instruments, then use the live adapter for side, size, contract and lot conversion. */
export function router({ venue, routes, depthOnly }: Stream) {
  const byWire = new Map(routes.map(r => [r.wire, r]));
  const session = bitfinex.session(), channels = new Map<number, string>();
  return (raw: string): FeedEvent[] => {
    const m = venue === 'bitfinex_spot' && raw.startsWith('[') ? null : decode(raw);
    let wire: string | undefined;
    switch (venue) {
      case 'binance_perp': case 'binance_spot': wire = (m?.data ?? m)?.s?.slice(0, -4); break;
      case 'bybit_perp': case 'bybit_spot': wire = m?.topic?.split('.').at(-1)?.slice(0, -4); break;
      case 'okx_perp': case 'okx_spot': wire = m?.arg?.instId?.split('-')[0]; break;
      case 'bitget_perp': wire = m?.arg?.instId?.slice(0, -4); break;
      case 'deribit_perp': wire = m?.params?.channel?.split('.')[1]?.split('-')[0]; break;
      case 'hyperliquid_perp': wire = m?.data?.coin ?? m?.data?.[0]?.coin; break;
      case 'coinbase_spot': wire = m?.product_id?.split('-')[0]; break;
      case 'kraken_spot': {
        if (m?.channel !== 'trade' || !Array.isArray(m.data)) return [];
        const symbols = new Set<string>(m.data.map(d => d.symbol?.split('/')[0]));
        return [...symbols].flatMap(w => {
          const r = byWire.get(w);
          return r ? kraken.parse(raw, { coin: w }).map(e => normalizeEvent(e, r.coin, r.units)) : [];
        });
      }
      case 'bitfinex_spot': {
        if (m?.event === 'subscribed' && m.channel === 'trades') {
          wire = m.symbol?.slice(1, -3).replace(/:$/, '');
          if (wire && byWire.has(wire)) channels.set(m.chanId, wire);
        } else if (raw.startsWith('[')) wire = channels.get(Number(raw.slice(1, raw.indexOf(','))));
        break;
      }
    }
    const r = wire && byWire.get(wire);
    if (!r) return [];
    const coin = r.wire;
    let events: FeedEvent[];
    switch (venue) {
      case 'binance_perp': case 'binance_spot':
        events = binance.parse(m, { coin, venue });
        // Partial-depth frames replace both sides. Never apply them as deltas to an old top 20.
        if (depthOnly) events = events.flatMap(e => e.kind === 'delta' ? [{ ...e, kind: 'snapshot', partialBook: true }] : []);
        break;
      case 'bybit_perp': case 'bybit_spot': events = bybit.parse(m, { coin, venue }); break;
      case 'okx_perp': case 'okx_spot': events = okx.parse(m, { coin, venue, scale: r.scale }); break;
      case 'bitget_perp': events = bitget.parse(m, { coin }); break;
      case 'hyperliquid_perp': events = hl.parse(m, { coin, precision: m?.channel === 'l2Book' ? 'rounded' : 'native' }); break;
      case 'deribit_perp': events = deribit.parse(m, { coin, linear: r.linear }); break;
      case 'coinbase_spot': events = coinbase.parse(m, { coin }); break;
      case 'bitfinex_spot': events = bitfinex.parse(raw, { coin, session }); break;
    }
    return events.filter(e => e.kind === 'trade' ? !depthOnly : r.book && e.kind !== 'liquidation')
      .map(e => normalizeEvent(e, r.coin, r.units));
  };
}

// Thousands of depth frames per second can queue behind asynchronous per-frame
// decompression on a single core. Only the catalog uses this server-side client.
function createSocket(address: string) {
  return new NodeWebSocket(address, { perMessageDeflate: false, handshakeTimeout: 15_000 }) as unknown as WebSocket;
}

function openStream(group: Stream, sink: Sink) {
  const { venue, depthOnly, routes } = group;
  const ping = venue.startsWith('bybit_') ? () => '{"op":"ping"}'
    : venue.startsWith('okx_') || venue === 'bitget_perp' ? () => 'ping'
    : venue === 'hyperliquid_perp' || venue === 'kraken_spot' ? kraken.ping : undefined;
  const url = venue === 'binance_perp' && depthOnly ? 'wss://fstream.binance.com/public/stream' : urls[venue];
  let read = router(group), last = Date.now(), lastWarning = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const socket: ReconnectingSocket = new ReconnectingSocket(url, {
    ping, pingMs: 20_000, backoffMs: [3000, 60_000],
    onOpen(ws) {
      last = Date.now();
      read = router(group);
      const jobs = subscriptions(group);
      const next = () => {
        if (ws.readyState !== 1) return;
        ws.send(JSON.stringify(jobs.shift()));
        if (jobs.length) timer = setTimeout(next, venue === 'hyperliquid_perp' ? 75 : 250);
      };
      next();
    },
    onStatus(state) {
      if (state !== 'down') return;
      clearTimeout(timer);
      for (const r of routes) if (r.book) sink.disconnect(r.coin, venue);
    },
    onMessage(raw) {
      last = Date.now();
      if (venue === 'deribit_perp') {
        const reply = deribit.reply(raw);
        if (reply) socket.send(reply);
      }
      if (venue === 'bitfinex_spot' && bitfinex.wantsReconnect(raw)) return socket.reconnect();
      try {
        for (const e of read(raw)) if (sink.event(e)) {
          if (last - lastWarning > 60_000) {
            console.warn('Resyncing archive book', venue, e.coin, 'age ms', last - e.t);
            lastWarning = last;
          }
          return socket.reconnect();
        }
      } catch (err) {
        console.error('Invalid archive frame', venue, err);
        socket.reconnect();
      }
    },
  }, createSocket);
  const watch = setInterval(() => {
    if (socket.status === 'up' && Date.now() - last > 90_000) socket.reconnect();
  }, 30_000);
  return () => { clearInterval(watch); socket.close(); };
}

export class CatalogFeeds {
  private open = new Map<string, { key: string; close: () => void }>();
  constructor(private sink: Sink, private venues: ReadonlySet<VenueId>) {}

  update(markets: MarketEntry[]) {
    const next = streams(markets, this.venues);
    for (const [id, current] of this.open) {
      if (JSON.stringify(next.get(id)?.routes) === current.key) continue;
      current.close();
      this.open.delete(id);
    }
    // Space handshakes to the same host and avoid decoding all the initial snapshots at once.
    const delays = new Map<string, number>();
    for (const [id, group] of next) {
      if (this.open.has(id)) continue;
      const host = new URL(urls[group.venue]).host;
      const delay = delays.get(host) ?? 0;
      delays.set(host, delay + (host === new URL(urls.okx_perp).host ? 400 : 150));
      let stop: (() => void) | undefined;
      const timer = setTimeout(() => { stop = openStream(group, this.sink); }, delay);
      this.open.set(id, { key: JSON.stringify(group.routes), close() { clearTimeout(timer); stop?.(); } });
    }
  }
  close() { this.update([]); }
}
