import { it, expect, vi } from 'vitest';
import type { WorkerOut } from '../src/worker/protocol';

it('uses one HL trade subscription for both merged tape prints and individual algorithm fills', async () => {
  const posted: WorkerOut[] = [];
  const sockets: Socket[] = [];
  class Socket {
    onopen?: () => void;
    onmessage?: (e: { data: string }) => void;
    readyState = 1;
    sends: string[] = [];
    constructor(readonly url: string) { sockets.push(this); }
    send(data: string) { this.sends.push(data); }
    close() {}
  }
  vi.useFakeTimers();
  vi.stubGlobal('self', { postMessage: (m: WorkerOut) => posted.push(m) });
  vi.stubGlobal('fetch', async () => Response.json({}, { status: 503 }));
  vi.stubGlobal('WebSocket', Socket);
  const { Market } = await import('../src/worker/engine.worker');
  const market = new Market('BTC');
  try {
    market.start();
    const hl = sockets.filter(s => s.url.includes('hyperliquid'));
    for (const ws of hl) ws.onopen?.();
    const live = hl.filter(ws => ws.sends.some(m => JSON.parse(m).subscription?.type === 'trades'));
    expect(live).toHaveLength(1);
    const data = Array.from({ length: 10 }, (_, i) => ({
      coin: 'BTC', px: '50000', sz: '0.2', side: 'B', time: Date.now(), tid: i + 1,
      hash: '0xA' + Math.floor(i / 2), users: ['buyer', 'seller' + i],
    }));
    live[0]!.onmessage?.({ data: JSON.stringify({ channel: 'trades', data }) });
    await vi.advanceTimersByTimeAsync(2200);
    const tape = posted.flatMap(m => m.kind === 'tape' ? m.items : []);
    expect(tape.map(t => t.usd)).toEqual(new Array(5).fill(20000));
    expect(posted.flatMap(m => m.kind === 'algos' ? m.items : [])).toMatchObject([
      { kind: 'slicing', count: 5, wallet: 'buyer', usd: 100000 },
    ]);
  } finally {
    market.close();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
