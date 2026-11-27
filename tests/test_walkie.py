"""Tests for AI Walkie-Talkie protocol on Python Gateway (WS voice stream + ephemeral /reply/{id} + TTS)."""

import json
import struct

import httpx
import pytest
from fastapi.testclient import TestClient

from gateway.app import (
    GatewaySettings,
    create_gateway_app,
    format_walkie_message,
)
from gateway.asr import AsrResult, AsrSettings
from gateway.tts import (
    TtsRequest,
    TtsSettings,
    build_tts_payload,
    parse_wav_pcm16,
    resample_pcm16_mono,
    synthesize_pcm,
)
from tests.test_gateway_mcp import ALL, KEY, REGISTER_KEY, TOKEN_A, FakeAgent, group

ACCEPT = {"Accept": "application/json", "Content-Type": "application/json"}


def mcp_call(client: TestClient, method: str, params: dict | None = None, key: str = KEY):
    return client.post(
        "/mcp",
        headers={**ACCEPT, "Authorization": f"Bearer {key}"},
        json={"jsonrpc": "2.0", "id": 1, "method": method, "params": params or {}},
    ).json()


@pytest.fixture()
def walkie_client(tmp_path):
    settings = GatewaySettings(
        register_key=REGISTER_KEY,
        mcp_store=tmp_path / "walkie-mcp.json",
        public_url="https://bianhui.vip.cpolar.cn/otty",
    )
    app = create_gateway_app(
        settings,
        AsrSettings(api_key="sk-test-gateway"),
        TtsSettings(api_key="sk-test-gateway", auto_push=True),
    )
    with TestClient(app) as client:
        yield client


def test_format_walkie_message_includes_curl_reply_url():
    url = "https://bianhui.vip.cpolar.cn/otty/reply/abc123xyz"
    msg = format_walkie_message("看看测试有没有过", url)
    assert "看看测试有没有过" in msg
    assert url in msg
    assert "curl -s -X POST" in msg
    assert "reply_device" not in msg


def test_ws_streaming_voice_reuses_asr_and_sends_with_reply_url(walkie_client, monkeypatch):
    received_messages: list[dict] = []

    async def fake_transcribe(settings, body, client=None):
        assert body.format == "wav"
        assert body.sample_rate == 16000
        return AsrResult(text="帮我运行单元测试", model=settings.model)

    monkeypatch.setattr("gateway.app.transcribe", fake_transcribe)

    def responder(msg: dict):
        path = msg.get("path", "")
        if path == "/api/v1/tabs/t_a1/messages":
            received_messages.append(msg.get("body") or {})
            return 200, {"tab_id": "t_a1", "pane_id": "p_a1", "receipt": {"queued": True}}
        return None

    agent = FakeAgent(
        walkie_client,
        TOKEN_A,
        "inst_a",
        [{"id": "t_a1", "pane_id": "p_a1", "title": "Codex", "agent": "codex"}],
        responder=responder,
    )
    try:
        agent.configure(walkie_client, {KEY: group(members=(TOKEN_A,))})
        with walkie_client.websocket_connect(
            f"/ws/client?token={TOKEN_A}&device_id=wt_001122"
        ) as ws:
            connected = ws.receive_json()
            assert connected["type"] == "connected"
            assert connected["device_id"] == "wt_001122"

            ws.send_json(
                {
                    "type": "voice.start",
                    "id": "v1",
                    "tab_id": "t_a1",
                    "device_id": "wt_001122",
                    "sample_rate": 16000,
                }
            )
            for _ in range(10):
                ws.send_bytes(b"\x00\x00" * 320)
            ws.send_json({"type": "voice.end", "id": "v1"})

            result = ws.receive_json()
            assert result["type"] == "voice.result"
            assert result["id"] == "v1"
            assert result["ok"] is True
            assert result["tab_id"] == "t_a1"
            assert result["text"] == "帮我运行单元测试"
            assert result["sent"] is True
            reply_id = result["reply_id"]
            reply_url = result["reply_url"]
            assert reply_id
            assert reply_url == f"https://bianhui.vip.cpolar.cn/otty/reply/{reply_id}"

        assert len(received_messages) == 1
        sent_text = received_messages[0]["text"]
        assert "帮我运行单元测试" in sent_text
        assert reply_url in sent_text
        assert "curl -s -X POST" in sent_text
        assert "reply_device" not in sent_text
    finally:
        agent.close()


def test_reply_webhook_reusable_and_invalidated_on_new_turn_or_disconnect(tmp_path):
    settings = GatewaySettings(
        register_key=REGISTER_KEY,
        mcp_store=tmp_path / "walkie-no-tts.json",
    )
    app = create_gateway_app(
        settings, AsrSettings(api_key=""), TtsSettings(api_key="")
    )
    with TestClient(app) as client:
        def responder(msg: dict):
            if msg.get("path") == "/api/v1/tabs/t_a1/messages":
                return 200, {"tab_id": "t_a1", "pane_id": "p_a1", "receipt": {"queued": True}}
            return None

        agent = FakeAgent(
            client,
            TOKEN_A,
            "inst_a",
            [{"id": "t_a1", "pane_id": "p_a1", "title": "Claude Code", "agent": "claude"}],
            responder=responder,
        )
        try:
            agent.configure(client, {KEY: group(members=(TOKEN_A,), permissions=ALL)})

            # MCP must no longer expose reply_device
            tools = mcp_call(client, "tools/list")["result"]["tools"]
            assert "reply_device" not in [t["name"] for t in tools]

            # Unknown ID returns 404
            assert (
                client.post("/reply/does_not_exist_123", json={"text": "hi"}).status_code
                == 404
            )

            with (
                client.websocket_connect(
                    f"/ws/client?token={TOKEN_A}&device_id=wt_dev_1"
                ) as ws1,
                client.websocket_connect(
                    f"/ws/client?token={TOKEN_A}&device_id=wt_dev_2"
                ) as ws2,
            ):
                assert ws1.receive_json()["device_id"] == "wt_dev_1"
                assert ws2.receive_json()["device_id"] == "wt_dev_2"

                # Turn 1 on ws1
                ws1.send_json(
                    {
                        "type": "voice.text",
                        "id": "m1",
                        "tab_id": "t_a1",
                        "text": "跑一下测试",
                    }
                )
                r1 = ws1.receive_json()
                assert r1["ok"] is True
                reply_id_1 = r1["reply_id"]
                assert reply_id_1

                # Multiple POSTs to the same reply_id succeed (JSON and plain text, root and /otty mount)
                p1 = client.post(
                    f"/reply/{reply_id_1}",
                    json={"text": "开始跑测试了，稍等。", "agent": "Claude"},
                )
                assert p1.status_code == 200
                body1 = p1.json()
                assert body1["ok"] is True
                assert body1["delivered"] is True
                assert body1["tts_scheduled"] is False

                ev1 = ws1.receive_json()
                assert ev1["event"] == "device.reply"
                assert ev1["device_id"] == "wt_dev_1"
                assert ev1["tab_id"] == "t_a1"
                assert ev1["agent"] == "Claude"
                assert ev1["text"] == "开始跑测试了，稍等。"

                p2 = client.post(
                    f"/otty/reply/{reply_id_1}",
                    content="单元测试全部通过。".encode(),
                    headers={"Content-Type": "text/plain"},
                )
                assert p2.status_code == 200
                ev2 = ws1.receive_json()
                assert ev2["event"] == "device.reply"
                assert ev2["text"] == "单元测试全部通过。"

                # ws2 did NOT receive ws1's messages
                ws2.send_json({"type": "ping"})
                assert ws2.receive_json() == {"type": "pong"}

                # Turn 2 on ws1 invalidates reply_id_1 immediately
                ws1.send_json(
                    {
                        "type": "voice.text",
                        "id": "m2",
                        "tab_id": "t_a1",
                        "text": "顺便看一下 git status",
                    }
                )
                r2 = ws1.receive_json()
                assert r2["ok"] is True
                reply_id_2 = r2["reply_id"]
                assert reply_id_2 and reply_id_2 != reply_id_1

                stale = client.post(f"/reply/{reply_id_1}", json={"text": "迟到的回复"})
                assert stale.status_code == 410

                fresh = client.post(f"/reply/{reply_id_2}", json={"text": "工作区干净。"})
                assert fresh.status_code == 200
                assert ws1.receive_json()["text"] == "工作区干净。"

            # After ws1 disconnects, reply_id_2 is immediately invalidated with 410
            after_close = client.post(f"/reply/{reply_id_2}", json={"text": "断开后"})
            assert after_close.status_code == 410
        finally:
            agent.close()


def _make_wav(pcm: bytes, sample_rate: int = 24000, channels: int = 1) -> bytes:
    header = struct.pack(
        "<4sI4s4sIHHIIHH4sI",
        b"RIFF",
        36 + len(pcm),
        b"WAVE",
        b"fmt ",
        16,
        1,
        channels,
        sample_rate,
        sample_rate * channels * 2,
        channels * 2,
        16,
        b"data",
        len(pcm),
    )
    return header + pcm


def test_tts_wav_parse_and_resample():
    pcm24 = struct.pack("<240h", *([1000, -1000] * 120))
    wav = _make_wav(pcm24, sample_rate=24000, channels=1)
    raw_pcm, sr = parse_wav_pcm16(wav)
    assert sr == 24000
    assert raw_pcm == pcm24
    pcm16 = resample_pcm16_mono(raw_pcm, 24000, 16000)
    assert len(pcm16) == 160 * 2


@pytest.mark.anyio
async def test_tts_dashscope_ws_synthesis():
    pcm24 = struct.pack("<480h", *([600] * 480))
    sent_frames: list[dict] = []

    class FakeWs:
        def __init__(self):
            self._queue: list[str | bytes] = []

        async def __aenter__(self):
            return self

        async def __aexit__(self, *exc):
            return False

        async def send(self, raw: str):
            msg = json.loads(raw)
            sent_frames.append(msg)
            action = msg["header"]["action"]
            if action == "run-task":
                self._queue.append(json.dumps({"header": {"event": "task-started"}}))
            elif action == "finish-task":
                self._queue.append(pcm24[:480])
                self._queue.append(pcm24[480:])
                self._queue.append(json.dumps({"header": {"event": "task-finished"}}))

        def __aiter__(self):
            return self

        async def __anext__(self):
            if not self._queue:
                raise StopAsyncIteration
            return self._queue.pop(0)

    seen_connect = {}

    def fake_connect(url, **kwargs):
        seen_connect["url"] = url
        seen_connect["headers"] = kwargs.get("additional_headers")
        return FakeWs()

    settings = TtsSettings(
        api_key="sk-test-ws-tts",
        model="qwen-audio-3.1-tts-flash",
        endpoint="wss://llm-6b7p48qstpbrqpqn.cn-beijing.maas.aliyuncs.com/api-ws/v1/inference",
        voice="longanlingxin_v3.1",
    )
    pcm, sr = await synthesize_pcm(
        settings,
        TtsRequest(text="测试流式合成", sample_rate=16000),
        ws_connect=fake_connect,
    )
    assert seen_connect["url"].endswith("/api-ws/v1/inference")
    assert seen_connect["headers"]["Authorization"] == "Bearer sk-test-ws-tts"
    assert [m["header"]["action"] for m in sent_frames] == [
        "run-task",
        "continue-task",
        "finish-task",
    ]
    assert sent_frames[0]["payload"]["model"] == "qwen-audio-3.1-tts-flash"
    assert sent_frames[0]["payload"]["parameters"]["voice"] == "longanlingxin_v3.1"
    assert sent_frames[1]["payload"]["input"]["text"] == "测试流式合成"
    assert sr == 16000
    assert len(pcm) == 320 * 2


@pytest.mark.anyio
async def test_tts_dashscope_url_synthesis():
    pcm24 = struct.pack("<480h", *([500] * 480))
    wav_bytes = _make_wav(pcm24, sample_rate=24000)
    seen = {}

    def handler(request: httpx.Request) -> httpx.Response:
        if request.method == "POST":
            seen["body"] = json.loads(request.content)
            return httpx.Response(
                200,
                json={"output": {"audio": {"url": "https://cdn.example/out.wav"}}},
            )
        assert str(request.url) == "https://cdn.example/out.wav"
        return httpx.Response(200, content=wav_bytes)

    settings = TtsSettings(
        api_key="sk-test-tts",
        model="qwen-audio-3.1-tts-flash",
        endpoint="https://dashscope.example/generation",
        voice="Cherry",
    )
    req = TtsRequest(text="构建已经完成", sample_rate=16000)
    assert build_tts_payload(settings, req)["model"] == "qwen-audio-3.1-tts-flash"
    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        pcm, sr = await synthesize_pcm(settings, req, client=client)
    assert seen["body"]["model"] == "qwen-audio-3.1-tts-flash"
    assert seen["body"]["input"]["text"] == "构建已经完成"
    assert seen["body"]["input"]["voice"] == "Cherry"
    assert sr == 16000
    assert len(pcm) == 320 * 2


def test_reply_webhook_pushes_text_then_streams_tts_pcm(walkie_client, monkeypatch):
    sample_pcm = b"\x01\x02" * 1600  # 3200 bytes = 0.1s @ 16kHz

    async def fake_synthesize_pcm(settings, body, client=None):
        assert body.text == "全部测试已通过"
        return sample_pcm, 16000

    monkeypatch.setattr("gateway.app.synthesize_pcm", fake_synthesize_pcm)

    def responder(msg: dict):
        if msg.get("path") == "/api/v1/tabs/t_a1/messages":
            return 200, {"tab_id": "t_a1", "pane_id": "p_a1", "receipt": {"queued": True}}
        return None

    agent = FakeAgent(
        walkie_client,
        TOKEN_A,
        "inst_a",
        [{"id": "t_a1", "pane_id": "p_a1", "title": "Codex", "agent": "codex"}],
        responder=responder,
    )
    try:
        agent.configure(walkie_client, {KEY: group(members=(TOKEN_A,), permissions=ALL)})
        with walkie_client.websocket_connect(
            f"/ws/client?token={TOKEN_A}&device_id=wt_tts_1"
        ) as ws:
            assert ws.receive_json()["type"] == "connected"
            ws.send_json(
                {
                    "type": "voice.text",
                    "id": "v_tts",
                    "tab_id": "t_a1",
                    "text": "跑一下测试",
                }
            )
            res = ws.receive_json()
            assert res["ok"] is True
            reply_id = res["reply_id"]

            post_res = walkie_client.post(
                f"/otty/reply/{reply_id}",
                json={"text": "全部测试已通过", "agent": "Codex"},
            )
            assert post_res.status_code == 200
            body = post_res.json()
            assert body["delivered"] is True
            assert body["tts_scheduled"] is True

            # 1. Text arrives immediately
            text_ev = ws.receive_json()
            assert text_ev["event"] == "device.reply"
            assert text_ev["text"] == "全部测试已通过"

            # 2. Followed by TTS start -> binary PCM chunks -> TTS end
            tts_start = ws.receive_json()
            assert tts_start["event"] == "device.tts.start"
            assert tts_start["id"] == text_ev["id"]
            assert tts_start["sample_rate"] == 16000
            assert tts_start["total_bytes"] == len(sample_pcm)

            pcm_received = bytearray()
            while True:
                frame = ws.receive()
                if "bytes" in frame and frame["bytes"] is not None:
                    pcm_received.extend(frame["bytes"])
                elif "text" in frame and frame["text"] is not None:
                    end_ev = json.loads(frame["text"])
                    assert end_ev["event"] == "device.tts.end"
                    assert end_ev["id"] == text_ev["id"]
                    break
            assert bytes(pcm_received) == sample_pcm
    finally:
        agent.close()
