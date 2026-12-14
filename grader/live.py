"""Serve complete BTC/ETH grade publications and grade each newly closed minute."""
import argparse
from concurrent.futures import ThreadPoolExecutor
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import json
import logging
import os
from pathlib import Path
import re
import shutil
from threading import Thread
import time
from urllib.parse import urlsplit

from . import config as cfg, store
from .health import assess
from .hlapi import InfoClient, REQUEST_TIMEOUT, stream_leaderboard
from .registry import Registry
from .run import run
from .tracker import Tracker, TradeStream


class PublicHandler(SimpleHTTPRequestHandler):
    def send_head(self):
        path = urlsplit(self.path).path
        if path != "/bundle.json" and not re.fullmatch(r"/episodes/[0-9]{4}-[0-9]{2}-[0-9]{2}\.jsonl\.gz", path):
            self.send_error(404)
            return None
        return super().send_head()

    def end_headers(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Cache-Control", "no-cache")
        super().end_headers()


class LiveSeed:
    """Refresh the daily leaderboard without blocking the next candle."""
    def __init__(self, pool):
        self.pool = pool
        self.pending = None
        self.retry_at = 0.0

    def __call__(self):
        if self.pending is None and time.monotonic() >= self.retry_at:
            self.pending = self.pool.submit(stream_leaderboard)
        if self.pending is not None and self.pending.done():
            future, self.pending = self.pending, None
            self.retry_at = time.monotonic() + 300
            return future.result()
        return None


def publish_minute(root, now_ms, run_grade):
    current = root / "current"
    active = current.readlink()
    if str(active) not in ("a", "b"):
        raise ValueError("expected current to point to seeded slot a or b")
    previous = json.loads((current / "bundle.json").read_bytes())
    old_watermark = previous["meta"]["watermark_ms"]
    if old_watermark >= now_ms // 60_000 * 60_000 - 60_000:
        return None
    # Each cycle starts from the last successful state. store.save replaces files atomically,
    # so hard-linked inputs remain intact even when the process is killed mid-write.
    stage = root / ("b" if str(active) == "a" else "a")
    if stage.exists():
        shutil.rmtree(stage)
    shutil.copytree(current, stage, copy_function=os.link)
    meta = run_grade(stage, now_ms, 55, live=True)
    bundle = json.loads((stage / "bundle.json").read_bytes())
    if bundle["run_ms"] != now_ms:
        raise ValueError(f"incomplete grader run (weight={meta['weight_used']}): {meta['errors'][-2:]}")
    health = assess(bundle, int(time.time() * 1000))
    if health["status"] != "ok" or meta["watermark_ms"] <= old_watermark:
        raise ValueError("closed-candle watermark did not advance to a fresh minute")
    pointer = root / ".next"
    pointer.unlink(missing_ok=True)
    pointer.symlink_to(stage.name)
    os.replace(pointer, current)
    return meta


def extra_order_checks(client, tracker):
    """Spend only spare grade weight after publication. Leave the tracker position budget intact."""
    # A warm run uses 62 weight. The rolling limiter also counts retries and
    # any requests still in the window from the previous minute.
    remaining = min(6, (client.limit - client.weight_used) // cfg.ORDER_WEIGHT)
    client.deadline = min(client.deadline, client.clock() + 15)
    # Let InfoClient expire reservations or wait for capacity within this
    # deadline. A snapshot of total at the minute boundary can include the
    # previous batch for a few more milliseconds.
    for _ in range(remaining):
        if client.clock() + REQUEST_TIMEOUT > client.deadline:
            break
        if not tracker.step(extra_client=client):
            break


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, required=True)
    parser.add_argument("--port", type=int, default=8094)
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(message)s")
    root = args.root.resolve()
    # Refuse an empty seed. A restart must keep historical episodes and grading state.
    for key in store.STATE:
        if not (root / "current" / "state" / f"{key}.json.gz").is_file():
            parser.error(f"missing seeded state file: {key}")
    with store.writer_lock(root / "live"), ThreadPoolExecutor(max_workers=1) as pool, ThreadingHTTPServer(("", args.port), partial(
            PublicHandler, directory=str(root / "current"))) as server:
        Thread(target=server.serve_forever, daemon=True).start()
        # The bot on this IP shares Hyperliquid's per-IP limit: grade run 200/min plus tracker 250/min = 450/min.
        client = InfoClient(weight_per_min=cfg.GRADE_WEIGHT)
        client.closed_cache = {}
        stream = TradeStream().start()
        tracker = Tracker()
        tracker.sync(Registry(store._read_json(root / "current" / "state" / "registry.json.gz", {}, compressed=True)),
                     {}, int(time.time() * 1000))
        tracker.start()
        grade = partial(run, client=client, seed=LiveSeed(pool), tracker=tracker, stream=stream)
        while True:
            try:
                # Keep the rolling limiter across ticks, while counting request weight per run.
                client.weight_used = 0
                meta = publish_minute(root, int(time.time() * 1000), grade)
                if meta:
                    logging.info("published run=%d watermark=%d candles=%d wallets=%d orders=%d",
                                 meta["run_started_ms"], meta["watermark_ms"], meta["candles_processed"],
                                 meta["wallets_polled"], meta["orders_polled"])
                    extra_order_checks(client, tracker)
                    logging.info("weight grade=%d tracker_last_60s=%d tracker=%s reconnects=%d", client.weight_used,
                                 tracker.client.total, tracker.stats(), stream.reconnects)
            except Exception:
                logging.exception("grade cycle failed")
            # Allow the exchange to finalize the candle, and skip missed ticks after overruns.
            time.sleep((3 - time.time()) % 60)


if __name__ == "__main__":
    main()
