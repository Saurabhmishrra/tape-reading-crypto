"""Collect and publish this dashboard's public market catalog on a timer."""
import base64
import json
import subprocess

from .markets import collect

REPO = "Saurabhmishrra/tape-reading-crypto"
API = f"repos/{REPO}/contents/markets.json"


def gh(*args, body=None):
    result = subprocess.run(["gh", *args], input=body, text=True, check=True,
                            stdout=subprocess.PIPE, timeout=30)
    return json.loads(result.stdout)


def publication(snapshot):
    # The existing scheduled publisher and deployed OI reader can be upgraded independently.
    # A legacy serial reader would discard the entire minute if given the larger universe.
    return {**snapshot,
            "markets": [m for m in snapshot["markets"] if m["oi_usd"] >= 50_000_000],
            "additional_markets": [m for m in snapshot["markets"] if m["oi_usd"] < 50_000_000]}


def main():
    repo = gh("repo", "view", REPO, "--json", "isPrivate,defaultBranchRef")
    if repo["isPrivate"] or repo["defaultBranchRef"]["name"] != "main":
        raise ValueError("Market publishing requires the expected public repository")
    snapshot = collect()
    current = gh("api", f"{API}?ref=market-data")
    previous = json.loads(base64.b64decode(current["content"]))
    if snapshot["generated_ms"] <= previous["generated_ms"]:
        print("The catalog already has a newer snapshot")
        return
    payload = json.dumps(publication(snapshot), separators=(",", ":"), allow_nan=False).encode()
    update = {
        "message": "Refresh perpetual open interest",
        "content": base64.b64encode(payload).decode(),
        "sha": current["sha"],
        "branch": "market-data",
    }
    result = gh("api", "--method", "PUT", API, "--input", "-", body=json.dumps(update))
    print(f"Published {len(snapshot['markets'])} markets in {result['commit']['sha']}", flush=True)


if __name__ == "__main__":
    main()
