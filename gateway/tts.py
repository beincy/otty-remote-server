"""Text-to-speech proxy and WAV->PCM16 helper for the AI Walkie-Talkie.

Uses Alibaba Cloud DashScope ``qwen-audio-3.1-tts-flash`` on the same
multimodal-generation endpoint and ``DASHSCOPE_API_KEY`` as ``gateway/asr.py``.

Environment variables:

- ``DASHSCOPE_API_KEY`` (required to synthesize on the gateway; falls back to
  local Otty Server ``POST /api/v1/tts`` when unset)
- ``OTTY_TTS_ENABLED`` (default ``1``; set ``0`` to disable auto TTS push)
- ``OTTY_TTS_MODEL`` (default ``qwen-audio-3.1-tts-flash``)
- ``OTTY_TTS_ENDPOINT`` (defaults to ``OTTY_ASR_ENDPOINT`` or DashScope Beijing
  multimodal-generation URL)
- ``OTTY_TTS_VOICE`` (default ``Cherry``)
- ``OTTY_TTS_LANGUAGE`` (default ``Auto``)
"""

from __future__ import annotations

import base64
import binascii
import os
import struct
from dataclasses import dataclass
from typing import Any

import httpx
from fastapi import HTTPException
from pydantic import BaseModel, Field

from .asr import DEFAULT_ASR_ENDPOINT

DEFAULT_TTS_MODEL = "qwen-audio-3.1-tts-flash"
DEFAULT_TTS_VOICE = "Cherry"
DEFAULT_TTS_LANGUAGE = "Auto"
DEFAULT_TTS_SAMPLE_RATE = 16000
MAX_TTS_TEXT_CHARS = 500
MAX_TTS_AUDIO_BYTES = 4 * 1024 * 1024
_FALSY = {"0", "false", "no", "off"}


@dataclass(frozen=True)
class TtsSettings:
    api_key: str = ""
    model: str = DEFAULT_TTS_MODEL
    endpoint: str = DEFAULT_ASR_ENDPOINT
    voice: str = DEFAULT_TTS_VOICE
    language: str = DEFAULT_TTS_LANGUAGE
    auto_push: bool = True
    timeout: float = 30.0

    @property
    def enabled(self) -> bool:
        return self.auto_push and bool(self.api_key.strip())

    @classmethod
    def from_env(cls) -> TtsSettings:
        auto_raw = (os.getenv("OTTY_TTS_ENABLED") or "1").strip().lower()
        endpoint = (
            os.getenv("OTTY_TTS_ENDPOINT")
            or os.getenv("OTTY_ASR_ENDPOINT")
            or DEFAULT_ASR_ENDPOINT
        ).strip()
        return cls(
            api_key=(os.getenv("DASHSCOPE_API_KEY") or "").strip(),
            model=(os.getenv("OTTY_TTS_MODEL") or DEFAULT_TTS_MODEL).strip(),
            endpoint=endpoint,
            voice=(os.getenv("OTTY_TTS_VOICE") or DEFAULT_TTS_VOICE).strip(),
            language=(os.getenv("OTTY_TTS_LANGUAGE") or DEFAULT_TTS_LANGUAGE).strip(),
            auto_push=auto_raw not in _FALSY,
        )


class TtsRequest(BaseModel):
    text: str = Field(min_length=1, max_length=MAX_TTS_TEXT_CHARS)
    voice: str | None = Field(default=None, max_length=64)
    language_type: str | None = Field(default=None, max_length=32)
    sample_rate: int = Field(default=DEFAULT_TTS_SAMPLE_RATE, ge=8000, le=48000)


class TtsResult(BaseModel):
    audio: str  # base64 raw 16-bit mono little-endian PCM
    format: str = "pcm"
    sample_rate: int = DEFAULT_TTS_SAMPLE_RATE
    channels: int = 1
    bits: int = 16
    model: str = DEFAULT_TTS_MODEL


def parse_wav_pcm16(raw: bytes, fallback_sr: int = 24000) -> tuple[bytes, int]:
    """Extract mono 16-bit LE PCM and sample rate from a WAV file (or raw PCM fallback)."""
    if len(raw) < 12 or raw[:4] != b"RIFF" or raw[8:12] != b"WAVE":
        pcm = raw[: len(raw) - (len(raw) % 2)]
        return pcm, fallback_sr

    sample_rate = fallback_sr
    channels = 1
    bits = 16
    data_bytes = b""
    offset = 12
    total = len(raw)
    while offset + 8 <= total:
        chunk_id = raw[offset : offset + 4]
        chunk_size = struct.unpack_from("<I", raw, offset + 4)[0]
        chunk_start = offset + 8
        chunk_end = min(total, chunk_start + chunk_size)
        if chunk_id == b"fmt " and chunk_end - chunk_start >= 16:
            _fmt, ch, sr, _br, _ba, bps = struct.unpack_from("<HHIIHH", raw, chunk_start)
            channels = max(1, int(ch))
            sample_rate = int(sr) if sr > 0 else fallback_sr
            bits = int(bps)
        elif chunk_id == b"data":
            # Streaming WAV headers sometimes report 0xFFFFFFFF for unknown size.
            if chunk_size == 0xFFFFFFFF or chunk_start + chunk_size > total:
                data_bytes = raw[chunk_start:]
            else:
                data_bytes = raw[chunk_start:chunk_end]
            break
        offset = chunk_start + chunk_size + (chunk_size & 1)

    if bits != 16 or not data_bytes:
        pcm = data_bytes[: len(data_bytes) - (len(data_bytes) % 2)]
        return pcm, sample_rate

    if channels == 1:
        return data_bytes[: len(data_bytes) - (len(data_bytes) % 2)], sample_rate

    # Downmix multi-channel 16-bit PCM to mono by averaging channels.
    frame_bytes = channels * 2
    n_frames = len(data_bytes) // frame_bytes
    mono = bytearray(n_frames * 2)
    for i in range(n_frames):
        acc = 0
        base = i * frame_bytes
        for c in range(channels):
            acc += struct.unpack_from("<h", data_bytes, base + c * 2)[0]
        struct.pack_into("<h", mono, i * 2, int(acc / channels))
    return bytes(mono), sample_rate


def resample_pcm16_mono(pcm: bytes, src_rate: int, dst_rate: int) -> bytes:
    """Linear-interpolation resampler for mono 16-bit signed LE PCM."""
    if not pcm or src_rate <= 0 or dst_rate <= 0 or src_rate == dst_rate:
        return pcm
    src_count = len(pcm) // 2
    if src_count < 2:
        return pcm
    dst_count = max(1, round(src_count * dst_rate / src_rate))
    samples = struct.unpack(f"<{src_count}h", pcm[: src_count * 2])
    out = bytearray(dst_count * 2)
    ratio = (src_count - 1) / max(1, dst_count - 1) if dst_count > 1 else 0.0
    for i in range(dst_count):
        pos = i * ratio
        idx = int(pos)
        frac = pos - idx
        if idx + 1 < src_count:
            val = round(samples[idx] * (1.0 - frac) + samples[idx + 1] * frac)
        else:
            val = samples[-1]
        if val > 32767:
            val = 32767
        elif val < -32768:
            val = -32768
        struct.pack_into("<h", out, i * 2, val)
    return bytes(out)


def build_tts_payload(settings: TtsSettings, body: TtsRequest) -> dict[str, Any]:
    voice = (body.voice or settings.voice or DEFAULT_TTS_VOICE).strip()
    language = (body.language_type or settings.language or DEFAULT_TTS_LANGUAGE).strip()
    return {
        "model": settings.model,
        "input": {
            "text": body.text.strip(),
            "voice": voice,
            "language_type": language,
        },
    }


def extract_audio_source(payload: Any) -> tuple[str, str]:
    """Return ``(audio_url, audio_b64)`` from DashScope multimodal-generation response."""
    if not isinstance(payload, dict):
        return "", ""
    output = payload.get("output") or {}
    if not isinstance(output, dict):
        return "", ""
    audio = output.get("audio")
    if isinstance(audio, dict):
        url = audio.get("url") if isinstance(audio.get("url"), str) else ""
        data = audio.get("data") if isinstance(audio.get("data"), str) else ""
        if url or data:
            return url.strip(), data.strip()
    choices = output.get("choices")
    if isinstance(choices, list) and choices:
        msg = (choices[0] or {}).get("message") or {}
        if isinstance(msg, dict):
            msg_audio = msg.get("audio")
            if isinstance(msg_audio, dict):
                url = msg_audio.get("url") if isinstance(msg_audio.get("url"), str) else ""
                data = msg_audio.get("data") if isinstance(msg_audio.get("data"), str) else ""
                if url or data:
                    return url.strip(), data.strip()
    return "", ""


async def synthesize_pcm(
    settings: TtsSettings,
    body: TtsRequest,
    client: httpx.AsyncClient | None = None,
) -> tuple[bytes, int]:
    """Call DashScope Qwen TTS and return ``(pcm16_mono_bytes, target_sample_rate)``."""
    if not settings.api_key.strip():
        raise HTTPException(503, "TTS is not configured (set DASHSCOPE_API_KEY)")
    headers = {
        "Authorization": f"Bearer {settings.api_key}",
        "Content-Type": "application/json",
        "X-DashScope-SSE": "disable",
    }
    owns_client = client is None
    client = client or httpx.AsyncClient(timeout=settings.timeout)
    try:
        res = await client.post(
            settings.endpoint, json=build_tts_payload(settings, body), headers=headers
        )
        try:
            payload = res.json()
        except ValueError:
            payload = {}
        if res.status_code >= 400:
            message = payload.get("message") if isinstance(payload, dict) else None
            raise HTTPException(
                502, f"TTS failed ({res.status_code}): {message or res.text[:200]}"
            )
        audio_url, audio_b64 = extract_audio_source(payload)
        raw_audio = b""
        if audio_b64:
            if audio_b64.startswith("data:"):
                audio_b64 = audio_b64.split(",", 1)[-1]
            try:
                raw_audio = base64.b64decode(audio_b64, validate=True)
            except (binascii.Error, ValueError) as exc:
                raise HTTPException(502, f"TTS returned invalid base64 audio: {exc}") from exc
        elif audio_url:
            dl = await client.get(audio_url)
            if dl.status_code >= 400:
                raise HTTPException(
                    502, f"TTS audio download failed ({dl.status_code})"
                )
            raw_audio = dl.content
        else:
            raise HTTPException(502, "TTS response contained no audio data or URL")
    except httpx.HTTPError as exc:
        raise HTTPException(502, f"TTS service unreachable: {exc}") from exc
    finally:
        if owns_client:
            await client.aclose()

    if not raw_audio or len(raw_audio) > MAX_TTS_AUDIO_BYTES:
        raise HTTPException(502, "TTS audio is empty or exceeds size limit")

    pcm, src_rate = parse_wav_pcm16(raw_audio, fallback_sr=24000)
    if not pcm:
        raise HTTPException(502, "TTS audio contained no PCM samples")
    target_rate = body.sample_rate or DEFAULT_TTS_SAMPLE_RATE
    if src_rate != target_rate:
        pcm = resample_pcm16_mono(pcm, src_rate, target_rate)
    return pcm, target_rate


async def synthesize(
    settings: TtsSettings,
    body: TtsRequest,
    client: httpx.AsyncClient | None = None,
) -> TtsResult:
    pcm, sr = await synthesize_pcm(settings, body, client=client)
    return TtsResult(
        audio=base64.b64encode(pcm).decode("ascii"),
        format="pcm",
        sample_rate=sr,
        channels=1,
        bits=16,
        model=settings.model,
    )
