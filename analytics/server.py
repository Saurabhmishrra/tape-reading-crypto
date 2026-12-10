"""Tape visitor counter. Run behind the site's TLS reverse proxy."""
import base64
from contextlib import closing
from datetime import datetime, timedelta, timezone
import hashlib
import hmac
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import os
from pathlib import Path
import re
import sqlite3

ORIGIN = "https://saurabhmishrra.github.io"
SETTINGS = ORIGIN + "/tape-reading-crypto/analytics.html#exclude"
IST = timezone(timedelta(hours=5, minutes=30))
DB = Path(os.environ.get("TAPE_ANALYTICS_DB", "/data/visits.sqlite3"))
UUID4 = re.compile(rb"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")
SCHEMA = """
CREATE TABLE IF NOT EXISTS daily (
    day TEXT NOT NULL, visitor BLOB NOT NULL, views INTEGER NOT NULL,
    PRIMARY KEY(day, visitor)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS daily_visitor ON daily(visitor);
CREATE TABLE IF NOT EXISTS excluded (visitor BLOB PRIMARY KEY, day TEXT NOT NULL) WITHOUT ROWID;
"""


def prune(db, today):
    cutoff = (today - timedelta(days=89)).isoformat()
    db.execute("DELETE FROM daily WHERE day < ?", (cutoff,))
    db.execute("DELETE FROM excluded WHERE day < ?", (cutoff,))


def record(db, today, visitor, exclude):
    with db:
        prune(db, today)
        if exclude:
            db.execute("DELETE FROM daily WHERE visitor = ?", (visitor,))
            db.execute("INSERT OR REPLACE INTO excluded VALUES (?, ?)", (visitor, today.isoformat()))
        else:
            db.execute("""INSERT INTO daily (day, visitor, views)
                          SELECT ?, ?, 1 WHERE NOT EXISTS (SELECT 1 FROM excluded WHERE visitor = ?)
                          ON CONFLICT(day, visitor) DO UPDATE SET views = views + 1""",
                       (today.isoformat(), visitor, visitor))


def report(db, now):
    today = now.date()
    with db:
        prune(db, today)
        rows = []
        for label, start, end in [
            ("Today", today, today), ("Yesterday", today - timedelta(days=1), today - timedelta(days=1)),
            ("Last 7 days", today - timedelta(days=6), today), ("Last 30 days", today - timedelta(days=29), today)
        ]:
            unique, views = db.execute("""SELECT COUNT(DISTINCT visitor), COALESCE(SUM(views), 0)
                                          FROM daily WHERE day BETWEEN ? AND ?""",
                                       (start.isoformat(), end.isoformat())).fetchone()
            rows.append(f"<tr><th scope='row'>{label}</th><td>{unique:,}</td><td>{views:,}</td></tr>")
        daily = db.execute("""SELECT day, COUNT(*), SUM(views) FROM daily WHERE day >= ?
                              GROUP BY day ORDER BY day DESC""", ((today - timedelta(days=29)).isoformat(),)).fetchall()
    by_day = "".join(f"<tr><th scope='row'>{d}</th><td>{n:,}</td><td>{v:,}</td></tr>" for d, n, v in daily)
    columns = "<th>Unique browsers</th><th>Page views</th>"
    return f"""<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Tape · Audience</title><style>
:root{{color-scheme:dark}}body{{max-width:42rem;margin:7vh auto;padding:0 1.2rem;background:#10131a;color:#edf0f6;font:16px/1.55 system-ui}}
h1{{font-size:2rem;margin-bottom:0}}h2{{font-size:1.2rem;margin-top:2rem}}p{{color:#bac2d0}}a{{color:#a7dffd}}
table{{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}}th,td{{text-align:right;padding:.65rem .3rem;border-bottom:1px solid #363e4c}}th:first-child{{text-align:left}}
</style><main><h1>Tape audience</h1><p>Updated {now:%d %b %Y, %H:%M} IST</p>
<table><thead><tr><th>Period</th>{columns}</tr></thead><tbody>{''.join(rows)}</tbody></table>
<p>Each browser counts once per period. Page views count dashboard loads. Team browsers marked as excluded are removed from both totals.</p>
<a href="{SETTINGS}" rel="noreferrer">Exclude this browser</a>
<h2>Daily activity</h2><table><thead><tr><th>Date (IST)</th>{columns}</tr></thead>
<tbody>{by_day or '<tr><td colspan="3">No visits recorded yet.</td></tr>'}</tbody></table></main></html>""".encode()


class Handler(BaseHTTPRequestHandler):
    timeout = 5

    def log_message(self, *args):
        pass  # Keep visitor addresses and request headers out of the analytics logs.

    def reply(self, code, body=b"", headers=()):
        self.send_response(code)
        for key, value in headers:
            self.send_header(key, value)
        self.send_header("Cache-Control", "no-store")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if body:
            self.wfile.write(body)

    def do_GET(self):
        if self.path != "/":
            return self.reply(404)
        supplied = self.headers.get("Authorization", "").encode("latin-1")
        if not hmac.compare_digest(supplied, self.server.authorization):
            return self.reply(401, headers=[("WWW-Authenticate", 'Basic realm="Tape audience"')])
        with closing(sqlite3.connect(DB)) as db:
            body = report(db, datetime.now(IST))
        self.reply(200, body, [("Content-Type", "text/html; charset=utf-8"),
                               ("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'")])

    def do_POST(self):
        if self.path not in ("/visit", "/exclude"):
            return self.reply(404)
        if self.headers.get("Origin") != ORIGIN:
            return self.reply(403)
        cors = [("Access-Control-Allow-Origin", ORIGIN), ("Vary", "Origin")]
        if self.headers.get("Content-Length") != "36" or self.headers.get_content_type() != "text/plain":
            return self.reply(400, headers=cors)
        raw = self.rfile.read(36)
        if not UUID4.fullmatch(raw):
            return self.reply(400, headers=cors)
        with closing(sqlite3.connect(DB)) as db:
            record(db, datetime.now(IST).date(), hashlib.sha256(raw).digest(), self.path == "/exclude")
        self.reply(204, headers=cors)


if __name__ == "__main__":
    password = Path(os.environ.get("TAPE_ANALYTICS_PASSWORD_FILE", "/run/secrets/report-password")).read_bytes().strip()
    if len(password) < 24:
        raise SystemExit("Provide a generated report password of at least 24 bytes")
    with closing(sqlite3.connect(DB)) as connection:
        connection.executescript(SCHEMA)
    with ThreadingHTTPServer(("", 8095), Handler) as server:
        server.authorization = b"Basic " + base64.b64encode(b"tape:" + password)
        server.serve_forever()
