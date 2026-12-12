import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
ALLOWED = {
    "api.hyperliquid.xyz", "stats-data.hyperliquid.xyz", "fstream.binance.com",
    "fapi.binance.com", "stream.binance.com", "api.binance.com",
    "data-api.binance.vision", "stream.bybit.com", "api.bybit.com", "ws.okx.com",
    "www.okx.com", "ws-feed.exchange.coinbase.com", "api.exchange.coinbase.com",
    "ws.bitget.com", "api.bitget.com", "www.deribit.com", "ws.kraken.com", "api.kraken.com",
    "api-pub.bitfinex.com", "raw.githubusercontent.com", "github.com",
}
URL_RE = re.compile(r"(?:https?|wss?)://([A-Za-z0-9.-]+)", re.I)
SKIP_DIRS = {"__pycache__", ".venv", "node_modules"}


def files():
    for top in ("grader", ".github"):
        for p in (ROOT / top).rglob("*"):
            if p.is_file() and not (SKIP_DIRS & set(p.parts)) and p.suffix != ".pyc":
                yield p


class TestIndependence(unittest.TestCase):
    def test_hosts_allowlisted(self):
        bad = []
        for p in files():
            content = p.read_text(errors="ignore")
            if p.relative_to(ROOT).as_posix() == ".github/workflows/pages.yml":
                # Only these two dashboard build settings use the project's own proxy.
                proxy = "149-28-26-110.sslip.io"
                settings = {f"VITE_OI_HISTORY_BASE: https://{proxy}/tape-oi",
                            f"VITE_ANALYTICS_BASE: https://{proxy}/tape-analytics"}
                content = "\n".join(line for line in content.splitlines() if line.strip() not in settings)
            for host in URL_RE.findall(content):
                if host.lower() not in ALLOWED:
                    bad.append((str(p.relative_to(ROOT)), host))
        self.assertEqual(bad, [])

    def test_no_forbidden_strings(self):
        bad = []
        for p in files():
            text = p.read_text(errors="ignore").lower()
            for word in ("liquidity" + "mapper", "hyper" + "tracker"):
                if word in text:
                    bad.append((str(p.relative_to(ROOT)), word))
        self.assertEqual(bad, [])


if __name__ == "__main__":
    unittest.main()
