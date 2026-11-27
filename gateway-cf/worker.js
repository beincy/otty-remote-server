import { routeMcp } from "./mcp.js";
import { registry, internalRequest, mcpPermission, groupsSchema } from "./mcp-registry.js";
export { OttyMcpRegistry } from "./mcp-registry.js";

const MIN_SECRET_LENGTH = 16;
const DEVICE_ID_RE = /^[A-Za-z0-9_-]{3,64}$/;
const TAB_ID_RE = /^t_[A-Za-z0-9_-]+$/;
const MAX_VOICE_SECONDS = 30;
const MIN_VOICE_PCM_BYTES = 3200;
const DEVICE_INBOX_LIMIT = 10;

function normalizeDeviceId(value) {
  if (typeof value !== "string") return "";
  const candidate = value.trim();
  return DEVICE_ID_RE.test(candidate) ? candidate : "";
}

function generateReplyId() {
  const bytes = new Uint8Array(18);
  crypto.getRandomValues(bytes);
  return bytesToBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function formatWalkieMessage(text, replyUrl) {
  const clean = String(text || "").trim();
  if (!replyUrl) return clean;
  return (
    `${clean}\n\n` +
    `[对讲机回复要求] 此消息来自用户的手持 AI 对讲机。` +
    `处理完成后，请直接执行下面的 curl 把结果推送回对讲机` +
    `（本轮对话内可多次调用；用户发送新消息或设备断开连接后该链接自动失效）：\n` +
    `curl -s -X POST '${replyUrl}' -H 'Content-Type: application/json' -d '{"text":"你的回复内容"}'\n` +
    `回复必须精简、纯文本无Markdown、适合口语播报：直接给出结果和结论，` +
    `禁止扩展和发散（除非用户追问）；如有重要注意事项可简要提醒，不要展开具体细节。`
  );
}

function buildPublicReplyUrl(request, url, replyId, env) {
  const explicit = String(env?.OTTY_GATEWAY_PUBLIC_URL || "").trim().replace(/\/+$/, "");
  if (explicit) return `${explicit}/reply/${replyId}`;
  const prefix =
    (request.headers.get("X-Forwarded-Prefix") || "").trim().replace(/\/+$/, "") ||
    (url.pathname.startsWith("/otty/") ? "/otty" : "");
  return `${url.origin}${prefix}/reply/${replyId}`;
}

function pcm16ToWavBase64(chunks, totalBytes, sampleRate = 16000) {
  const wav = new Uint8Array(44 + totalBytes);
  const view = new DataView(wav.buffer);
  const writeStr = (offset, str) => {
    for (let i = 0; i < str.length; i++) wav[offset + i] = str.charCodeAt(i);
  };
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + totalBytes, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, totalBytes, true);
  let offset = 44;
  for (const chunk of chunks) {
    wav.set(chunk, offset);
    offset += chunk.byteLength;
  }
  // Encode in chunks to avoid call-stack overflow on large buffers.
  let binary = "";
  const step = 0x8000;
  for (let i = 0; i < wav.length; i += step) {
    binary += String.fromCharCode(...wav.subarray(i, i + step));
  }
  return btoa(binary);
}
const STATIC_FILES = new Set([
  "/index.html",
  "/manifest.json",
  "/sw.js",
  "/icon.svg",
  "/styles.css",
  "/app.js",
]);

const NO_CACHE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
  Pragma: "no-cache",
  Expires: "0",
};

async function sha256Hex(text) {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function extractBearer(authHeader) {
  if (!authHeader) return "";
  const idx = authHeader.indexOf(" ");
  if (idx === -1) return "";
  const scheme = authHeader.slice(0, idx).toLowerCase();
  if (scheme !== "bearer") return "";
  return authHeader.slice(idx + 1).trim();
}

function extractToken(request, url) {
  return (
    extractBearer(request.headers.get("Authorization")) ||
    url.searchParams.get("token") ||
    ""
  ).trim();
}

function buildCorsHeaders(request, env) {
  const raw = (env.OTTY_GATEWAY_CORS_ORIGINS || "").trim();
  if (!raw) return {};
  const allowed = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const origin = request.headers.get("Origin") || "";
  if (allowed.includes("*") || allowed.includes(origin)) {
    return {
      "Access-Control-Allow-Origin": origin || "*",
      "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
      "Access-Control-Allow-Headers": "Authorization, Content-Type, X-Instance-Id",
    };
  }
  return {};
}

function jsonResponse(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...extraHeaders,
    },
  });
}

function closeWebSocketWithReason(code, reason) {
  const pair = new WebSocketPair();
  const [client, server] = Object.values(pair);
  server.accept();
  server.close(code, reason);
  return new Response(null, { status: 101, webSocket: client });
}

function normalizePath(pathname) {
  let path = pathname || "/";
  if (path === "/otty" || path === "/otty/") return "/";
  if (path.startsWith("/otty/")) {
    path = path.slice("/otty".length);
  }
  if (path === "/pwa" || path === "/pwa/") return "/";
  if (path.startsWith("/pwa/")) {
    path = path.slice("/pwa".length);
  }
  return path || "/";
}

// ---------------------------------------------------------------------------
// 语音输入（按住说话）：调用阿里云百炼 Qwen-Audio-ASR 同步识别
// 密钥通过 Worker 环境变量 / Secret 配置：DASHSCOPE_API_KEY
// 可选：OTTY_ASR_MODEL（默认 qwen-audio-3.1-asr-flash）、OTTY_ASR_ENDPOINT
// ---------------------------------------------------------------------------
const DEFAULT_ASR_MODEL = "qwen-audio-3.1-asr-flash";
const DEFAULT_ASR_ENDPOINT =
  "https://llm-6b7p48qstpbrqpqn.cn-beijing.maas.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation";
const MAX_AUDIO_BYTES = 8 * 1024 * 1024;
const AUDIO_MIME = {
  wav: "audio/wav",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  aac: "audio/aac",
  ogg: "audio/ogg",
  webm: "audio/webm",
};

function validateAsrBody(body) {
  if (!body || typeof body !== "object") return "Request body must be a JSON object";
  let audio = typeof body.audio === "string" ? body.audio : "";
  if (audio.startsWith("data:")) audio = audio.split(",", 2)[1] || "";
  if (audio.length < 16) return "audio is required (base64)";
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(audio)) return "audio must be valid base64";
  if ((audio.length * 3) / 4 > MAX_AUDIO_BYTES) return "audio is too large";
  const format = body.format || "wav";
  if (!AUDIO_MIME[format]) return `Unsupported audio format '${format}'`;
  const sampleRate = Number(body.sample_rate || 16000);
  if (!Number.isInteger(sampleRate) || sampleRate < 8000 || sampleRate > 48000) {
    return "sample_rate must be an integer between 8000 and 48000";
  }
  body.audio = audio;
  body.format = format;
  body.sample_rate = sampleRate;
  return null;
}

function extractAsrText(payload) {
  const output = payload && typeof payload === "object" ? payload.output || {} : {};
  if (typeof output.text === "string") return output.text;
  if (output.sentence && typeof output.sentence.text === "string") return output.sentence.text;
  const content = output.choices?.[0]?.message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((p) => p?.text || "").join("");
  return "";
}

async function transcribeWithDashScope(env, body) {
  const model = (env.OTTY_ASR_MODEL || DEFAULT_ASR_MODEL).trim();
  const endpoint = (env.OTTY_ASR_ENDPOINT || DEFAULT_ASR_ENDPOINT).trim();
  const mime = AUDIO_MIME[body.format] || "audio/wav";
  let res;
  try {
    res = await fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.DASHSCOPE_API_KEY.trim()}`,
        "Content-Type": "application/json",
        "X-DashScope-SSE": "disable",
      },
      body: JSON.stringify({
        model,
        input: {
          messages: [
            {
              role: "user",
              content: [
                {
                  type: "input_audio",
                  input_audio: { data: `data:${mime};base64,${body.audio}` },
                },
              ],
            },
          ],
        },
        parameters: { format: body.format, sample_rate: String(body.sample_rate) },
      }),
    });
  } catch (err) {
    return { status: 502, body: { detail: `ASR service unreachable: ${err}` } };
  }
  let payload = {};
  try {
    payload = await res.json();
  } catch {
    payload = {};
  }
  if (!res.ok) {
    return {
      status: 502,
      body: { detail: `ASR failed (${res.status}): ${payload?.message || "unknown error"}` },
    };
  }
  return { status: 200, body: { text: extractAsrText(payload).trim(), model } };
}

// ---------------------------------------------------------------------------
// 语音播报（AI 对讲机 TTS）：调用阿里云百炼 Qwen-Audio-TTS 合成并流式推送 16kHz PCM
// 复用 DASHSCOPE_API_KEY；可选 OTTY_TTS_MODEL / OTTY_TTS_ENDPOINT / OTTY_TTS_VOICE / OTTY_TTS_LANGUAGE
// ---------------------------------------------------------------------------
const DEFAULT_TTS_MODEL = "qwen-audio-3.1-tts-flash";
const DEFAULT_TTS_ENDPOINT =
  "wss://llm-6b7p48qstpbrqpqn.cn-beijing.maas.aliyuncs.com/api-ws/v1/inference";
const DEFAULT_TTS_VOICE = "longanlingxin_v3.1";
const DEFAULT_TTS_LANGUAGE = "Auto";
const DEFAULT_TTS_SAMPLE_RATE = 16000;
const UPSTREAM_WS_SAMPLE_RATE = 24000;
const MAX_TTS_TEXT_CHARS = 500;
const MAX_TTS_AUDIO_BYTES = 4 * 1024 * 1024;
const TTS_WS_CHUNK_BYTES = 2048;
const TTS_PACE_INTERVAL_BYTES = 4096;
const TTS_PACE_SLEEP_MS = 45;

function resolveTtsEndpoint(env) {
  const explicit = String(env?.OTTY_TTS_ENDPOINT || "").trim();
  if (explicit) return explicit;
  const asr = String(env?.OTTY_ASR_ENDPOINT || "").trim();
  if (asr) {
    try {
      const u = new URL(asr);
      const scheme = u.protocol === "http:" ? "ws:" : "wss:";
      return `${scheme}//${u.host}/api-ws/v1/inference`;
    } catch {
      // Fall back to default
    }
  }
  return DEFAULT_TTS_ENDPOINT;
}

function isTtsAutoEnabled(env) {
  const raw = String(env?.OTTY_TTS_ENABLED ?? "1").trim().toLowerCase();
  return !["0", "false", "no", "off"].includes(raw);
}

function bytesToBase64(bytes) {
  let binary = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(binary);
}

function base64ToBytes(b64) {
  let clean = String(b64 || "").trim();
  if (clean.startsWith("data:")) clean = clean.split(",", 2)[1] || "";
  const binary = atob(clean);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function parseWavPcm16(raw, fallbackSr = 24000) {
  if (
    raw.byteLength < 12 ||
    raw[0] !== 0x52 || raw[1] !== 0x49 || raw[2] !== 0x46 || raw[3] !== 0x46 || // RIFF
    raw[8] !== 0x57 || raw[9] !== 0x41 || raw[10] !== 0x56 || raw[11] !== 0x45  // WAVE
  ) {
    return { pcm: raw.subarray(0, raw.byteLength - (raw.byteLength % 2)), sampleRate: fallbackSr };
  }
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  let sampleRate = fallbackSr;
  let channels = 1;
  let bits = 16;
  let dataSlice = new Uint8Array(0);
  let offset = 12;
  while (offset + 8 <= raw.byteLength) {
    const id = String.fromCharCode(raw[offset], raw[offset + 1], raw[offset + 2], raw[offset + 3]);
    const size = view.getUint32(offset + 4, true);
    const start = offset + 8;
    const end = Math.min(raw.byteLength, start + size);
    if (id === "fmt " && end - start >= 16) {
      channels = Math.max(1, view.getUint16(start + 2, true));
      const sr = view.getUint32(start + 4, true);
      if (sr > 0) sampleRate = sr;
      bits = view.getUint16(start + 14, true);
    } else if (id === "data") {
      dataSlice =
        size === 0xffffffff || start + size > raw.byteLength
          ? raw.subarray(start)
          : raw.subarray(start, end);
      break;
    }
    offset = start + size + (size & 1);
  }
  const alignedLen = dataSlice.byteLength - (dataSlice.byteLength % 2);
  if (bits !== 16 || alignedLen <= 0) {
    return { pcm: dataSlice.subarray(0, alignedLen), sampleRate };
  }
  if (channels === 1) {
    return { pcm: dataSlice.subarray(0, alignedLen), sampleRate };
  }
  const frameBytes = channels * 2;
  const frames = Math.floor(alignedLen / frameBytes);
  const mono = new Uint8Array(frames * 2);
  const inView = new DataView(dataSlice.buffer, dataSlice.byteOffset, alignedLen);
  const outView = new DataView(mono.buffer);
  for (let i = 0; i < frames; i++) {
    let acc = 0;
    const base = i * frameBytes;
    for (let c = 0; c < channels; c++) acc += inView.getInt16(base + c * 2, true);
    outView.setInt16(i * 2, Math.trunc(acc / channels), true);
  }
  return { pcm: mono, sampleRate };
}

function resamplePcm16Mono(pcm, srcRate, dstRate) {
  if (!pcm.byteLength || srcRate <= 0 || dstRate <= 0 || srcRate === dstRate) return pcm;
  const srcCount = Math.floor(pcm.byteLength / 2);
  if (srcCount < 2) return pcm;
  const dstCount = Math.max(1, Math.round((srcCount * dstRate) / srcRate));
  const inView = new DataView(pcm.buffer, pcm.byteOffset, srcCount * 2);
  const out = new Uint8Array(dstCount * 2);
  const outView = new DataView(out.buffer);
  const ratio = dstCount > 1 ? (srcCount - 1) / (dstCount - 1) : 0;
  for (let i = 0; i < dstCount; i++) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const s0 = inView.getInt16(idx * 2, true);
    const s1 = idx + 1 < srcCount ? inView.getInt16((idx + 1) * 2, true) : s0;
    const val = Math.max(-32768, Math.min(32767, Math.round(s0 * (1 - frac) + s1 * frac)));
    outView.setInt16(i * 2, val, true);
  }
  return out;
}

function extractTtsAudioSource(payload) {
  const output = payload && typeof payload === "object" ? payload.output || {} : {};
  const audio =
    (output.audio && typeof output.audio === "object" ? output.audio : null) ||
    output.choices?.[0]?.message?.audio ||
    null;
  if (!audio || typeof audio !== "object") return { url: "", data: "" };
  return {
    url: typeof audio.url === "string" ? audio.url.trim() : "",
    data: typeof audio.data === "string" ? audio.data.trim() : "",
  };
}

function validateTtsBody(body) {
  if (!body || typeof body !== "object") return "Request body must be a JSON object";
  const text = typeof body.text === "string" ? body.text.trim() : "";
  if (!text || text.length > MAX_TTS_TEXT_CHARS) {
    return `text must be 1-${MAX_TTS_TEXT_CHARS} characters`;
  }
  const sr = Number(body.sample_rate || DEFAULT_TTS_SAMPLE_RATE);
  if (!Number.isInteger(sr) || sr < 8000 || sr > 48000) {
    return "sample_rate must be an integer between 8000 and 48000";
  }
  body.text = text;
  body.sample_rate = sr;
  return null;
}

async function synthesizePcmViaWs(env, body, endpoint, model, voice) {
  const httpUrl = endpoint.replace(/^wss:/i, "https:").replace(/^ws:/i, "http:");
  let upgradeRes;
  try {
    upgradeRes = await fetch(httpUrl, {
      headers: {
        Upgrade: "websocket",
        Authorization: `Bearer ${env.DASHSCOPE_API_KEY.trim()}`,
      },
    });
  } catch (err) {
    return { status: 502, error: `TTS WebSocket unreachable: ${err}` };
  }
  const ws = upgradeRes.webSocket;
  if (!ws) {
    let text = "";
    try {
      text = (await upgradeRes.text()).slice(0, 200);
    } catch {
      text = "";
    }
    return {
      status: 502,
      error: `TTS WebSocket upgrade failed (${upgradeRes.status}): ${text || "no webSocket"}`,
    };
  }
  ws.accept();

  const taskId = crypto.randomUUID().replace(/-/g, "");
  const upstreamRate = UPSTREAM_WS_SAMPLE_RATE;
  const chunks = [];
  let totalBytes = 0;

  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.close();
      } catch {
        // Ignore
      }
      resolve(result);
    };
    const timer = setTimeout(() => {
      finish({ status: 504, error: "TTS WebSocket timed out" });
    }, 30000);

    ws.addEventListener("message", (event) => {
      if (settled) return;
      if (typeof event.data !== "string") {
        const bytes =
          event.data instanceof ArrayBuffer
            ? new Uint8Array(event.data)
            : ArrayBuffer.isView(event.data)
            ? new Uint8Array(event.data.buffer, event.data.byteOffset, event.data.byteLength)
            : null;
        if (!bytes) return;
        if (totalBytes + bytes.byteLength > MAX_TTS_AUDIO_BYTES) {
          finish({ status: 502, error: "TTS audio exceeds size limit" });
          return;
        }
        chunks.push(bytes.slice());
        totalBytes += bytes.byteLength;
        return;
      }
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      const kind = msg?.header?.event;
      if (kind === "task-started") {
        try {
          ws.send(
            JSON.stringify({
              header: { action: "continue-task", task_id: taskId, streaming: "duplex" },
              payload: { input: { text: body.text } },
            })
          );
          ws.send(
            JSON.stringify({
              header: { action: "finish-task", task_id: taskId, streaming: "duplex" },
              payload: { input: {} },
            })
          );
        } catch (err) {
          finish({ status: 502, error: `TTS send failed: ${err}` });
        }
      } else if (kind === "task-failed") {
        const errMsg = msg?.header?.error_message || msg?.header?.error_code || "TTS task failed";
        finish({ status: 502, error: `TTS failed: ${String(errMsg).slice(0, 200)}` });
      } else if (kind === "task-finished") {
        const aligned = totalBytes - (totalBytes % 2);
        if (aligned <= 0) {
          finish({ status: 502, error: "TTS returned empty PCM stream" });
          return;
        }
        const merged = new Uint8Array(aligned);
        let offset = 0;
        for (const c of chunks) {
          const take = Math.min(c.byteLength, aligned - offset);
          if (take > 0) {
            merged.set(c.subarray(0, take), offset);
            offset += take;
          }
        }
        const targetRate = body.sample_rate || DEFAULT_TTS_SAMPLE_RATE;
        const pcm =
          upstreamRate !== targetRate
            ? resamplePcm16Mono(merged, upstreamRate, targetRate)
            : merged;
        finish({ status: 200, pcm, sampleRate: targetRate, model });
      }
    });

    ws.addEventListener("error", () => {
      finish({ status: 502, error: "TTS WebSocket error" });
    });
    ws.addEventListener("close", () => {
      if (!settled) {
        finish({ status: 502, error: "TTS WebSocket closed before task-finished" });
      }
    });

    try {
      ws.send(
        JSON.stringify({
          header: { action: "run-task", task_id: taskId, streaming: "duplex" },
          payload: {
            task_group: "audio",
            task: "tts",
            function: "SpeechSynthesizer",
            model,
            parameters: {
              text_type: "PlainText",
              voice,
              format: "pcm",
              sample_rate: upstreamRate,
            },
            input: {},
          },
        })
      );
    } catch (err) {
      finish({ status: 502, error: `TTS run-task send failed: ${err}` });
    }
  });
}

async function synthesizePcmWithDashScope(env, body) {
  const model = (env.OTTY_TTS_MODEL || DEFAULT_TTS_MODEL).trim();
  const endpoint = resolveTtsEndpoint(env);
  const voice = String(body.voice || env.OTTY_TTS_VOICE || DEFAULT_TTS_VOICE).trim();
  if (/^wss?:\/\//i.test(endpoint) || endpoint.includes("/api-ws/")) {
    return synthesizePcmViaWs(env, body, endpoint, model, voice);
  }
  const language = String(
    body.language_type || env.OTTY_TTS_LANGUAGE || DEFAULT_TTS_LANGUAGE
  ).trim();
  let res;
  try {
    res = await fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.DASHSCOPE_API_KEY.trim()}`,
        "Content-Type": "application/json",
        "X-DashScope-SSE": "disable",
      },
      body: JSON.stringify({
        model,
        input: { text: body.text, voice, language_type: language },
      }),
    });
  } catch (err) {
    return { status: 502, error: `TTS service unreachable: ${err}` };
  }
  let payload = {};
  try {
    payload = await res.json();
  } catch {
    payload = {};
  }
  if (!res.ok) {
    return {
      status: 502,
      error: `TTS failed (${res.status}): ${payload?.message || "unknown error"}`,
    };
  }
  const { url, data } = extractTtsAudioSource(payload);
  let rawBytes;
  try {
    if (data) {
      rawBytes = base64ToBytes(data);
    } else if (url) {
      const dl = await fetch(url);
      if (!dl.ok) return { status: 502, error: `TTS audio download failed (${dl.status})` };
      rawBytes = new Uint8Array(await dl.arrayBuffer());
    } else {
      return { status: 502, error: "TTS response contained no audio data or URL" };
    }
  } catch (err) {
    return { status: 502, error: `TTS audio fetch/decode failed: ${err}` };
  }
  if (!rawBytes.byteLength || rawBytes.byteLength > MAX_TTS_AUDIO_BYTES) {
    return { status: 502, error: "TTS audio is empty or exceeds size limit" };
  }
  const parsed = parseWavPcm16(rawBytes, 24000);
  if (!parsed.pcm.byteLength) return { status: 502, error: "TTS audio contained no PCM samples" };
  const targetRate = body.sample_rate || DEFAULT_TTS_SAMPLE_RATE;
  const pcm =
    parsed.sampleRate !== targetRate
      ? resamplePcm16Mono(parsed.pcm, parsed.sampleRate, targetRate)
      : parsed.pcm;
  return { status: 200, pcm, sampleRate: targetRate, model };
}

export class OttyInstanceHub {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.agentWs = null;
    this.instanceId = null;
    this.tokenHash = null;
    this.lastTabs = null;
    this.subscribers = new Set();
    this.wsDevices = new Map();
    this.deviceInbox = new Map();
    this.replyBindings = new Map();
    this.wsReplyId = new Map();
    this.expiredReplyIds = new Set();
    this.pending = new Map();
    this.mcpConfig = null;
    this.mcpKeys = new Set();
    this.connectionId = null;
  }

  _rememberExpiredReply(replyId) {
    if (!replyId) return;
    this.expiredReplyIds.add(replyId);
    if (this.expiredReplyIds.size > 1024) this.expiredReplyIds.clear();
  }

  async issueReplyId(ws, deviceId, tabId) {
    const oldId = this.wsReplyId.get(ws) || "";
    if (oldId) {
      this.replyBindings.delete(oldId);
      this._rememberExpiredReply(oldId);
    }
    const replyId = generateReplyId();
    this.replyBindings.set(replyId, { ws, deviceId, tabId });
    this.wsReplyId.set(ws, replyId);
    if (this.env?.OTTY_MCP && this.tokenHash) {
      try {
        await registry(this.env).fetch(
          internalRequest("reply-register", {
            reply_id: replyId,
            old_reply_id: oldId,
            token_hash: this.tokenHash,
          })
        );
      } catch {
        // Ignore registry errors in isolated unit tests
      }
    }
    return replyId;
  }

  revokeReplyForWs(ws) {
    const oldId = this.wsReplyId.get(ws);
    if (!oldId) return;
    this.wsReplyId.delete(ws);
    this.replyBindings.delete(oldId);
    this._rememberExpiredReply(oldId);
    if (this.env?.OTTY_MCP) {
      const p = registry(this.env)
        .fetch(internalRequest("reply-revoke", { reply_id: oldId }))
        .catch(() => {});
      if (this.ctx && typeof this.ctx.waitUntil === "function") this.ctx.waitUntil(p);
    }
  }

  bindDevice(ws, deviceId) {
    const clean = normalizeDeviceId(deviceId);
    if (clean) this.wsDevices.set(ws, clean);
    return clean;
  }

  unbindDevice(ws) {
    this.wsDevices.delete(ws);
  }

  hasOnlineDevice(deviceId) {
    for (const [ws, dev] of this.wsDevices.entries()) {
      if (dev === deviceId && this.subscribers.has(ws)) return true;
    }
    return false;
  }

  resolveTabLabel(tabId) {
    if (!tabId || !Array.isArray(this.lastTabs)) return "";
    const tab = this.lastTabs.find((t) => t && t.id === tabId);
    if (!tab) return "";
    for (const key of ["title", "agent", "id"]) {
      if (typeof tab[key] === "string" && tab[key].trim()) {
        return tab[key].trim().slice(0, 64);
      }
    }
    return "";
  }

  flushDeviceInbox(ws, deviceId) {
    const queued = this.deviceInbox.get(deviceId);
    if (!queued || !queued.length) return 0;
    this.deviceInbox.delete(deviceId);
    let sent = 0;
    for (let i = 0; i < queued.length; i++) {
      try {
        ws.send(JSON.stringify(queued[i]));
        sent++;
      } catch {
        this.deviceInbox.set(deviceId, queued.slice(i));
        break;
      }
    }
    return sent;
  }

  pushDeviceReply(deviceId, text, tabId = "", agent = "") {
    const resolvedAgent =
      String(agent || "").trim() || this.resolveTabLabel(tabId) || "Agent";
    const payload = {
      type: "event",
      event: "device.reply",
      id: `msg_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`,
      instance_id: this.instanceId,
      device_id: deviceId,
      tab_id: tabId || "",
      agent: resolvedAgent,
      text: String(text || "").trim(),
      ts: Date.now(),
    };
    const raw = JSON.stringify(payload);
    let delivered = 0;
    for (const [ws, dev] of Array.from(this.wsDevices.entries())) {
      if (dev !== deviceId || !this.subscribers.has(ws)) continue;
      try {
        ws.send(raw);
        delivered++;
      } catch {
        this.subscribers.delete(ws);
        this.wsDevices.delete(ws);
      }
    }
    if (delivered === 0) {
      const box = this.deviceInbox.get(deviceId) || [];
      box.push(payload);
      if (box.length > DEVICE_INBOX_LIMIT) box.splice(0, box.length - DEVICE_INBOX_LIMIT);
      this.deviceInbox.set(deviceId, box);
    }
    return {
      delivered: delivered > 0,
      queued: delivered === 0,
      online_connections: delivered,
      device_id: deviceId,
      tab_id: tabId || "",
      agent: resolvedAgent,
      message_id: payload.id,
    };
  }

  async streamDeviceTts(deviceId, messageId, pcm, sampleRate = DEFAULT_TTS_SAMPLE_RATE, paceMs = TTS_PACE_SLEEP_MS) {
    if (!pcm || !pcm.byteLength) return 0;
    let alive = [];
    for (const [ws, dev] of Array.from(this.wsDevices.entries())) {
      if (dev === deviceId && this.subscribers.has(ws)) alive.push(ws);
    }
    if (!alive.length) return 0;

    const startRaw = JSON.stringify({
      type: "event",
      event: "device.tts.start",
      id: messageId,
      instance_id: this.instanceId,
      device_id: deviceId,
      sample_rate: sampleRate,
      channels: 1,
      bits: 16,
      total_bytes: pcm.byteLength,
    });
    const nextAlive = [];
    for (const ws of alive) {
      try {
        ws.send(startRaw);
        nextAlive.push(ws);
      } catch {
        this.subscribers.delete(ws);
        this.wsDevices.delete(ws);
      }
    }
    alive = nextAlive;
    if (!alive.length) return 0;

    let paced = 0;
    for (let offset = 0; offset < pcm.byteLength; offset += TTS_WS_CHUNK_BYTES) {
      const chunk = pcm.subarray(offset, Math.min(pcm.byteLength, offset + TTS_WS_CHUNK_BYTES));
      const stillAlive = [];
      for (const ws of alive) {
        try {
          ws.send(chunk);
          stillAlive.push(ws);
        } catch {
          this.subscribers.delete(ws);
          this.wsDevices.delete(ws);
        }
      }
      alive = stillAlive;
      if (!alive.length) return 0;
      paced += chunk.byteLength;
      if (paceMs > 0 && paced >= TTS_PACE_INTERVAL_BYTES && offset + TTS_WS_CHUNK_BYTES < pcm.byteLength) {
        paced = 0;
        await new Promise((resolve) => setTimeout(resolve, paceMs));
      }
    }

    const endRaw = JSON.stringify({
      type: "event",
      event: "device.tts.end",
      id: messageId,
      instance_id: this.instanceId,
      device_id: deviceId,
    });
    let delivered = 0;
    for (const ws of alive) {
      try {
        ws.send(endRaw);
        delivered++;
      } catch {
        this.subscribers.delete(ws);
        this.wsDevices.delete(ws);
      }
    }
    return delivered;
  }

  scheduleDeviceTts(deviceId, messageId, text) {
    const clean = String(text || "").trim();
    if (
      !clean ||
      !isTtsAutoEnabled(this.env) ||
      !(this.env.DASHSCOPE_API_KEY || "").trim() ||
      !this.hasOnlineDevice(deviceId)
    ) {
      return false;
    }
    const task = (async () => {
      try {
        const res = await synthesizePcmWithDashScope(this.env, {
          text: clean,
          sample_rate: DEFAULT_TTS_SAMPLE_RATE,
        });
        if (res.status === 200 && res.pcm && res.pcm.byteLength) {
          await this.streamDeviceTts(deviceId, messageId, res.pcm, res.sampleRate);
        }
      } catch {
        // TTS failure must never break text reply delivery.
      }
    })();
    if (this.ctx && typeof this.ctx.waitUntil === "function") {
      this.ctx.waitUntil(task);
    }
    return true;
  }

  broadcast(payload) {
    const raw = JSON.stringify(payload);
    for (const ws of Array.from(this.subscribers)) {
      try {
        ws.send(raw);
      } catch {
        this.subscribers.delete(ws);
        this.wsDevices.delete(ws);
      }
    }
  }

  rejectAllPending(reason = "Local Otty server disconnected") {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.resolve({ status: 503, body: { detail: reason } });
    }
    this.pending.clear();
  }

  forwardToAgent(method, path, query = "", body = null, source = null) {
    if (!this.agentWs) {
      return Promise.resolve({
        status: 503,
        body: { detail: "No online instance matches this bearer token" },
      });
    }
    const reqId = crypto.randomUUID().replace(/-/g, "");
    const timeoutMs = path.endsWith("/wait") ? 75000 : 20000;

    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(reqId);
        resolve({
          status: 504,
          body: { detail: "Timed out waiting for local Otty server response" },
        });
      }, timeoutMs);

      this.pending.set(reqId, { resolve, timer });
      try {
        this.agentWs.send(
          JSON.stringify({
            type: "request",
            id: reqId,
            method: method.toUpperCase(),
            path,
            query,
            body,
            ...(source ? { source } : {}),
          })
        );
      } catch {
        clearTimeout(timer);
        this.pending.delete(reqId);
        resolve({
          status: 503,
          body: { detail: "Local Otty server disconnected" },
        });
      }
    });
  }

  handleAgentUpgrade(request, url, tokenHash) {
    const expectedKey = (this.env.OTTY_GATEWAY_REGISTER_KEY || "").trim();
    const regKey = (
      request.headers.get("X-Register-Key") ||
      url.searchParams.get("register_key") ||
      ""
    ).trim();

    if (!expectedKey || regKey !== expectedKey) {
      return closeWebSocketWithReason(4401, "Invalid register key");
    }

    const instanceId = (
      request.headers.get("X-Instance-Id") ||
      url.searchParams.get("instance_id") ||
      `inst_${tokenHash.slice(0, 12)}`
    ).trim();

    if (this.agentWs) {
      const prev = this.agentWs;
      this.agentWs = null;
      this.rejectAllPending("Replaced by a newer connection");
      try {
        prev.close(4009, "Replaced by a newer connection");
      } catch {
        // Ignore
      }
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.accept();

    this.agentWs = server;
    this.connectionId = crypto.randomUUID();
    this.mcpKeys = new Set();
    // New connection must explicitly configure MCP; never inherit old grants.
    this.mcpConfig = { enabled: false };
    this.instanceId = instanceId;
    this.tokenHash = tokenHash;

    server.send(
      JSON.stringify({
        type: "registered",
        instance_id: instanceId,
        subscribers: this.subscribers.size,
      })
    );
    this.broadcast({
      type: "event",
      event: "agent.online",
      instance_id: instanceId,
    });

    server.addEventListener("message", async (event) => {
      if (this.agentWs !== server) return;
      try {
        const msg = JSON.parse(
          typeof event.data === "string"
            ? event.data
            : new TextDecoder().decode(event.data)
        );
        if (!msg || typeof msg !== "object") return;
        if (msg.type === "mcp.configure") {
          const groups = await this.configureMcp(msg);
          if (this.agentWs === server) server.send(JSON.stringify({ type: "mcp.configured", enabled: this.mcpConfig.enabled, groups }));
        } else if (msg.type === "response") {
          const entry = this.pending.get(String(msg.id || ""));
          if (entry) {
            clearTimeout(entry.timer);
            this.pending.delete(String(msg.id || ""));
            entry.resolve({
              status: Number(msg.status || 502),
              body: msg.body,
            });
          }
        } else if (msg.type === "event") {
          if (msg.event === "tabs.updated" && Array.isArray(msg.tabs)) {
            this.lastTabs = msg.tabs;
          }
          this.broadcast({
            ...msg,
            type: "event",
            instance_id: instanceId,
          });
        } else if (msg.type === "ping") {
          server.send(JSON.stringify({ type: "pong" }));
        }
      } catch {
        // Ignore malformed frame
      }
    });

    const onDisconnect = () => {
      if (this.agentWs === server) {
        this.agentWs = null;
        this.mcpConfig = { enabled: false };
        const unsubscribe = registry(this.env).fetch(internalRequest("mcp-unsubscribe", {
          instance_hash: this.tokenHash, connection_id: this.connectionId,
        })).catch(() => {});
        this.ctx.waitUntil(unsubscribe);
        this.rejectAllPending("Local Otty server disconnected");
        this.broadcast({
          type: "event",
          event: "agent.offline",
          instance_id: instanceId,
        });
      }
    };
    server.addEventListener("close", onDisconnect);
    server.addEventListener("error", onDisconnect);

    return new Response(null, { status: 101, webSocket: client });
  }

  handleClientUpgrade(request, url, requestedInstanceId) {
    if (!this.agentWs) {
      return closeWebSocketWithReason(
        4401,
        "No online instance matches this bearer token"
      );
    }
    if (requestedInstanceId && requestedInstanceId !== this.instanceId) {
      return closeWebSocketWithReason(
        4503,
        `Instance '${requestedInstanceId}' is offline`
      );
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.accept();

    this.subscribers.add(server);
    let deviceId = this.bindDevice(
      server,
      request.headers.get("X-Device-Id") || url.searchParams.get("device_id") || ""
    );
    try {
      this.agentWs.send(
        JSON.stringify({ type: "subscribers", count: this.subscribers.size })
      );
    } catch {
      // Ignore
    }

    server.send(
      JSON.stringify({
        type: "connected",
        instance_id: this.instanceId,
        online: true,
        device_id: deviceId || null,
        tabs: this.lastTabs,
      })
    );
    if (deviceId) this.flushDeviceInbox(server, deviceId);

    let voiceSession = null;

    const submitWalkieText = async (
      reqId,
      targetTabId,
      targetDeviceId,
      transcript,
      appendReplyHint
    ) => {
      if (!TAB_ID_RE.test(targetTabId)) {
        server.send(
          JSON.stringify({
            type: "voice.result",
            id: reqId,
            ok: false,
            error: "Invalid tab_id",
          })
        );
        return;
      }
      let replyId = "";
      let replyUrl = "";
      let outbound = transcript;
      if (appendReplyHint) {
        replyId = await this.issueReplyId(
          server,
          targetDeviceId || "walkie",
          targetTabId
        );
        replyUrl = buildPublicReplyUrl(request, url, replyId, this.env);
        outbound = formatWalkieMessage(transcript, replyUrl);
      }
      const { status, body } = await this.forwardToAgent(
        "POST",
        `/api/v1/tabs/${targetTabId}/messages`,
        "",
        { text: outbound, delivery: "queue" }
      );
      if (status >= 400) {
        server.send(
          JSON.stringify({
            type: "voice.result",
            id: reqId,
            ok: false,
            tab_id: targetTabId,
            text: transcript,
            error: typeof body?.detail === "string" ? body.detail : `Send failed (${status})`,
          })
        );
        return;
      }
      server.send(
        JSON.stringify({
          type: "voice.result",
          id: reqId,
          ok: true,
          tab_id: targetTabId,
          text: transcript,
          sent: true,
          ...(replyId ? { reply_id: replyId, reply_url: replyUrl } : {}),
        })
      );
    };

    server.addEventListener("message", async (event) => {
      try {
        if (typeof event.data !== "string") {
          if (!voiceSession) return;
          const bytes =
            event.data instanceof ArrayBuffer
              ? new Uint8Array(event.data)
              : ArrayBuffer.isView(event.data)
              ? new Uint8Array(event.data.buffer, event.data.byteOffset, event.data.byteLength)
              : null;
          if (!bytes) return;
          const maxBytes = voiceSession.sampleRate * 2 * MAX_VOICE_SECONDS;
          if (voiceSession.totalBytes + bytes.byteLength > maxBytes) {
            const reqId = voiceSession.id;
            voiceSession = null;
            server.send(
              JSON.stringify({
                type: "voice.result",
                id: reqId,
                ok: false,
                error: `Recording exceeds ${MAX_VOICE_SECONDS}s limit`,
              })
            );
          } else {
            voiceSession.chunks.push(bytes.slice());
            voiceSession.totalBytes += bytes.byteLength;
          }
          return;
        }
        const msg = JSON.parse(event.data);
        if (!msg || typeof msg !== "object") return;
        if (msg.type === "ping") {
          server.send(JSON.stringify({ type: "pong" }));
        } else if (msg.type === "device.hello") {
          const nextDev = this.bindDevice(server, msg.device_id);
          if (nextDev) {
            deviceId = nextDev;
            server.send(JSON.stringify({ type: "device.ack", device_id: deviceId }));
            this.flushDeviceInbox(server, deviceId);
          }
        } else if (msg.type === "voice.start") {
          const reqDev = normalizeDeviceId(msg.device_id) || deviceId;
          if (reqDev && reqDev !== deviceId) {
            deviceId = this.bindDevice(server, reqDev);
          }
          let sr = Number(msg.sample_rate || 16000);
          if (!Number.isInteger(sr) || sr < 8000 || sr > 48000) sr = 16000;
          voiceSession = {
            id: msg.id ?? null,
            tabId: String(msg.tab_id || "").trim(),
            deviceId: reqDev,
            sampleRate: sr,
            appendReplyHint: msg.append_reply_hint !== false,
            chunks: [],
            totalBytes: 0,
          };
        } else if (msg.type === "voice.cancel") {
          voiceSession = null;
        } else if (msg.type === "voice.end") {
          const vs = voiceSession;
          voiceSession = null;
          if (!vs) return;
          if (vs.totalBytes < MIN_VOICE_PCM_BYTES || vs.totalBytes % 2 !== 0) {
            server.send(
              JSON.stringify({
                type: "voice.result",
                id: vs.id,
                ok: false,
                error: "Recording too short",
              })
            );
            return;
          }
          const asrBody = {
            audio: pcm16ToWavBase64(vs.chunks, vs.totalBytes, vs.sampleRate),
            format: "wav",
            sample_rate: vs.sampleRate,
          };
          if (!(this.env.DASHSCOPE_API_KEY || "").trim()) {
            server.send(
              JSON.stringify({
                type: "voice.result",
                id: vs.id,
                ok: false,
                error: "Voice input is not configured (set DASHSCOPE_API_KEY)",
              })
            );
            return;
          }
          const asrRes = await transcribeWithDashScope(this.env, asrBody);
          if (asrRes.status >= 400) {
            server.send(
              JSON.stringify({
                type: "voice.result",
                id: vs.id,
                ok: false,
                error:
                  typeof asrRes.body?.detail === "string"
                    ? asrRes.body.detail
                    : `ASR failed (${asrRes.status})`,
              })
            );
            return;
          }
          const transcript = String(asrRes.body?.text || "").trim();
          if (!transcript) {
            server.send(
              JSON.stringify({
                type: "voice.result",
                id: vs.id,
                ok: false,
                error: "No speech detected",
              })
            );
            return;
          }
          if (vs.tabId) {
            await submitWalkieText(
              vs.id,
              vs.tabId,
              vs.deviceId,
              transcript,
              vs.appendReplyHint
            );
          } else {
            server.send(
              JSON.stringify({
                type: "voice.result",
                id: vs.id,
                ok: true,
                text: transcript,
                sent: false,
              })
            );
          }
        } else if (msg.type === "voice.text") {
          const reqDev = normalizeDeviceId(msg.device_id) || deviceId;
          if (reqDev && reqDev !== deviceId) {
            deviceId = this.bindDevice(server, reqDev);
          }
          const text = String(msg.text || "").trim();
          if (!text) {
            server.send(
              JSON.stringify({
                type: "voice.result",
                id: msg.id ?? null,
                ok: false,
                error: "Empty text",
              })
            );
            return;
          }
          await submitWalkieText(
            msg.id ?? null,
            String(msg.tab_id || "").trim(),
            reqDev,
            text,
            msg.append_reply_hint !== false
          );
        } else if (msg.type === "request") {
          const reqId = msg.id;
          const method = String(msg.method || "GET").toUpperCase();
          let path = String(msg.path || "/api/v1/tabs");
          if (!path.startsWith("/api/v1/")) {
            path = "/api/v1/" + path.replace(/^\/+/, "");
          }
          let query = String(msg.query || "");
          if (msg.params && typeof msg.params === "object") {
            query = new URLSearchParams(msg.params).toString();
          }
          const { status, body } = await this.forwardToAgent(
            method,
            path,
            query,
            msg.body ?? null
          );
          server.send(
            JSON.stringify({
              type: "response",
              id: reqId,
              status,
              body,
            })
          );
        }
      } catch {
        // Ignore malformed frame
      }
    });

    const onClose = () => {
      this.revokeReplyForWs(server);
      this.subscribers.delete(server);
      this.unbindDevice(server);
      if (this.agentWs) {
        try {
          this.agentWs.send(
            JSON.stringify({ type: "subscribers", count: this.subscribers.size })
          );
        } catch {
          // Ignore
        }
      }
    };
    server.addEventListener("close", onClose);
    server.addEventListener("error", onClose);

    return new Response(null, { status: 101, webSocket: client });
  }

  async configureMcp(msg) {
    this.mcpConfig = { enabled: false };
    if (msg.version !== 2 || typeof msg.enabled !== "boolean" || !Array.isArray(msg.permissions) ||
        !msg.permissions.includes("read") || msg.permissions.some((p) => !["read", "control", "manage"].includes(p))) {
      return {};
    }
    const groups = groupsSchema.parse(msg.groups);
    this.mcpKeys = new Set(Object.keys(groups));
    const session = this.connectionId;
    const result = await registry(this.env).fetch(internalRequest("mcp-publish", {
      instance_hash: this.tokenHash, connection_id: session, groups,
    }));
    if (!result.ok) throw new Error("Cannot synchronize MCP routes");
    const latest = await result.json();
    if (this.connectionId === session) this.mcpConfig = { enabled: msg.enabled, permissions: msg.permissions };
    return latest.groups;
  }

  async fetch(request) {
    const url = new URL(request.url);
    const cors = buildCorsHeaders(request, this.env);
    const mode = request.headers.get("X-Otty-Mode");
    if (mode === "mcp-info") {
      return jsonResponse({ online: !!this.agentWs, instance_id: this.instanceId,
        mcp_enabled: !!this.mcpConfig?.enabled, permissions: this.mcpConfig?.permissions || [] });
    }
    if (mode === "http-reply") {
      const replyId = request.headers.get("X-Otty-Reply-Id") || "";
      const binding = this.replyBindings.get(replyId);
      if (!binding) {
        if (this.expiredReplyIds.has(replyId)) {
          return jsonResponse(
            { detail: "Reply link has expired (superseded by a new message or device disconnected)" },
            410,
            cors
          );
        }
        return jsonResponse({ detail: "Unknown or expired reply link" }, 404, cors);
      }
      const raw = await request.text();
      if (!raw || raw.length > 16384) {
        return jsonResponse({ detail: "Request body must be 1-16384 bytes" }, 400, cors);
      }
      let text = "";
      let agentOverride = "";
      try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          for (const key of ["text", "message", "content"]) {
            if (typeof parsed[key] === "string" && parsed[key].trim()) {
              text = parsed[key].trim();
              break;
            }
          }
          if (typeof parsed.agent === "string") agentOverride = parsed.agent.trim().slice(0, 64);
        } else if (typeof parsed === "string") {
          text = parsed.trim();
        }
      } catch {
        text = raw.trim();
      }
      if (!text) return jsonResponse({ detail: "text is required" }, 400, cors);
      text = text.slice(0, 500);

      if (!this.subscribers.has(binding.ws)) {
        this.revokeReplyForWs(binding.ws);
        return jsonResponse({ detail: "Walkie-talkie device is disconnected" }, 410, cors);
      }

      const resolvedAgent =
        agentOverride || this.resolveTabLabel(binding.tabId) || "Agent";
      const msgId = `msg_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
      const payload = {
        type: "event",
        event: "device.reply",
        id: msgId,
        instance_id: this.instanceId,
        device_id: binding.deviceId,
        tab_id: binding.tabId,
        agent: resolvedAgent,
        text,
        ts: Date.now(),
      };
      try {
        binding.ws.send(JSON.stringify(payload));
      } catch {
        this.subscribers.delete(binding.ws);
        this.unbindDevice(binding.ws);
        this.revokeReplyForWs(binding.ws);
        return jsonResponse({ detail: "Walkie-talkie device disconnected" }, 410, cors);
      }
      if (!this.wsDevices.has(binding.ws) && binding.deviceId) {
        this.wsDevices.set(binding.ws, binding.deviceId);
      }
      const ttsScheduled = this.scheduleDeviceTts(binding.deviceId, msgId, text);
      return jsonResponse(
        {
          ok: true,
          delivered: true,
          tts_scheduled: ttsScheduled,
          message_id: msgId,
          device_id: binding.deviceId,
          tab_id: binding.tabId,
          agent: resolvedAgent,
        },
        200,
        cors
      );
    }
    if (mode === "mcp-sync") {
      const body = await request.json();
      if (this.agentWs && body.connection_id === this.connectionId) {
        const groups = Object.fromEntries(Object.entries(body.groups).filter(([key]) => this.mcpKeys.has(key)));
        this.agentWs.send(JSON.stringify({ type: "mcp.groups.updated", groups }));
      }
      return jsonResponse({ ok: true });
    }
    if (mode === "mcp-api") {
      const body = await request.json();
      if (!this.agentWs) return jsonResponse({ detail: "Instance offline" }, 503);
      const permission = mcpPermission(body.method, body.path);
      if (!this.mcpConfig?.enabled || !permission || !this.mcpConfig.permissions.includes(permission)) {
        return jsonResponse({ detail: "MCP operation denied by local host permissions" }, 403);
      }
      const result = await this.forwardToAgent(body.method, body.path, body.query || "", body.body ?? null, "mcp");
      return jsonResponse(result.body, result.status);
    }
    const tokenHash = request.headers.get("X-Otty-Token-Hash") || "";
    const requestedInstanceId =
      request.headers.get("X-Otty-Instance-Id") ||
      url.searchParams.get("instance_id") ||
      "";

    if (mode === "ws-agent") {
      return this.handleAgentUpgrade(request, url, tokenHash);
    }

    if (mode === "ws-client") {
      return this.handleClientUpgrade(request, url, requestedInstanceId);
    }

    if (mode === "http-proxy") {
      if (!this.agentWs) {
        return jsonResponse(
          { detail: "No online instance matches this bearer token" },
          401,
          { "WWW-Authenticate": "Bearer", ...cors }
        );
      }
      if (requestedInstanceId && requestedInstanceId !== this.instanceId) {
        return jsonResponse(
          { detail: `Instance '${requestedInstanceId}' is offline` },
          503,
          cors
        );
      }

      let body = null;
      const raw = await request.text();
      if (raw) {
        try {
          body = JSON.parse(raw);
        } catch {
          return jsonResponse(
            { detail: "Request body must be valid JSON" },
            400,
            cors
          );
        }
      }

      const apiPath = request.headers.get("X-Otty-Api-Path") || "/api/v1/tabs";

      // 语音识别与合成统一由 Gateway 处理，未配置 DASHSCOPE_API_KEY 直接返回 503。
      if (apiPath === "/api/v1/asr") {
        if (request.method !== "POST") {
          return jsonResponse({ detail: "Method Not Allowed" }, 405, cors);
        }
        const invalid = validateAsrBody(body);
        if (invalid) {
          return jsonResponse({ detail: invalid }, 422, cors);
        }
        if (!(this.env.DASHSCOPE_API_KEY || "").trim()) {
          return jsonResponse(
            { detail: "Voice input is not configured (set DASHSCOPE_API_KEY)" },
            503,
            cors
          );
        }
        const { status, body: asrBody } = await transcribeWithDashScope(this.env, body);
        return jsonResponse(asrBody, status, cors);
      }

      if (apiPath === "/api/v1/tts") {
        if (request.method !== "POST") {
          return jsonResponse({ detail: "Method Not Allowed" }, 405, cors);
        }
        const invalid = validateTtsBody(body);
        if (invalid) {
          return jsonResponse({ detail: invalid }, 422, cors);
        }
        if (!(this.env.DASHSCOPE_API_KEY || "").trim()) {
          return jsonResponse(
            { detail: "TTS is not configured (set DASHSCOPE_API_KEY)" },
            503,
            cors
          );
        }
        const res = await synthesizePcmWithDashScope(this.env, body);
        if (res.status !== 200) {
          return jsonResponse({ detail: res.error }, res.status, cors);
        }
        return jsonResponse(
          {
            audio: bytesToBase64(res.pcm),
            format: "pcm",
            sample_rate: res.sampleRate,
            channels: 1,
            bits: 16,
            model: res.model,
          },
          200,
          cors
        );
      }

      const query = url.search ? url.search.slice(1) : "";
      const { status, body: replyBody } = await this.forwardToAgent(
        request.method,
        apiPath,
        query,
        body
      );
      return jsonResponse(replyBody, status, cors);
    }

    return jsonResponse({ detail: "Not Found" }, 404, cors);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const cors = buildCorsHeaders(request, env);

    // MCP has its own credentials and strict Origin policy, including preflight.
    if (normalizePath(url.pathname) === "/mcp") return routeMcp(request, env);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }

    const path = normalizePath(url.pathname);

    // 1. Gateway 健康检查
    if (path === "/gateway/health") {
      return jsonResponse({ status: "ok", runtime: "cloudflare-workers" }, 200, cors);
    }

    // 1.5 对讲机临时回复回调 URL: POST /reply/{reply_id}（支持 /otty/reply/{reply_id}）
    const replyMatch = path.match(/^\/reply\/([A-Za-z0-9_-]{8,128})$/);
    if (replyMatch) {
      if (request.method !== "POST") {
        return jsonResponse({ detail: "Method Not Allowed (use POST)" }, 405, cors);
      }
      const replyId = replyMatch[1];
      const lookup = await registry(env).fetch(
        internalRequest("reply-resolve", { reply_id: replyId })
      );
      if (!lookup.ok) {
        return jsonResponse(await lookup.json(), lookup.status, cors);
      }
      const { token_hash: targetHash } = await lookup.json();
      const hubId = env.OTTY_HUB.idFromName(targetHash);
      const fwdHeaders = new Headers(request.headers);
      fwdHeaders.set("X-Otty-Mode", "http-reply");
      fwdHeaders.set("X-Otty-Reply-Id", replyId);
      const rawBody = await request.text();
      return env.OTTY_HUB.get(hubId).fetch(
        new Request(request.url, {
          method: "POST",
          headers: fwdHeaders,
          body: rawBody,
        })
      );
    }

    // 2. 静态 PWA 页面与资源（支持 /、/otty/、/pwa/ 等路径）
    const assetPath = path === "/" ? "/index.html" : path;
    if (STATIC_FILES.has(assetPath) && env.ASSETS) {
      const assetUrl = new URL(request.url);
      assetUrl.pathname = assetPath;
      const res = await env.ASSETS.fetch(new Request(assetUrl.toString(), request));
      const headers = new Headers(res.headers);
      if (assetPath !== "/icon.svg") {
        for (const [k, v] of Object.entries(NO_CACHE_HEADERS)) {
          headers.set(k, v);
        }
      }
      if (assetPath === "/sw.js") {
        headers.set("Service-Worker-Allowed", "/");
      }
      return new Response(res.body, { status: res.status, headers });
    }

    // 3. 解析并校验 Token，计算路由到固定 Durable Object 的哈希
    const token = extractToken(request, url);
    const isWsUpgrade =
      (request.headers.get("Upgrade") || "").toLowerCase() === "websocket";

    if (path === "/ws/agent") {
      if (!isWsUpgrade) {
        return jsonResponse({ detail: "Expected WebSocket upgrade" }, 426, cors);
      }
      if (token.length < MIN_SECRET_LENGTH) {
        return closeWebSocketWithReason(4401, "Invalid instance token");
      }
      const tokenHash = await sha256Hex(token);
      const id = env.OTTY_HUB.idFromName(tokenHash);
      const headers = new Headers(request.headers);
      headers.set("X-Otty-Mode", "ws-agent");
      headers.set("X-Otty-Token-Hash", tokenHash);
      return env.OTTY_HUB.get(id).fetch(new Request(request.url, { headers }));
    }

    // 客户端 WebSocket: /ws/client 或 /i/{instance_id}/ws
    const clientWsMatch = path.match(/^\/i\/([^/]+)\/ws$/);
    if (path === "/ws/client" || clientWsMatch) {
      if (!isWsUpgrade) {
        return jsonResponse({ detail: "Expected WebSocket upgrade" }, 426, cors);
      }
      if (token.length < MIN_SECRET_LENGTH) {
        return closeWebSocketWithReason(4401, "Invalid or missing bearer token");
      }
      const tokenHash = await sha256Hex(token);
      const id = env.OTTY_HUB.idFromName(tokenHash);
      const headers = new Headers(request.headers);
      headers.set("X-Otty-Mode", "ws-client");
      headers.set("X-Otty-Token-Hash", tokenHash);
      if (clientWsMatch) {
        headers.set("X-Otty-Instance-Id", decodeURIComponent(clientWsMatch[1]));
      }
      return env.OTTY_HUB.get(id).fetch(new Request(request.url, { headers }));
    }

    // 客户端 HTTP 转发: /api/v1/* 或 /i/{instance_id}/api/v1/*
    const instApiMatch = path.match(/^\/i\/([^/]+)(\/api\/v1\/.*)$/);
    const directApiMatch = path.match(/^(\/api\/v1\/.*)$/);
    if (instApiMatch || directApiMatch) {
      if (!token) {
        return jsonResponse(
          { detail: "Invalid or missing bearer token" },
          401,
          { "WWW-Authenticate": "Bearer", ...cors }
        );
      }
      const apiPath = instApiMatch ? instApiMatch[2] : directApiMatch[1];
      const tokenHash = await sha256Hex(token);
      const id = env.OTTY_HUB.idFromName(tokenHash);
      const headers = new Headers(request.headers);
      headers.set("X-Otty-Mode", "http-proxy");
      headers.set("X-Otty-Token-Hash", tokenHash);
      headers.set("X-Otty-Api-Path", apiPath);
      if (instApiMatch) {
        headers.set("X-Otty-Instance-Id", decodeURIComponent(instApiMatch[1]));
      } else if (request.headers.get("X-Instance-Id")) {
        headers.set("X-Otty-Instance-Id", request.headers.get("X-Instance-Id"));
      }

      // 语音识别接口在无状态 Worker 层直接处理，避免长连接保活的旧 Durable Object
      // 读不到新配置的环境变量或落入旧版路由返回 404。
      if (apiPath === "/api/v1/asr") {
        if (request.method !== "POST") {
          return jsonResponse(
            { detail: "Method Not Allowed (use POST /api/v1/asr)" },
            405,
            cors
          );
        }
        // 1. 权限校验：确认该 Bearer Token 对应在线实例
        const authRes = await env.OTTY_HUB.get(id).fetch(
          new Request(request.url, {
            method: "POST",
            headers: new Headers(headers),
            body: "auth-check",
          })
        );
        if (authRes.status === 401 || authRes.status === 503) {
          return authRes;
        }

        // 2. 校验请求体
        let body = null;
        try {
          body = await request.json();
        } catch {
          return jsonResponse(
            { detail: "Request body must be valid JSON" },
            400,
            cors
          );
        }
        const invalid = validateAsrBody(body);
        if (invalid) {
          return jsonResponse({ detail: invalid }, 422, cors);
        }

        // 3. 若 Worker 配置了 DASHSCOPE_API_KEY，直接请求百炼 ASR；否则直接返回 503
        if (!(env.DASHSCOPE_API_KEY || "").trim()) {
          return jsonResponse(
            {
              detail:
                "Voice input is not configured (set DASHSCOPE_API_KEY)",
            },
            503,
            cors
          );
        }
        const { status, body: asrBody } = await transcribeWithDashScope(
          env,
          body
        );
        return jsonResponse(asrBody, status, cors);
      }

      return env.OTTY_HUB.get(id).fetch(
        new Request(request.url, {
          method: request.method,
          headers,
          body:
            request.method === "GET" || request.method === "HEAD"
              ? null
              : request.body,
        })
      );
    }

    return jsonResponse({ detail: "Not Found" }, 404, cors);
  },
};
