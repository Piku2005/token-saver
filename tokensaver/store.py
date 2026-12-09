"""SQLite storage for the response cache, request log and settings."""

from __future__ import annotations

import json
import sqlite3
import threading
import time

DEFAULT_SETTINGS = {
    "response_cache": True,      # replay identical requests for 0 tokens
    "prompt_caching": True,      # auto-add cache breakpoints
    "cache_ttl_hours": 168,      # keep replayable answers for 7 days
}


class Store:
    def __init__(self, path: str):
        self.lock = threading.Lock()
        self.db = sqlite3.connect(path, check_same_thread=False)
        self.db.execute("PRAGMA journal_mode=WAL")
        self.db.executescript(
            """
            CREATE TABLE IF NOT EXISTS responses (
                key TEXT PRIMARY KEY, created REAL, status INTEGER,
                content_type TEXT, body BLOB, model TEXT, usage TEXT);
            CREATE TABLE IF NOT EXISTS requests (
                id INTEGER PRIMARY KEY AUTOINCREMENT, ts REAL, model TEXT,
                kind TEXT, input_tokens INTEGER, output_tokens INTEGER,
                cache_read INTEGER, cache_write INTEGER,
                cost REAL, uncached_cost REAL, ms INTEGER);
            CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY, v TEXT);
            """
        )
        self.db.commit()

    # settings -----------------------------------------------------------
    def settings(self) -> dict:
        with self.lock:
            rows = dict(self.db.execute("SELECT k, v FROM settings").fetchall())
        out = dict(DEFAULT_SETTINGS)
        out.update({k: json.loads(v) for k, v in rows.items() if k in DEFAULT_SETTINGS})
        return out

    def update_settings(self, changes: dict) -> dict:
        with self.lock:
            for k, v in changes.items():
                if k in DEFAULT_SETTINGS and type(v) is type(DEFAULT_SETTINGS[k]):
                    self.db.execute("INSERT OR REPLACE INTO settings VALUES (?, ?)", (k, json.dumps(v)))
            self.db.commit()
        return self.settings()

    # response cache -----------------------------------------------------
    def get_response(self, key: str, ttl_hours: float):
        with self.lock:
            row = self.db.execute(
                "SELECT status, content_type, body, model, usage, created FROM responses WHERE key=?", (key,)
            ).fetchone()
        if not row or time.time() - row[5] > ttl_hours * 3600:
            return None
        return {"status": row[0], "content_type": row[1], "body": row[2], "model": row[3], "usage": json.loads(row[4])}

    def put_response(self, key, status, content_type, body, model, usage):
        with self.lock:
            self.db.execute(
                "INSERT OR REPLACE INTO responses VALUES (?, ?, ?, ?, ?, ?, ?)",
                (key, time.time(), status, content_type, body, model, json.dumps(usage)),
            )
            self.db.commit()

    def prune(self, ttl_hours: float):
        with self.lock:
            self.db.execute("DELETE FROM responses WHERE created < ?", (time.time() - ttl_hours * 3600,))
            self.db.execute("DELETE FROM requests WHERE ts < ?", (time.time() - 90 * 86400,))
            self.db.commit()

    def clear_cache(self):
        with self.lock:
            self.db.execute("DELETE FROM responses")
            self.db.commit()

    # stats --------------------------------------------------------------
    def log(self, model, kind, usage, cost, uncached_cost, ms):
        with self.lock:
            self.db.execute(
                "INSERT INTO requests (ts, model, kind, input_tokens, output_tokens, cache_read, cache_write,"
                " cost, uncached_cost, ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (time.time(), model, kind,
                 usage.get("input_tokens", 0) or 0, usage.get("output_tokens", 0) or 0,
                 usage.get("cache_read_input_tokens", 0) or 0, usage.get("cache_creation_input_tokens", 0) or 0,
                 cost, uncached_cost, ms),
            )
            self.db.commit()

    def stats(self) -> dict:
        with self.lock:
            t = self.db.execute(
                "SELECT COUNT(*), COALESCE(SUM(kind='replay'),0),"
                " COALESCE(SUM(CASE WHEN kind='replay' THEN 0 ELSE input_tokens+output_tokens+cache_write END),0),"
                " COALESCE(SUM(input_tokens+output_tokens+cache_read+cache_write),0),"
                " COALESCE(SUM(CASE WHEN kind='replay' THEN 0 ELSE cache_read END),0),"
                " COALESCE(SUM(cost),0), COALESCE(SUM(uncached_cost),0) FROM requests"
            ).fetchone()
            days = self.db.execute(
                "SELECT date(ts,'unixepoch') d, SUM(cost), SUM(uncached_cost), COUNT(*), SUM(kind='replay'),"
                " SUM(CASE WHEN kind='replay' THEN 0 ELSE input_tokens+output_tokens+cache_write END),"
                " SUM(CASE WHEN kind='replay' THEN 0 ELSE cache_read END) FROM requests"
                " WHERE ts > ? GROUP BY d ORDER BY d", (time.time() - 14 * 86400,)
            ).fetchall()
            recent = self.db.execute(
                "SELECT ts, model, kind, input_tokens+output_tokens+cache_read+cache_write, cost, uncached_cost, ms"
                " FROM requests ORDER BY id DESC LIMIT 12"
            ).fetchall()
            cached = self.db.execute("SELECT COUNT(*) FROM responses").fetchone()[0]
        requests, replays, full_price_tokens, total_tokens, cache_read, cost, uncached = t
        return {
            "requests": requests, "replays": replays, "cached_answers": cached,
            "tokens_total": total_tokens, "tokens_full_price": full_price_tokens,
            "tokens_cache_read": cache_read,
            "cost": round(cost, 4), "cost_without": round(uncached, 4),
            "saved": round(uncached - cost, 4),
            "saved_pct": round(100 * (uncached - cost) / uncached, 1) if uncached else 0,
            "days": [{"day": d[0], "cost": d[1], "without": d[2], "requests": d[3], "replays": d[4],
                      "full": d[5], "cache": d[6]} for d in days],
            "recent": [{"ts": r[0], "model": r[1], "kind": r[2], "tokens": r[3], "cost": r[4],
                        "without": r[5], "ms": r[6]} for r in recent],
        }
