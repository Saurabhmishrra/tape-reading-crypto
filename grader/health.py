"""Read-only freshness check for a published grader bundle, independent of the producer."""
import argparse
import json
import time
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from .config import MINUTE_MS
from .contract import validate

FRESHNESS_MS = 15 * 60_000


def assess(bundle, now_ms):
    meta, levels, score = (bundle[key] for key in ("meta", "levels", "scorecard"))
    if any(validate(kind, value) for kind, value in (("meta", meta), ("levels_latest", levels), ("scorecard", score))):
        raise ValueError("invalid publication")
    start, end = meta["run_started_ms"], meta["run_ended_ms"]
    if (bundle["version"] != 1 or bundle["run_ms"] != start or score["generated_ms"] != start
            or not start <= levels["generated_ms"] <= end <= now_ms + 60_000):
        raise ValueError("files belong to different grading runs")
    if meta["watermark_ms"] + MINUTE_MS > end:
        raise ValueError("closed-candle watermark had not closed when the run ended")
    age_ms = max(0, now_ms - end)
    candle_age_ms = max(0, now_ms - (meta["watermark_ms"] + MINUTE_MS))
    return {"status": "stale" if max(age_ms, candle_age_ms) > FRESHNESS_MS else "ok",
            "run_ms": start, "publication_age_s": age_ms // 1000, "closed_candle_age_s": candle_age_ms // 1000}


def fetch_bundle(base):
    def read(name):
        request = Request(f"{base.rstrip('/')}/{name}.json", headers={"Cache-Control": "no-cache"})
        with urlopen(request, timeout=8) as response:
            return json.load(response)

    try:
        return read("bundle")
    except HTTPError as exc:
        if exc.code != 404:
            raise
    meta = read("meta")
    return {"version": 1, "run_ms": meta["run_started_ms"], "meta": meta,
            "levels": read("levels_latest"), "scorecard": read("scorecard")}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("base", help="Base URL for the grader's published JSON")
    args = parser.parse_args()
    try:
        result = assess(fetch_bundle(args.base), int(time.time() * 1000))
    except (OSError, ValueError, TypeError, KeyError) as exc:
        result = {"status": "unavailable", "error": str(exc)}
    print(json.dumps(result))
    return int(result["status"] != "ok")


if __name__ == "__main__":
    raise SystemExit(main())
