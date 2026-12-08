interface SocketOptions {
  onOpen?(socket: WebSocket): void;
  onMessage(data: string): void;
  onStatus?(state: ReconnectingSocket['status']): void;
  pingMs?: number;
  ping?: () => string;
  backoffMs?: [number, number];
  maxAgeMs?: number;
}

export class ReconnectingSocket {
  status: 'connecting' | 'up' | 'down' = 'connecting';
  private ws: WebSocket | null = null;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private heartbeat: ReturnType<typeof setInterval> | undefined;
  private lifetime: ReturnType<typeof setTimeout> | undefined;
  private closed = false;
  private delay: number;

  constructor(private url: string, private opts: SocketOptions, private create = (url: string) => new WebSocket(url)) {
    this.delay = opts.backoffMs?.[0] ?? 1000;
    this.connect();
  }

  close() {
    this.closed = true;
    clearTimeout(this.retry);
    this.clearTimers();
    this.ws?.close();
    this.ws = null;
    this.update('down');
  }

  /** Sends on the open connection; a message while it is down is dropped. */
  send(data: string) {
    if (this.ws?.readyState === 1) this.ws.send(data);
  }

  reconnect() {
    if (!this.closed) this.ws?.close();
  }

  private update(status: ReconnectingSocket['status']) {
    this.status = status;
    this.opts.onStatus?.(status);
  }

  private clearTimers() {
    clearInterval(this.heartbeat);
    clearTimeout(this.lifetime);
  }

  private schedule() {
    this.update('down');
    if (this.closed) return;
    this.retry = setTimeout(() => this.connect(), this.delay);
    this.delay = Math.min(this.opts.backoffMs?.[1] ?? 30_000, this.delay * 2);
  }

  private connect() {
    if (this.closed) return;
    this.update('connecting');
    let ws: WebSocket;
    try {
      ws = this.create(this.url);
    } catch {
      this.schedule();
      return;
    }
    this.ws = ws;
    ws.onopen = () => {
      if (this.closed || this.ws !== ws) return;
      this.update('up');
      this.opts.onOpen?.(ws);
      const { ping, pingMs, maxAgeMs } = this.opts;
      if (ping && pingMs) this.heartbeat = setInterval(() => {
        if (ws.readyState === 1) ws.send(ping());
      }, pingMs);
      if (maxAgeMs) this.lifetime = setTimeout(() => ws.close(), maxAgeMs);
    };
    ws.onmessage = e => {
      if (this.closed || this.ws !== ws || typeof e.data !== 'string') return;
      this.delay = this.opts.backoffMs?.[0] ?? 1000;
      this.opts.onMessage(e.data);
    };
    const disconnected = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.clearTimers();
      this.schedule();
    };
    ws.onclose = disconnected;
    ws.onerror = () => {
      if (this.ws !== ws) return;
      disconnected();
      // A failed opening handshake is already being closed. Undici can emit another error synchronously from close().
      if (ws.readyState === 1) ws.close();
    };
  }
}
