# Token Saver

A drop-in proxy for the Claude API that cuts what you pay for the same work, **without changing the model, the prompt, or the answer.**

![dashboard](docs/dashboard.png)

## What it does

| Saver | When it helps | Saving |
|---|---|---|
| **Answer repeats from memory** | The exact same request (same model, prompt, history) is sent again: re-runs, retries, CI, scripted jobs | **100%**: the stored answer is replayed, 0 tokens billed |
| **Prompt caching** | Requests that resend the same big context (system prompt, documents, tools, long chats, agent loops) | Repeated context is billed at the cache-read price (Opus 5.5: $0.20/M instead of $4/M, **95% off**) |

Both are lossless. The model receives exactly the same text it would have without the proxy, at full strength.

Everything else (other endpoints, unusual requests) is forwarded unchanged.

## Run it (24/7)

```bash
git clone <this repo> && cd token-saver
docker compose up -d
```

`restart: unless-stopped` keeps it running day and night and brings it back after crashes or reboots. No Docker? Install with `pip install -r requirements.txt` and use `deploy/tokensaver.service` (systemd, `Restart=always`), or simply run `python -m tokensaver`.

Then point anything that talks to Claude at it:

```bash
export ANTHROPIC_BASE_URL=http://localhost:8787
```

That works for the official SDKs, Claude Code, and most tools built on them. Your API key passes straight through to Anthropic; it's never stored (only a hash, so different keys never share cached answers).

Dashboard: <http://localhost:8787>

## Settings

| | |
|---|---|
| `TOKENSAVER_UPSTREAM` | API to forward to (default `https://api.anthropic.com`) |
| `TOKENSAVER_DB` | SQLite file for cached answers and stats |
| `PORT` / `TOKENSAVER_HOST` | Where to listen (default `0.0.0.0:8787`; compose binds it to localhost only) |
| Header `x-tokensaver-no-cache: 1` | Force a fresh answer for one request (for example "regenerate") |

Saved answers expire after 7 days. Only complete answers are kept (never errors, refusals or cut-off replies). Requests that already set their own `cache_control` are left exactly as they are. If the API ever rejects the added caching, the proxy resends the original request.

## How big are the savings, honestly?

It depends on how repetitive your traffic is:

- **The same task run again** → ~100% saved (e.g. 40M tokens → 0 billed).
- **Agent loops and long chats** (the whole history is resent every turn) → most input is billed at 5% of the price. Typically 60–90% off the bill.
- **One-off requests with no shared context** → little to save. No proxy can make genuinely new work free without weakening the model.

The dashboard shows the real number for your traffic, computed from the `usage` the API returns.

## Tests

```bash
pip install pytest && python -m pytest -q
```

The tests use a fake API, so they cost nothing.
