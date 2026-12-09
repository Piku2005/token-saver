"""Lossless request rewrites. Nothing here changes what the model sees or how it thinks:
it only marks the parts of the prompt that can be billed at the cache-read price."""

from __future__ import annotations

import copy
import hashlib
import json


def _has_cache_control(obj) -> bool:
    if isinstance(obj, dict):
        if "cache_control" in obj:
            return True
        return any(_has_cache_control(v) for v in obj.values())
    if isinstance(obj, list):
        return any(_has_cache_control(v) for v in obj)
    return False


def add_prompt_caching(body: dict) -> tuple[dict, bool]:
    """Add caching to a request that has none.

    - one explicit breakpoint on the end of the system prompt (or the tool list when
      there is no system prompt): the big shared prefix gets a stable read point;
    - top-level automatic caching for the growing conversation tail.

    Requests that already set cache_control anywhere are left untouched, so we never
    fight the caller's own placement or hit the 4-breakpoint limit.
    """
    if _has_cache_control(body):
        return body, False
    new = copy.deepcopy(body)
    system = new.get("system")
    if isinstance(system, str) and system.strip():
        new["system"] = [{"type": "text", "text": system, "cache_control": {"type": "ephemeral"}}]
    elif isinstance(system, list) and system and isinstance(system[-1], dict):
        system[-1]["cache_control"] = {"type": "ephemeral"}
    elif isinstance(new.get("tools"), list) and new["tools"] and isinstance(new["tools"][-1], dict):
        new["tools"][-1]["cache_control"] = {"type": "ephemeral"}
    new["cache_control"] = {"type": "ephemeral"}
    return new, True


def request_key(body: dict, credential: str) -> str:
    """Exact-match key: same credential + byte-identical request (after key sorting)."""
    h = hashlib.sha256()
    h.update(hashlib.sha256(credential.encode()).digest())
    h.update(json.dumps(body, sort_keys=True, separators=(",", ":")).encode())
    return h.hexdigest()
