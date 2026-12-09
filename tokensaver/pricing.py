"""Per-million-token prices (USD). Cache write is billed at 1.25x input (5-minute TTL)."""

from __future__ import annotations

PRICES = {
    # model prefix: (input, output, cache_read)
    "claude-fable-5-2": (8.00, 40.00, 0.20),
    "claude-mythos-5-2": (8.00, 40.00, 0.20),
    "claude-opus-5-5": (4.00, 20.00, 0.20),
    "claude-opus-5": (5.00, 25.00, 0.50),
    "claude-opus-4": (5.00, 25.00, 0.50),
    "claude-sonnet-5-5": (2.00, 10.00, 0.10),
    "claude-sonnet-5": (2.00, 10.00, 0.20),
    "claude-sonnet-4": (3.00, 15.00, 0.30),
    "claude-haiku-5-5": (0.10, 0.50, 0.01),
    "claude-haiku-4": (1.00, 5.00, 0.10),
}
DEFAULT = PRICES["claude-opus-5-5"]
CACHE_WRITE_MULT = 1.25


def prices_for(model: str):
    model = (model or "").lower()
    best = None
    for prefix, p in PRICES.items():
        if model.startswith(prefix) and (best is None or len(prefix) > len(best[0])):
            best = (prefix, p)
    return best[1] if best else DEFAULT


def cost(model: str, usage: dict) -> dict:
    """Return the actual cost and what the same request would cost with no caching at all."""
    inp, out, read = prices_for(model)
    u_in = usage.get("input_tokens", 0) or 0
    u_out = usage.get("output_tokens", 0) or 0
    u_read = usage.get("cache_read_input_tokens", 0) or 0
    u_write = usage.get("cache_creation_input_tokens", 0) or 0
    actual = (u_in * inp + u_out * out + u_read * read + u_write * inp * CACHE_WRITE_MULT) / 1e6
    uncached = ((u_in + u_read + u_write) * inp + u_out * out) / 1e6
    return {"actual": actual, "uncached": uncached}
