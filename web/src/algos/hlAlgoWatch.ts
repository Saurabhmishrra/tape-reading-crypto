import { AlgoWatch, hlFills, type Algo } from '../engine/algos';
import { ReconnectingSocket } from '../feeds/socket';
import type { Coin } from '../types';

const URL = 'wss://api.hyperliquid.xyz/ws';

/** Main-thread runner: one Hyperliquid trades subscription feeding an AlgoWatch. */
export class HlAlgoWatch {
  private readonly watch: AlgoWatch;
  private socket: ReconnectingSocket | null = null;
  private wire: string | null = null;
  private units = 1;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(coin: Coin, private readonly onAlgos: (items: Algo[]) => void) {
    this.watch = new AlgoWatch(coin);
    this.timer = setInterval(() => {
      const items = this.watch.flush(Date.now());
      if (items.length) this.onAlgos(items);
    }, 2000);
  }

  private sub(type: 'subscribe' | 'unsubscribe', wire: string) {
    this.socket?.send(JSON.stringify({ method: type, subscription: { type: 'trades', coin: wire } }));
  }

  /** Switches coin: resets the watch and resubscribes. A null wire pauses it (no Hyperliquid listing). */
  setCoin(coin: Coin, wire: string | null, units = 1) {
    if (this.wire) this.sub('unsubscribe', this.wire);
    this.watch.reset(coin);
    this.wire = wire;
    this.units = units;
    if (!wire) { this.socket?.close(); this.socket = null; return; }
    if (!this.socket) this.open();
    else this.sub('subscribe', wire);
  }

  private open() {
    this.socket = new ReconnectingSocket(URL, {
      onOpen: () => { if (this.wire) this.sub('subscribe', this.wire); },
      onMessage: data => {
        if (!this.wire) return;
        const fills = hlFills(data, this.wire, this.units);
        if (fills.length) this.watch.add(fills);
      },
      pingMs: 30_000,
      ping: () => '{"method":"ping"}',
    });
  }

  destroy() {
    clearInterval(this.timer);
    this.timer = undefined;
    this.socket?.close();
    this.socket = null;
    this.wire = null;
  }
}
