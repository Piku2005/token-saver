"""Token Saver: a drop-in proxy for the Claude API.

Point any client at it with ANTHROPIC_BASE_URL=http://localhost:8787 and it will
  1. replay byte-identical requests from its own cache (0 tokens billed), and
  2. add prompt caching to requests that have none (repeated prefix billed at the cache-read price).
Everything else is forwarded unchanged.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import os
import time
from pathlib import Path

import httpx
from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import FileResponse, JSONResponse, Response, StreamingResponse
from starlette.routing import Route

from .optimizer import add_prompt_caching, request_key
from .pricing import cost
from .store import Store

UPSTREAM = os.environ.get("TOKENSAVER_UPSTREAM", "https://api.anthropic.com").rstrip("/")
DB_PATH = os.environ.get("TOKENSAVER_DB", "tokensaver.db")
STATIC = Path(__file__).parent / "static"
HOP = {"host", "content-length", "connection", "accept-encoding", "transfer-encoding", "keep-alive"}
RESP_DROP = {"content-length", "content-encoding", "transfer-encoding", "connection", "keep-alive"}
CACHEABLE_STOPS = {"end_turn", "tool_use", "stop_sequence"}

store = Store(DB_PATH)
client: httpx.AsyncClient | None = None


def _fwd_headers(request: Request) -> dict:
    return {k: v for k, v in request.headers.items() if k.lower() not in HOP}


def _resp_headers(resp: httpx.Response) -> dict:
    return {k: v for k, v in resp.headers.items() if k.lower() not in RESP_DROP}


def _usage_from_sse(raw: bytes) -> tuple[dict, str | None]:
    usage, stop = {}, None
    for line in raw.decode("utf-8", "replace").splitlines():
        if not line.startswith("data:"):
            continue
        try:
            ev = json.loads(line[5:].strip())
        except ValueError:
            continue
        if ev.get("type") == "message_start":
            usage.update(ev.get("message", {}).get("usage", {}) or {})
        elif ev.get("type") == "message_delta":
            usage.update({k: v for k, v in (ev.get("usage") or {}).items() if v is not None})
            stop = (ev.get("delta") or {}).get("stop_reason") or stop
    return usage, stop


def _record(model, kind, usage, started, uncached_override=None):
    c = cost(model, usage)
    actual = 0.0 if kind == "replay" else c["actual"]
    uncached = c["uncached"] if uncached_override is None else uncached_override
    store.log(model, kind, usage, actual, uncached, int((time.time() - started) * 1000))


async def messages(request: Request):
    started = time.time()
    raw = await request.body()
    try:
        body = json.loads(raw)
    except ValueError:
        return await passthrough(request, raw)

    settings = store.settings()
    model = body.get("model", "")
    stream = bool(body.get("stream"))
    credential = request.headers.get("x-api-key") or request.headers.get("authorization") or ""
    bypass = request.headers.get("x-tokensaver-no-cache") == "1"
    key = request_key(body, credential)

    # 1. Exact replay: the same question with the same context already has an answer.
    if settings["response_cache"] and not bypass:
        hit = store.get_response(key, settings["cache_ttl_hours"])
        if hit:
            _record(model, "replay", hit["usage"], started)
            headers = {"x-tokensaver": "replay"}
            if stream:
                return Response(hit["body"], status_code=hit["status"], media_type="text/event-stream", headers=headers)
            return Response(hit["body"], status_code=hit["status"], media_type=hit["content_type"], headers=headers)

    # 2. Prompt caching for requests that did not ask for it.
    sent, changed = (add_prompt_caching(body) if settings["prompt_caching"] else (body, False))
    headers = _fwd_headers(request)
    url = UPSTREAM + request.url.path + (f"?{request.url.query}" if request.url.query else "")

    async def send(payload):
        req = client.build_request("POST", url, headers=headers, content=json.dumps(payload).encode())
        return await client.send(req, stream=True)

    resp = await send(sent)
    if changed and resp.status_code == 400:
        err = await resp.aread()
        await resp.aclose()
        if b"cache" in err.lower():          # never let our rewrite break a request
            resp = await send(body)
        else:
            return Response(err, status_code=400, headers=_resp_headers(resp))

    kind = "cached-prompt" if changed else "forward"

    if stream and resp.status_code == 200:
        async def gen():
            chunks = []
            try:
                async for chunk in resp.aiter_raw():
                    chunks.append(chunk)
                    yield chunk
            finally:
                await resp.aclose()
                data = b"".join(chunks)
                usage, stop = _usage_from_sse(data)
                _record(model, kind, usage, started)
                if settings["response_cache"] and stop in CACHEABLE_STOPS:
                    store.put_response(key, 200, "text/event-stream", data, model, usage)
        return StreamingResponse(gen(), status_code=200, headers=_resp_headers(resp))

    data = await resp.aread()
    await resp.aclose()
    if resp.status_code == 200:
        with contextlib.suppress(ValueError):
            msg = json.loads(data)
            usage = msg.get("usage") or {}
            _record(model, kind, usage, started)
            if settings["response_cache"] and msg.get("stop_reason") in CACHEABLE_STOPS:
                store.put_response(key, 200, resp.headers.get("content-type", "application/json"), data, model, usage)
    return Response(data, status_code=resp.status_code, headers=_resp_headers(resp))


async def passthrough(request: Request, raw: bytes | None = None):
    raw = await request.body() if raw is None else raw
    url = UPSTREAM + request.url.path + (f"?{request.url.query}" if request.url.query else "")
    req = client.build_request(request.method, url, headers=_fwd_headers(request), content=raw)
    resp = await client.send(req, stream=True)

    async def gen():
        try:
            async for chunk in resp.aiter_raw():
                yield chunk
        finally:
            await resp.aclose()
    return StreamingResponse(gen(), status_code=resp.status_code, headers=_resp_headers(resp))


async def index(_):
    return FileResponse(STATIC / "index.html")


async def api_stats(_):
    return JSONResponse({"stats": store.stats(), "settings": store.settings(), "upstream": UPSTREAM})


async def api_settings(request: Request):
    return JSONResponse(store.update_settings(await request.json()))


async def api_clear(_):
    store.clear_cache()
    return JSONResponse({"ok": True})


async def health(_):
    return JSONResponse({"ok": True})


async def _janitor():
    while True:                                  # runs forever: prunes stale entries hourly
        with contextlib.suppress(Exception):
            store.prune(store.settings()["cache_ttl_hours"])
        await asyncio.sleep(3600)


@contextlib.asynccontextmanager
async def lifespan(_app):
    global client
    client = httpx.AsyncClient(timeout=httpx.Timeout(600, connect=15))
    task = asyncio.create_task(_janitor())
    yield
    task.cancel()
    await client.aclose()


app = Starlette(
    lifespan=lifespan,
    routes=[
        Route("/", index),
        Route("/health", health),
        Route("/api/stats", api_stats),
        Route("/api/settings", api_settings, methods=["POST"]),
        Route("/api/clear", api_clear, methods=["POST"]),
        Route("/v1/messages", messages, methods=["POST"]),
        Route("/{path:path}", passthrough, methods=["GET", "POST", "PUT", "PATCH", "DELETE"]),
    ],
)


def main():
    import uvicorn
    uvicorn.run(app, host=os.environ.get("TOKENSAVER_HOST", "127.0.0.1"), port=int(os.environ.get("PORT", 8787)))


if __name__ == "__main__":
    main()
