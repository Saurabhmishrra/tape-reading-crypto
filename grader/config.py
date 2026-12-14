"""Shared grader thresholds and schedules."""

MINUTE_MS = 60_000
DAY_MS = 24 * 60 * MINUTE_MS
APPROACH = 0.003
TOUCH = 0.0005
BREAK = 0.001
REVERSE = 0.003
REARM = 0.01
CHECKPOINT_MS = 15 * MINUTE_MS
EPISODE_MS = 60 * MINUTE_MS
PLACEBOS = 3
PLACEBO_SPREAD = 0.20
MIN_PLACEBO_DISTANCE = 0.0005
CLUSTER_KEY_STEP = 0.002
CLUSTER_TYPES = frozenset(("liq_cluster", "stop_cluster", "forced_flow", "tp_cluster"))
SWEEP_TYPES = frozenset(("stop_cluster", "forced_flow"))

ROUND_STEP = {"BTC": 1000, "ETH": 50}
LEVEL_RANGE = 0.03
WEEK_DAYS = 7
MIN_WEEK_DAYS = 5
SWING_BARS = 2
EQUAL_TOL = 0.0005

CLUSTER_BIN = {"BTC": 25, "ETH": 2}
MAP_RANGE = 0.08
CLUSTER_EMPTY_BINS = 4
CLUSTER_MIN_USD = {
    "liq_cluster": {"BTC": 20e6, "ETH": 8e6},
    "stop_cluster": {"BTC": 3e6, "ETH": 1e6},
    "forced_flow": {"BTC": 8e6, "ETH": 3e6},
    "tp_cluster": {"BTC": 2e6, "ETH": 750_000},
}

WEIGHT_PER_MINUTE = 900
SEED_LIMIT = 3000
SEED_MIN_USD = 100_000
REGISTRY_LIMIT = 6000
REGISTRY_EXPIRY_MS = 3 * DAY_MS
TAG_VALID_MS = 7 * DAY_MS
# Same inclusive boundary as the dashboard. Enforce at publication and again at approach.
CLUSTER_MAX_AGE_MS = 15 * MINUTE_MS
POSITION_MAX_AGE_MS = CLUSTER_MAX_AGE_MS
POSITION_PRIORITY = 500
POSITION_LIMIT = 2000
ORDER_PRIORITY = 150
ORDER_WEIGHT = 20
ORDER_ROTATE_EVERY = 8
ORDER_BUDGET_SHARE = 0.35
ORDER_LARGE_USD = 1_000_000
ORDER_ROTATIONS = 4
PNL_LIMIT = 20
DISCOVERY_SECONDS = 60
DISCOVERY_MIN_USD = 50_000
CANDLE_LIMIT = 5000
SNAPSHOT_HISTORY_MS = 6 * 60 * MINUTE_MS
WINDOW_DAYS = 28

# Live grader wallet tracker (grader/tracker.py). The VPS shares one IP and its 1,200/min REST limit with a trading
# bot, so the grade run and the tracker each get a fixed slice of a 450/min total.
GRADE_WEIGHT = 200            # grade run client per minute: meta, two 1m candle requests, occasional dailies
TRACKER_WEIGHT = 250          # wallet tracker client per minute
LARGE_PER_COIN = 32           # at most 64 holders / 12 minutes, leaving capacity for near positions
LARGE_EVERY_MS = 12 * MINUTE_MS
LARGE_ORDER_MS = 14 * MINUTE_MS
STREAM_MIN_USD = 1_000        # a BTC/ETH print this large makes both counterparties candidates
STREAM_EXPIRY_MS = 6 * 60 * MINUTE_MS  # stream-only wallets without a BTC/ETH position leave the registry after this
NEAR_RANGE = 0.10             # liquidation or trigger within this fraction of price puts a wallet in the near tier
NEAR_EVERY_MS = 10 * MINUTE_MS     # positions refresh: near tier
HOLD_EVERY_MS = 60 * MINUTE_MS     # positions refresh: BTC/ETH position, nothing near
FLAT_EVERY_MS = 180 * MINUTE_MS    # positions refresh: no BTC/ETH position
FLAT_TRADE_EVERY_MS = 10 * MINUTE_MS  # a flat wallet that traded after its last poll is due this long after that poll
ORDER_EVERY_MS = 30 * MINUTE_MS    # trigger orders refresh per wallet
TRACKER_RETRY_MS = 60_000     # wait before retrying a wallet whose request failed
