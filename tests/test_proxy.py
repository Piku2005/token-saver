"""End-to-end tests against a fake upstream (no real API calls, nothing billed)."""

import json
import os
import tempfile

import httpx
import pytest

CALLS = []


def fake_upstream(request: httpx.Request) -> httpx.Response:
    body = json.loads(request.content)
    CALLS.append(body)
    cached = "cache_control" in body
    usage = {"input_tokens": 50, "output_tokens": 200,
             "cache_read_input_tokens": 40_000 if cached else 0,
             "cache_creation_input_tokens": 0}
    if not cached:
        usage["input_tokens"] = 40_050
    if body.get("stream"):
        sse = (
            f'event: message_start\ndata: {json.dumps({"type":"message_start","message":{"usage":usage}})}\n\n'
            'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"hi"}}\n\n'
            'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":200}}\n\n'
            'event: message_stop\ndata: {"type":"message_stop"}\n\n'
        )
        class Chunks(httpx.AsyncByteStream):          # real streams arrive in pieces
            async def __aiter__(self):
                for part in sse.split("\n\n"):
                    if part:
                        yield (part + "\n\n").encode()
        return httpx.Response(200, stream=Chunks(), headers={"content-type": "text/event-stream"})
    return httpx.Response(200, json={"type": "message", "content": [{"type": "text", "text": "hi"}],
                                     "stop_reason": "end_turn", "usage": usage})


@pytest.fixture()
def proxy():
    os.environ["TOKENSAVER_DB"] = tempfile.mktemp(suffix=".db")
    import importlib
    import tokensaver.app as appmod
    importlib.reload(appmod)
    from starlette.testclient import TestClient
    with TestClient(appmod.app) as c:
        appmod.client = httpx.AsyncClient(transport=httpx.MockTransport(fake_upstream))
        CALLS.clear()
        yield c, appmod


REQ = {"model": "claude-opus-5-5", "max_tokens": 1000, "system": "big shared context " * 1000,
       "messages": [{"role": "user", "content": "do the task"}]}
H = {"x-api-key": "test", "anthropic-version": "2023-06-01"}


def test_adds_prompt_caching(proxy):
    c, _ = proxy
    r = c.post("/v1/messages", json=REQ, headers=H)
    assert r.status_code == 200
    sent = CALLS[0]
    assert sent["cache_control"] == {"type": "ephemeral"}
    assert sent["system"][0]["cache_control"] == {"type": "ephemeral"}
    assert sent["system"][0]["text"] == REQ["system"]          # content unchanged
    assert sent["messages"] == REQ["messages"]


def test_repeat_is_free(proxy):
    c, _ = proxy
    first = c.post("/v1/messages", json=REQ, headers=H)
    second = c.post("/v1/messages", json=REQ, headers=H)
    assert len(CALLS) == 1                                      # second never hit the API
    assert second.headers["x-tokensaver"] == "replay"
    assert second.json() == first.json()
    s = c.get("/api/stats").json()["stats"]
    assert s["replays"] == 1 and s["saved"] > 0


def test_streaming_replay(proxy):
    c, _ = proxy
    req = dict(REQ, stream=True)
    a = c.post("/v1/messages", json=req, headers=H)
    b = c.post("/v1/messages", json=req, headers=H)
    assert len(CALLS) == 1 and a.content == b.content and b"message_stop" in b.content


def test_keys_are_isolated(proxy):
    c, _ = proxy
    c.post("/v1/messages", json=REQ, headers=H)
    c.post("/v1/messages", json=REQ, headers={**H, "x-api-key": "someone-else"})
    assert len(CALLS) == 2


def test_bypass_header_and_respects_existing_cache_control(proxy):
    c, _ = proxy
    req = dict(REQ, system=[{"type": "text", "text": "x", "cache_control": {"type": "ephemeral", "ttl": "1h"}}])
    c.post("/v1/messages", json=req, headers=H)
    c.post("/v1/messages", json=req, headers={**H, "x-tokensaver-no-cache": "1"})
    assert len(CALLS) == 2
    assert "cache_control" not in CALLS[0]                     # caller's own markers left alone
    assert CALLS[0]["system"] == req["system"]


def test_settings_toggle(proxy):
    c, _ = proxy
    c.post("/api/settings", json={"response_cache": False, "prompt_caching": False})
    c.post("/v1/messages", json=REQ, headers=H)
    c.post("/v1/messages", json=REQ, headers=H)
    assert len(CALLS) == 2 and "cache_control" not in CALLS[0]


def test_dashboard_served(proxy):
    c, _ = proxy
    assert "Token Saver" in c.get("/").text
