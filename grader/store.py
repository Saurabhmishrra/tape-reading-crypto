"""Read and atomically replace grader files on the data checkout."""

from contextlib import contextmanager
import fcntl
import gzip
import json
import os
from pathlib import Path
import tempfile
from datetime import datetime, timezone

STATE = ("registry", "episodes", "snapshots", "watermark")
OUTPUTS = ("levels_latest", "scorecard", "meta", "bundle")


@contextmanager
def writer_lock(data_dir):
    data_dir.parent.mkdir(parents=True, exist_ok=True)
    with (data_dir.parent / f".{data_dir.name}.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield


def _read_json(path, fallback, compressed=False):
    if not path.exists():
        return fallback
    opener = gzip.open if compressed else open
    with opener(path, "rt", encoding="utf-8") as stream:
        return json.load(stream)


def load(data_dir: Path):
    state = {key: _read_json(data_dir / "state" / f"{key}.json.gz", {}, compressed=True) for key in STATE}
    rows = {}
    for path in sorted((data_dir / "episodes").glob("*.jsonl.gz")):
        with gzip.open(path, "rt", encoding="utf-8") as stream:
            for line in stream:
                row = json.loads(line)
                rows[row["id"]] = row
    return {**state, "rows": list(rows.values())}


def _json(value):
    return json.dumps(value, separators=(",", ":"), allow_nan=False).encode()


def _stage(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(prefix=f".{path.name}.", dir=path.parent, delete=False) as temp:
        try:
            temp.write(data)
        except BaseException:
            Path(temp.name).unlink(missing_ok=True)
            raise
    return Path(temp.name)


def save(data_dir: Path, state, outputs):
    episode_dir = data_dir / "episodes"
    desired = {}
    grouped = {}
    for row in sorted(state["rows"], key=lambda e: (e["close_ms"], e["id"])):
        day = datetime.fromtimestamp(row["close_ms"] / 1000, timezone.utc).date().isoformat()
        grouped.setdefault(day, []).append(_json(row) + b"\n")
    for day, lines in grouped.items():
        desired[episode_dir / f"{day}.jsonl.gz"] = gzip.compress(b"".join(lines), mtime=0)
    for key in ("registry", "episodes", "snapshots"):
        desired[data_dir / "state" / f"{key}.json.gz"] = gzip.compress(_json(state[key]), mtime=0)
    for key in OUTPUTS:
        if key in outputs:
            desired[data_dir / f"{key}.json"] = _json(outputs[key]) + b"\n"
    desired[data_dir / "state" / "watermark.json.gz"] = gzip.compress(_json(state["watermark"]), mtime=0)
    staged = {}
    try:
        for path, data in desired.items():
            if not path.exists() or path.read_bytes() != data:
                staged[path] = _stage(path, data)
        for path, temp in staged.items():
            os.replace(temp, path)
        for path in episode_dir.glob("*.jsonl.gz"):
            if path not in desired:
                path.unlink()
    finally:
        for temp in staged.values():
            temp.unlink(missing_ok=True)


def save_meta(data_dir: Path, meta):
    """Replace only meta.json, for a run that must not publish levels, scorecard or state."""
    path = data_dir / "meta.json"
    temp = _stage(path, _json(meta) + b"\n")
    try:
        os.replace(temp, path)
    finally:
        temp.unlink(missing_ok=True)
