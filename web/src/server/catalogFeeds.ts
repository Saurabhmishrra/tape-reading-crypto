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
    const perps = VENUES.filter(v => v.kind === 'perp' && m.feeds[v.id]);
    const fallback = perps.some(v => venues.has(v.id)) ? undefined : perps[0]?.id;
    for (const { id: venue, kind } of VENUES) {
      const spec = m.feeds[venue];
      if (!spec) continue;
      const book = kind === 'perp' && (venues.has(venue) || venue === fallback);
      let hash = 0;
      for (const ch of m.coin) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
      const shards = venue === 'hyperliquid_perp' ? 1 : venue === 'bitfinex_spot' ? 8 : 4;
      for (const depthOnly of venue === 'binance_perp' && book ? [false, true] : [false]) {
        const key = venue + '/' + hash % shards + (depthOnly ? '/depth' : '');
        const group = groups.get(key) ?? { venue, depthOnly, routes: [] };
        group.routes.push({ ...spec, coin: m.coin, book: venue === 'binance_perp' ? depthOnly : book });
        groups.set(key, group);
      }
    }
  }
  for (const group of groups.values()) group.routes.sort((a, b) => a.coin.localeCompare(b.coin));
  return groups;
}

function subscriptions({ venue, routes, depthOnly }: Stream) {
  const names = routes.map(r => r.wire);
  switch (venue) {
    case 'binance_perp': case 'binance_spot':
      return [{ method: 'SUBSCRIBE', id: 1, params: names.map(w => w.toLowerCase() + 'usdt@' + (depthOnly ? 'depth20@500ms' : 'aggTrade')) }];
    case 'bybit_perp': case 'bybit_spot': {
      const args = routes.flatMap(r => ['publicTrade.' + r.wire + 'USDT', ...(r.book ? ['orderbook.1000.' + r.wire + 'USDT'] : [])]);
      const jobs = [];
      for (let i = 0; i < args.length; i += 10) jobs.push({ op: 'subscribe', args: args.slice(i, i + 10) });
      return jobs;
    }
    case 'okx_perp': case 'okx_spot':
      return [{ op: 'subscribe', args: routes.flatMap(r => (r.book ? ['books', 'trades'] : ['trades'])
        .map(channel => ({ channel, instId: r.wire + (venue === 'okx_perp' ? '-USDT-SWAP' : '-USDT') }))) }];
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
    const m = decode(raw);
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
      case 'deribit_perp': events = deribit.parse(raw, { coin, linear: r.linear }); break;
      case 'coinbase_spot': events = coinbase.parse(raw, { coin }); break;
      case 'bitfinex_spot': events = bitfinex.parse(raw, { coin, session }); break;
    }
    return events.filter(e => e.kind === 'trade' ? !depthOnly : r.book && e.kind !== 'liquidation')
      .map(e => normalizeEvent(e, r.coin, r.units));
  };
}

function openStream(group: Stream, sink: Sink) {
  const { venue, depthOnly, routes } = group;
  const ping = venue.startsWith('bybit_') ? () => '{"op":"ping"}'
    : venue.startsWith('okx_') || venue === 'bitget_perp' ? () => 'ping'
    : venue === 'hyperliquid_perp' || venue === 'kraken_spot' ? kraken.ping : undefined;
  const url = depthOnly ? 'wss://fstream.binance.com/public/stream' : urls[venue];
  let read = router(group), last = Date.now();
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
        for (const e of read(raw)) if (sink.event(e)) return socket.reconnect();
      } catch (err) {
        console.error('Invalid archive frame', venue, err);
        socket.reconnect();
      }
    },
  });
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
    for (const [id, group] of next) {
      if (!this.open.has(id)) this.open.set(id, { key: JSON.stringify(group.routes), close: openStream(group, this.sink) });
    }
  }
  close() { this.update([]); }
}
