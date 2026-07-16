import "dotenv/config";
import express from "express";
import http from "http";
import { Server } from "socket.io";
import path from "path";
import { randomUUID } from "node:crypto";
import { createServer as createViteServer } from "vite";
import { GoogleGenAI } from "@google/genai";

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    // CORS only stops browsers, not the token/rate-limit checks below, but
    // it's cheap to tighten in production via env.
    origin: process.env.ALLOWED_ORIGIN || "*",
    methods: ["GET", "POST"]
  }
});

const PORT = parseInt(process.env.PORT || "3000", 10);

// Model IDs are env-configurable because Google retires Gemini models
// aggressively — re-verify these against current docs at deploy time.
const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-3.1-flash-lite";
const GEMINI_FALLBACK_MODEL = process.env.GEMINI_FALLBACK_MODEL || "gemini-3.5-flash";

// Structured event log: one JSON object per line on stdout. On Cloud Run,
// stdout lines that parse as JSON are automatically captured as structured,
// filterable entries in Cloud Logging — no new database or paid service
// required. Locally (npm run dev) it's just a JSON line in the terminal.
//
// NOTE ON CONTENT: this project logs full transcripts/translations
// (see chunk_processed below) by product decision. That means real
// spoken content from real sessions ends up in these logs. Anyone
// operating this app is responsible for disclosing that to broadcasters
// and listeners (see the in-app notice in BroadcasterView/ListenerView)
// and for handling exported logs with the same care as any other
// personal data — export only what you need, don't share logs containing
// transcripts outside your own review process, and rely on Cloud
// Logging's retention window (30 days by default) rather than keeping
// exports around indefinitely.
function logEvent(event: string, data: Record<string, unknown> = {}) {
  console.log(JSON.stringify({ ts: new Date().toISOString(), event, ...data }));
}

// Store translation source materials for realistic synthesis / fallback simulator
const INSIGHTFUL_PHRASES = [
  {
    original: "Welcome to LiveWord, where spoken words are instantly translated for anyone, anywhere.",
    translations: {
      "en-US": "Welcome to LiveWord, where spoken words are instantly translated for anyone, anywhere.",
      "es-ES": "Bienvenido a LiveWord, donde las palabras habladas se traducen instantáneamente para cualquier persona, en cualquier lugar.",
      "vi-VN": "Chào mừng bạn đến với LiveWord, nơi lời nói được dịch tức thì cho mọi người, ở mọi nơi.",
      "ko-KR": "언제 어디서나 말하는 대로 즉시 번역되는 LiveWord에 오신 것을 환영합니다.",
      "zh-CN": "欢迎来到 LiveWord，在这里，无论何时何地，说话的内容都会为任何人进行即时翻译。"
    }
  },
  {
    original: "Empowering seamless multi-language communication in real-time makes interactions flow naturally.",
    translations: {
      "en-US": "Empowering seamless multi-language communication in real-time makes interactions flow naturally.",
      "es-ES": "Habilitar la comunicación multiidioma fluida en tiempo real hace que las interacciones fluyan de manera natural.",
      "vi-VN": "Cho phép giao tiếp đa ngôn ngữ liền mạch trong thời gian thực giúp các tương tác diễn ra tự nhiên.",
      "ko-KR": "실시간으로 원활한 다국어 소통을 가능하게 하여 상호작용이 자연스럽게 흘러갑니다.",
      "zh-CN": "支持实时无缝的多语言沟通，让互动自然流淌。"
    }
  },
  {
    original: "The listener scans a single QR code, chooses their language, and receives spoken audio natively.",
    translations: {
      "en-US": "The listener scans a single QR code, chooses their language, and receives spoken audio natively.",
      "es-ES": "El oyente escanea un único código QR, elige su idioma y recibe el audio hablado de forma nativa.",
      "vi-VN": "Người nghe quét một mã QR duy nhất, chọn ngôn ngữ của họ và nhận âm thanh nói một cách tự nhiên.",
      "ko-KR": "청취자는 단 하나의 QR 코드를 스캔하고 언어를 선택한 다음 음성 오디오를 원어민처럼 수신합니다.",
      "zh-CN": "听众扫描一个二维码，选择他们的语言，就能获得纯正的手音和语音音频。"
    }
  },
  {
    original: "Designing premium technology means removing hurdles and giving everyone an equal voice in the room.",
    translations: {
      "en-US": "Designing premium technology means removing hurdles and giving everyone an equal voice in the room.",
      "es-ES": "Diseñar tecnología premium significa eliminar obstáculos y dar a todos una voz equitativa en la sala.",
      "vi-VN": "Thiết kế công nghệ cao cấp có nghĩa là loại bỏ rào cản và mang lại cho mọi người tiếng nói bình đẳng trong phòng.",
      "ko-KR": "프리미엄 기술을 디자인한다는 것은 장애물을 없애고 모든 사람에게 동등한 목소리를 부여하는 것입니다.",
      "zh-CN": "设计优质的技术意味着消除障碍，让房间里的每个人都有平等的发言权。"
    }
  },
  {
    original: "With browser text-to-speech synthesizers, translations are read aloud automatically on mobile screens.",
    translations: {
      "en-US": "With browser text-to-speech synthesizers, translations are read aloud automatically on mobile screens.",
      "es-ES": "Con los sintetizadores de texto a voz del navegador, las traducciónes se leen en voz alta automáticamente en pantallas móviles.",
      "vi-VN": "Với bộ tổng hợp giọng nói từ trình duyệt, các bản dịch được đọc thành tiếng tự động trên màn hình di động.",
      "ko-KR": "브라우저 음성 합성기 덕분에 모바일 화면에서 번역문이 자동으로 낭독됩니다.",
      "zh-CN": "利用浏览器文本转语音合成器，移动屏幕上会自动朗读翻译内容。"
    }
  }
];

// Session Management structure
interface SessionState {
  phraseInterval: NodeJS.Timeout | null;
  phraseIndex: number;
  hasReceivedRealAudio: boolean;
  mimeType: string | null;
  usageSeconds: number;
  transmissionStartTime: number | null;
  isLive: boolean;
  broadcasterSocketId: string | null;
  // Secret issued to whoever creates the channel; start/stop/audio-chunk
  // must present it, so a guessed/scanned channelId alone can't be used to
  // inject audio (driving up API cost) or reset someone else's session.
  broadcasterToken: string | null;
  emptyTranscriptionStreak: number;
  lastActivityAt: number;
  // In-flight serialization: each chunk is now a self-contained recording
  // (see BroadcasterView's recorder cycling), processed one at a time so a
  // slow API response can't trigger concurrent/out-of-order calls.
  processing: boolean;
  pendingChunks: Buffer[];
  // How many currently-joined listeners want each language, keyed by locale
  // code. Drives which languages actually get translated — an empty room
  // (or one where everyone picked Spanish) shouldn't pay to translate into
  // Korean and Chinese too.
  languageDemand: Map<string, number>;
}

function createSessionState(): SessionState {
  return {
    phraseInterval: null,
    phraseIndex: 0,
    hasReceivedRealAudio: false,
    mimeType: null,
    usageSeconds: 0,
    transmissionStartTime: null,
    isLive: false,
    broadcasterSocketId: null,
    broadcasterToken: null,
    emptyTranscriptionStreak: 0,
    lastActivityAt: Date.now(),
    processing: false,
    pendingChunks: [],
    languageDemand: new Map()
  };
}

// en-US is always included: it's the broadcaster's own transcript feed and
// the fallback listeners see before their language demand is known.
function activeTargetLanguages(session: SessionState): string[] {
  const active = new Set<string>(["en-US"]);
  for (const [lang, count] of session.languageDemand) {
    if (count > 0) active.add(lang);
  }
  return Array.from(active);
}

// create-channel/start-transmission/stop-transmission accept either a bare
// channelId string or { channelId, token } — token is required to act on an
// existing session. Centralized here so malformed input is rejected
// uniformly instead of crashing a handler.
function parseChannelArg(arg: any): { channelId: string; token: string | null } | null {
  if (typeof arg === "string") {
    if (arg.length === 0 || arg.length > 128) return null;
    return { channelId: arg, token: null };
  }
  if (arg && typeof arg === "object" && typeof arg.channelId === "string") {
    if (arg.channelId.length === 0 || arg.channelId.length > 128) return null;
    const token = typeof arg.token === "string" ? arg.token : null;
    return { channelId: arg.channelId, token };
  }
  return null;
}

const channelSessions = new Map<string, SessionState>();
const MAX_BROADCAST_MINUTES = parseInt(process.env.MAX_BROADCAST_MINUTES || "120", 10);
const MAX_EMPTY_TRANSCRIPTION_STREAK = 40; // ~2 minutes of dead air at ~3s/chunk

// Stops a session's live broadcast state: clears the demo interval, folds
// elapsed time into usageSeconds, and notifies the room. Used by explicit
// stop-transmission, the max-duration cap, the idle-transcription cap, and
// broadcaster disconnect.
function stopSession(channelId: string, session: SessionState, reason: string) {
  if (session.phraseInterval) {
    clearInterval(session.phraseInterval);
    session.phraseInterval = null;
  }
  if (session.transmissionStartTime) {
    session.usageSeconds += (Date.now() - session.transmissionStartTime) / 1000;
    session.transmissionStartTime = null;
  }
  session.isLive = false;
  io.to(channelId).emit("broadcast-live-status", { isLive: false, reason });
  console.log(`[Channel] Session ${channelId} stopped (${reason})`);
  logEvent("transmission_stopped", { channelId, reason, usageSeconds: Math.round(session.usageSeconds) });
}

// Periodic sweep so stopped/abandoned sessions don't accumulate in memory
// forever — channelSessions previously had no eviction path at all.
setInterval(() => {
  const cutoff = Date.now() - 10 * 60 * 1000; // 10 min idle
  for (const [channelId, session] of channelSessions) {
    if (!session.isLive && session.lastActivityAt < cutoff) {
      if (session.phraseInterval) clearInterval(session.phraseInterval);
      channelSessions.delete(channelId);
      console.log(`[Sweep] Removed idle session ${channelId}`);
    }
  }
}, 60_000);

// Normalizes a MediaRecorder mimeType string down to a MIME type Gemini
// accepts for inlineData audio input. Shared by transcribeAudio and
// transcribeAndTranslate.
function resolveGeminiMimeType(mimeType: string | null): string {
  let cleanMimeType = "audio/webm";
  if (mimeType) {
    const baseMime = mimeType.split(";")[0].toLowerCase().trim();
    if (baseMime.includes("audio/webm")) {
      cleanMimeType = "audio/webm";
    } else if (baseMime.includes("audio/mp4")) {
      cleanMimeType = "audio/mp4";
    } else if (baseMime.includes("audio/ogg") || baseMime.includes("audio/opus")) {
      cleanMimeType = "audio/webm";
      if (baseMime.includes("audio/ogg")) cleanMimeType = "audio/ogg";
    } else if (baseMime.includes("audio/mp3") || baseMime.includes("audio/mpeg")) {
      cleanMimeType = "audio/mp3";
    } else if (baseMime.includes("audio/wav") || baseMime.includes("audio/x-wav")) {
      cleanMimeType = "audio/wav";
    } else if (baseMime.includes("/")) {
      cleanMimeType = baseMime;
    }
  }
  return cleanMimeType;
}

// Real-time Audio Transcription service
async function transcribeAudio(audioBuffer: Buffer, mimeType: string, channelId: string): Promise<string> {
  const openAIKey = process.env.OPENAI_API_KEY;
  const geminiKey = process.env.GEMINI_API_KEY;

  if (openAIKey) {
    console.log("[STT] Processing audio using OpenAI Whisper...");
    try {
      const b = new globalThis.Blob([audioBuffer], { type: mimeType });
      const formData = new globalThis.FormData();
      const filename = mimeType === "audio/mp4" ? "audio.mp4" : "audio.webm";
      formData.append("file", b, filename);
      formData.append("model", "whisper-1");
      formData.append("language", "en");

      const res = await fetch("https://api.openai.com/v1/audio/transcriptions", {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${openAIKey}`
        },
        body: formData
      });

      if (res.ok) {
        const json = await res.json() as any;
        return json.text || "";
      } else {
        const errText = await res.text();
        console.error(`[STT] OpenAI Whisper error: ${errText}`);
        logEvent("stt_error", { channelId, provider: "openai", error: errText });
      }
    } catch (err) {
      console.error("[STT] OpenAI Whisper exception:", err);
      logEvent("stt_error", { channelId, provider: "openai", error: String(err) });
    }
  }

  // Backup / Default: Native Gemini API
  if (geminiKey) {
    const cleanMimeType = resolveGeminiMimeType(mimeType);

    console.log(`[STT] Processing audio using native Gemini with cleaned MIME type: ${cleanMimeType}...`);
    try {
      const client = new GoogleGenAI({
        apiKey: geminiKey,
        httpOptions: { headers: { "User-Agent": "aistudio-build" } }
      });

      const audioPart = {
        inlineData: {
          data: audioBuffer.toString("base64"),
          mimeType: cleanMimeType
        }
      };

      const textPart = {
        text: "Transcribe verbatim the spoken words in English from this audio stream. Respond ONLY with the clean transcription, or absolutely nothing if there is no intelligible speech. Do not add any prefix, suffix, notes, or explanations."
      };

      let response;
      try {
        response = await client.models.generateContent({
          model: GEMINI_MODEL,
          contents: { parts: [audioPart, textPart] }
        });
      } catch (innerErr) {
        console.error(`[STT] ${GEMINI_MODEL} failed, falling back to ${GEMINI_FALLBACK_MODEL}...`, innerErr);
        logEvent("model_fallback", { channelId, from: GEMINI_MODEL, to: GEMINI_FALLBACK_MODEL, path: "transcribe", error: String(innerErr) });
        response = await client.models.generateContent({
          model: GEMINI_FALLBACK_MODEL,
          contents: { parts: [audioPart, textPart] }
        });
      }

      return response.text?.trim() || "";
    } catch (err) {
      console.error("[STT] Gemini transcription exception:", err);
      logEvent("stt_error", { channelId, provider: "gemini", error: String(err) });
    }
  }

  console.warn("[STT] No configured API keys found for live transcription.");
  return "";
}

// Real-time Multi-Language Translation service
interface TranslationPayload {
  original: string;
  translations: {
    [locale: string]: string;
  };
}

const LANGUAGE_NAMES: Record<string, string> = {
  "en-US": "English",
  "es-ES": "Spanish",
  "vi-VN": "Vietnamese",
  "ko-KR": "Korean",
  "zh-CN": "Chinese"
};

function exampleTranslationsFor(targetLanguages: string[]): Record<string, string> {
  const example: Record<string, string> = {};
  for (const code of targetLanguages) {
    example[code] = code === "en-US"
      ? "original text in english"
      : `${(LANGUAGE_NAMES[code] || code).toLowerCase()} translation`;
  }
  return example;
}

// Builds the translation instruction scoped to only the languages currently
// in demand (see activeTargetLanguages) — translating languages nobody in
// the room selected is pure wasted output-token cost.
function buildTranslationSystemInstruction(targetLanguages: string[]): string {
  const languageList = targetLanguages.map((c) => `${LANGUAGE_NAMES[c] || c} (${c})`).join(", ");
  const exampleJson = JSON.stringify(
    { original: "clean English transcription version of input text", translations: exampleTranslationsFor(targetLanguages) },
    null,
    2
  );

  return `You are an expert translation engine for the LiveWord app. Translate the inputted spoken text into precisely these languages: ${languageList}.

Provide the output strictly in a JSON object with this exact key/structure:
${exampleJson}
Output only valid stringified JSON. No Markdown block decoration.`;
}

async function translateText(text: string, targetLanguages: string[], channelId: string): Promise<TranslationPayload | null> {
  const openAIKey = process.env.OPENAI_API_KEY;
  const geminiKey = process.env.GEMINI_API_KEY;

  const systemInstruction = buildTranslationSystemInstruction(targetLanguages);

  if (openAIKey) {
    console.log("[Translation] Translating using OpenAI GPT-3.5...");
    try {
      const res = await fetch("https://api.openai.com/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${openAIKey}`
        },
        body: JSON.stringify({
          model: "gpt-4o-mini",
          messages: [
            { role: "system", content: systemInstruction },
            { role: "user", content: text }
          ],
          response_format: { type: "json_object" }
        })
      });

      if (res.ok) {
        const json = await res.json() as any;
        const result = JSON.parse(json.choices[0].message.content.trim()) as TranslationPayload;
        return result;
      } else {
        const errText = await res.text();
        console.error(`[Translation] OpenAI GPT error: ${errText}`);
        logEvent("translation_error", { channelId, provider: "openai", error: errText });
      }
    } catch (err) {
      console.error("[Translation] OpenAI GPT exception:", err);
      logEvent("translation_error", { channelId, provider: "openai", error: String(err) });
    }
  }

  // Backup / Default: Native Gemini API
  if (geminiKey) {
    console.log(`[Translation] Translating using native Gemini (${GEMINI_MODEL})...`);
    try {
      const client = new GoogleGenAI({
        apiKey: geminiKey,
        httpOptions: { headers: { "User-Agent": "aistudio-build" } }
      });

      let response;
      try {
        response = await client.models.generateContent({
          model: GEMINI_MODEL,
          contents: text,
          config: {
            systemInstruction: systemInstruction,
            responseMimeType: "application/json"
          }
        });
      } catch (innerErr) {
        console.error(`[Translation] ${GEMINI_MODEL} failed, falling back to ${GEMINI_FALLBACK_MODEL}...`, innerErr);
        logEvent("model_fallback", { channelId, from: GEMINI_MODEL, to: GEMINI_FALLBACK_MODEL, path: "translate", error: String(innerErr) });
        response = await client.models.generateContent({
          model: GEMINI_FALLBACK_MODEL,
          contents: text,
          config: {
            systemInstruction: systemInstruction,
            responseMimeType: "application/json"
          }
        });
      }

      if (response.text) {
        return JSON.parse(response.text.trim()) as TranslationPayload;
      }
    } catch (err) {
      console.error("[Translation] Gemini translation exception:", err);
      logEvent("translation_error", { channelId, provider: "gemini", error: String(err) });
    }
  }

  console.warn("[Translation] No configured API keys found for translation.");
  return null;
}

// Builds the combined transcribe+translate instruction scoped to only the
// languages currently in demand.
function buildTranscribeTranslateInstruction(targetLanguages: string[]): string {
  const languageList = targetLanguages.map((c) => `${LANGUAGE_NAMES[c] || c} (${c})`).join(", ");
  const exampleJson = JSON.stringify(
    { original: "clean English transcription", translations: exampleTranslationsFor(targetLanguages) },
    null,
    2
  );

  return `You are the transcription and translation engine for the LiveWord live-captioning app.
Listen to this short audio clip and:
1. Transcribe the spoken English verbatim.
2. Translate that transcription into precisely these languages: ${languageList}.

Respond ONLY with a JSON object of this exact shape:
${exampleJson}
If there is no intelligible speech in the audio, respond with exactly:
{"original": "", "translations": {}}
Output only valid stringified JSON. No Markdown block decoration, no prefix or suffix text.`;
}

// Single-call path used when only Gemini is configured: transcribes AND
// translates in one model call instead of two serial round-trips (the
// separate transcribeAudio + translateText calls), roughly halving both
// latency and per-chunk API cost.
async function transcribeAndTranslate(audioBuffer: Buffer, mimeType: string | null, targetLanguages: string[], channelId: string): Promise<TranslationPayload | null> {
  const geminiKey = process.env.GEMINI_API_KEY;
  if (!geminiKey) {
    console.warn("[STT+Translate] No GEMINI_API_KEY configured.");
    return null;
  }

  const cleanMimeType = resolveGeminiMimeType(mimeType);
  console.log(`[STT+Translate] Processing audio using native Gemini (${GEMINI_MODEL}), MIME type: ${cleanMimeType}...`);

  try {
    const client = new GoogleGenAI({
      apiKey: geminiKey,
      httpOptions: { headers: { "User-Agent": "aistudio-build" } }
    });

    const audioPart = {
      inlineData: {
        data: audioBuffer.toString("base64"),
        mimeType: cleanMimeType
      }
    };
    const textPart = { text: buildTranscribeTranslateInstruction(targetLanguages) };

    let response;
    try {
      response = await client.models.generateContent({
        model: GEMINI_MODEL,
        contents: { parts: [audioPart, textPart] },
        config: { responseMimeType: "application/json" }
      });
    } catch (innerErr) {
      console.error(`[STT+Translate] ${GEMINI_MODEL} failed, falling back to ${GEMINI_FALLBACK_MODEL}...`, innerErr);
      logEvent("model_fallback", { channelId, from: GEMINI_MODEL, to: GEMINI_FALLBACK_MODEL, path: "transcribe_translate", error: String(innerErr) });
      response = await client.models.generateContent({
        model: GEMINI_FALLBACK_MODEL,
        contents: { parts: [audioPart, textPart] },
        config: { responseMimeType: "application/json" }
      });
    }

    if (!response.text) return null;
    try {
      return JSON.parse(response.text.trim()) as TranslationPayload;
    } catch (parseErr) {
      console.error("[STT+Translate] Failed to parse model JSON response:", parseErr);
      logEvent("translation_error", { channelId, provider: "gemini", error: "json_parse_failed", raw: response.text.slice(0, 500) });
      return null;
    }
  } catch (err) {
    console.error("[STT+Translate] Gemini exception:", err);
    logEvent("stt_error", { channelId, provider: "gemini", path: "transcribe_translate", error: String(err) });
    return null;
  }
}

// Transcribes+translates (or transcribes then translates, on the OpenAI path)
// a single self-contained audio chunk and emits the result to the room.
// Called one chunk at a time per channel — see the processing/pendingChunks
// serialization in the audio-chunk handler below.
async function processAudioChunk(channelId: string, session: SessionState, chunk: Buffer) {
  const startedAt = Date.now();
  try {
    const targetLanguages = activeTargetLanguages(session);
    let payload: TranslationPayload | null = null;

    if (process.env.OPENAI_API_KEY) {
      // OpenAI has no single-call transcribe+translate mode — keep the
      // existing two-step flow (Whisper, then GPT/Gemini translation).
      const transcription = await transcribeAudio(chunk, session.mimeType || "audio/webm", channelId);
      console.log(`[Room ${channelId}] STT Text: "${transcription}"`);
      if (transcription && transcription.trim().length > 1) {
        payload = await translateText(transcription, targetLanguages, channelId);
      }
    } else {
      payload = await transcribeAndTranslate(chunk, session.mimeType, targetLanguages, channelId);
    }

    const latencyMs = Date.now() - startedAt;

    if (payload && payload.original && payload.original.trim().length > 1) {
      session.emptyTranscriptionStreak = 0;
      io.to(channelId).emit("translation-received", {
        original: payload.original,
        translations: payload.translations,
        channelId
      });
      console.log(`[Room ${channelId}] Dispatched live translated audio payload!`);
      // Logs full transcript + translations by product decision (see the
      // NOTE ON CONTENT above logEvent's definition) — this is the payload
      // that gives real debugging value, but it is real spoken content.
      logEvent("chunk_processed", {
        channelId,
        latencyMs,
        chunkBytes: chunk.length,
        targetLanguages,
        original: payload.original,
        translations: payload.translations
      });

      if (session.transmissionStartTime) {
        const now = Date.now();
        session.usageSeconds += (now - session.transmissionStartTime) / 1000;
        session.transmissionStartTime = now;
      }
      const totalMinutes = Math.ceil(session.usageSeconds / 60);
      io.to(channelId).emit("usage-update", { channelId, totalMinutes });
      console.log(`[Usage] Channel ${channelId}: ${session.usageSeconds}s used`);
    } else {
      // Repeated silence/noise with no intelligible speech — auto-stop after
      // a sustained streak so a forgotten mic in a quiet room doesn't keep
      // burning transcription calls indefinitely. (The hard time cap in the
      // audio-chunk handler is the backstop for noisy rooms, where this
      // streak never grows.)
      logEvent("chunk_empty", { channelId, latencyMs, chunkBytes: chunk.length, streak: session.emptyTranscriptionStreak + 1 });
      session.emptyTranscriptionStreak += 1;
      if (session.emptyTranscriptionStreak >= MAX_EMPTY_TRANSCRIPTION_STREAK) {
        stopSession(channelId, session, "idle");
      }
    }
  } catch (err) {
    console.error(`[Room ${channelId}] Error transcribing/translating chunk:`, err);
    logEvent("processing_error", { channelId, error: String(err) });
  }
}

// Socket communication engine
io.on("connection", (socket) => {
  console.log(`[Socket] Client connected: ${socket.id}`);

  // Broadcaster starts channel
  socket.on("create-channel", (arg: any) => {
    const parsed = parseChannelArg(arg);
    if (!parsed) return;
    const { channelId, token } = parsed;
    socket.join(channelId);
    console.log(`[Channel] Broadcaster joined room & created channel: ${channelId}`);

    const existing = channelSessions.get(channelId);
    if (existing) {
      // Reclaim (e.g. after a socket.io reconnect) only with a matching
      // token. Otherwise, just let this socket observe the room — do not
      // wipe someone else's in-progress broadcast.
      if (token && token === existing.broadcasterToken) {
        existing.broadcasterSocketId = socket.id;
        socket.emit("channel-created", { channelId, token: existing.broadcasterToken });
      }
      return;
    }

    const session = createSessionState();
    session.broadcasterSocketId = socket.id;
    session.broadcasterToken = randomUUID();
    channelSessions.set(channelId, session);
    socket.emit("channel-created", { channelId, token: session.broadcasterToken });
    logEvent("channel_created", { channelId });
  });

  // Broadcaster starts audio stream transmission
  socket.on("start-transmission", (arg: any) => {
    const parsed = parseChannelArg(arg);
    if (!parsed) return;
    const { channelId, token } = parsed;

    const session = channelSessions.get(channelId);
    if (!session || !token || token !== session.broadcasterToken) return;
    console.log(`[Channel] Transmission STARTED in: ${channelId}`);
    logEvent("transmission_started", { channelId });

    if (session.phraseInterval) {
      clearInterval(session.phraseInterval);
    }

    session.isLive = true;
    session.broadcasterSocketId = socket.id;
    session.emptyTranscriptionStreak = 0;
    session.lastActivityAt = Date.now();
    session.transmissionStartTime = Date.now();

    // Set up a fallback simulator interval to provide live test events immediately.
    // This turns off instantly when they speak into their microphone!
    if (!session.hasReceivedRealAudio) {
      session.phraseInterval = setInterval(() => {
        const index = session.phraseIndex;
        const payload = INSIGHTFUL_PHRASES[index];
        
        io.to(channelId).emit("translation-received", {
          original: payload.original,
          translations: payload.translations,
          channelId: channelId
        });

        console.log(`[Room ${channelId}] Dispatched fallback translation ${index}: "${payload.original.substring(0, 30)}..."`);
        session.phraseIndex = (index + 1) % INSIGHTFUL_PHRASES.length;

        // Usage tracking update
        if (session.transmissionStartTime) {
          const now = Date.now();
          const elapsed = (now - session.transmissionStartTime) / 1000;
          session.usageSeconds += elapsed;
          session.transmissionStartTime = now;
        }
        const totalMinutes = Math.ceil(session.usageSeconds / 60);
        io.to(channelId).emit("usage-update", { channelId, totalMinutes });
        console.log(`[Usage] Channel ${channelId}: ${session.usageSeconds}s used`);
      }, 4500);
    }

    channelSessions.set(channelId, session);
    io.to(channelId).emit("broadcast-live-status", { isLive: true });
  });

  // Broadcaster pauses audio stream transmission
  socket.on("stop-transmission", (arg: any) => {
    const parsed = parseChannelArg(arg);
    if (!parsed) return;
    const { channelId, token } = parsed;

    const session = channelSessions.get(channelId);
    if (!session || !token || token !== session.broadcasterToken) return;
    console.log(`[Channel] Transmission STOPPED in: ${channelId}`);
    stopSession(channelId, session, "stopped");
  });

  // Listener joins a channel room. Accepts a bare channelId (defaults to
  // en-US) or { channelId, lang } so the server knows which languages are
  // actually in demand and can skip translating the rest.
  socket.on("join-channel", (arg: any) => {
    let channelId: string;
    let lang = "en-US";
    if (typeof arg === "string") {
      if (arg.length === 0 || arg.length > 128) return;
      channelId = arg;
    } else if (arg && typeof arg === "object" && typeof arg.channelId === "string") {
      if (arg.channelId.length === 0 || arg.channelId.length > 128) return;
      channelId = arg.channelId;
      if (typeof arg.lang === "string" && arg.lang.length > 0 && arg.lang.length <= 16) {
        lang = arg.lang;
      }
    } else {
      return;
    }

    socket.join(channelId);
    console.log(`[Channel] Listener joined channel: ${channelId} (lang=${lang})`);
    logEvent("listener_joined", { channelId, lang });

    const session = channelSessions.get(channelId);
    if (session) {
      session.languageDemand.set(lang, (session.languageDemand.get(lang) || 0) + 1);
      const listenerLangs: Map<string, string> = ((socket.data as any).listenerLangs ||= new Map());
      listenerLangs.set(channelId, lang);
    }
    socket.emit("broadcast-live-status", { isLive: !!session?.isLive });
  });

  // Listener switches their selected language after joining — move their
  // demand count from the old language to the new one.
  socket.on("set-language", (arg: any) => {
    if (!arg || typeof arg !== "object" || typeof arg.channelId !== "string" || typeof arg.lang !== "string") return;
    if (arg.channelId.length === 0 || arg.channelId.length > 128 || arg.lang.length === 0 || arg.lang.length > 16) return;
    const { channelId, lang } = arg;

    const session = channelSessions.get(channelId);
    if (!session) return;

    const listenerLangs: Map<string, string> = ((socket.data as any).listenerLangs ||= new Map());
    const previousLang = listenerLangs.get(channelId);
    if (previousLang) {
      const count = session.languageDemand.get(previousLang) || 0;
      if (count <= 1) session.languageDemand.delete(previousLang);
      else session.languageDemand.set(previousLang, count - 1);
    }
    session.languageDemand.set(lang, (session.languageDemand.get(lang) || 0) + 1);
    listenerLangs.set(channelId, lang);
    logEvent("language_switched", { channelId, from: previousLang || null, to: lang });
  });

  // Raw audio chunks received (to transcribe and translate via Whisper/Gemini)
  socket.on("audio-chunk", async (data: { channelId: string; chunk: any; mimeType?: string; token?: string }) => {
    // Validate payload shape — reject malformed/garbage input defensively
    if (!data || typeof data !== "object" || typeof data.channelId !== "string") return;

    const session = channelSessions.get(data.channelId);
    if (!session) return;

    // Require the broadcaster token — without this, anyone who guessed or
    // scanned a channelId could stream audio into someone else's channel and
    // drive up their API bill.
    if (typeof data.token !== "string" || data.token !== session.broadcasterToken) {
      logEvent("auth_rejected", { channelId: data.channelId, socketId: socket.id });
      return;
    }

    // Per-socket rate cap: bound how many chunks a single connection can push
    // per minute, independent of the token check above (a legitimate token
    // doesn't excuse a runaway or malicious client from flooding the API).
    const now = Date.now();
    const timestamps: number[] = ((socket.data as any).chunkTimestamps ||= []);
    while (timestamps.length && now - timestamps[0] > 60_000) timestamps.shift();
    if (timestamps.length >= 40) { // ~2x the expected ~20/min at 3s chunks
      logEvent("rate_limited", { channelId: data.channelId, socketId: socket.id });
      return;
    }
    timestamps.push(now);

    // Liveness gate: stopped/expired sessions must not reach the API. This is
    // the load-bearing guard against a forgotten open mic burning credits —
    // without it, chunks kept being transcribed even after stop-transmission.
    if (!session.isLive) return;
    session.lastActivityAt = Date.now();

    // Hard cap on total broadcast duration, independent of client behavior.
    const liveSeconds = session.usageSeconds +
      (session.transmissionStartTime ? (Date.now() - session.transmissionStartTime) / 1000 : 0);
    if (liveSeconds > MAX_BROADCAST_MINUTES * 60) {
      stopSession(data.channelId, session, "max-duration");
      return;
    }

    // Convert raw chunk to safe Node Buffer (guarded — Buffer.from throws on
    // numbers, booleans, and other non-buffer-like values)
    let currentChunk: Buffer;
    try {
      if (Buffer.isBuffer(data.chunk)) {
        currentChunk = data.chunk;
      } else if (data.chunk instanceof ArrayBuffer) {
        currentChunk = Buffer.from(data.chunk);
      } else if (data.chunk && ArrayBuffer.isView(data.chunk)) {
        currentChunk = Buffer.from(data.chunk.buffer, data.chunk.byteOffset, data.chunk.byteLength);
      } else if (typeof data.chunk === "string" || Array.isArray(data.chunk)) {
        currentChunk = Buffer.from(data.chunk as any);
      } else {
        // Unsupported chunk type — ignore
        return;
      }
    } catch {
      return;
    }

    if (!currentChunk || currentChunk.length === 0) return;

    // Cheap size-ceiling guard: comfortably above any real ~3s audio chunk,
    // bounds worst-case payload size regardless of what a client claims.
    const MAX_CHUNK_SIZE = 1_000_000;
    if (currentChunk.length > MAX_CHUNK_SIZE) {
      logEvent("chunk_too_large", { channelId: data.channelId, size: currentChunk.length });
      return;
    }

    // Cheap size-floor guard: an encoded chunk that's just a container header
    // with no real audio frames stays tiny. Real silence detection happens
    // client-side on the raw PCM signal (before compression) — see BroadcasterView.
    // We don't try to gauge "amplitude" from compressed bytes here because Opus/AAC
    // data looks like noise regardless of loudness, so that would drop valid audio.
    const MIN_CHUNK_SIZE = 256;
    if (currentChunk.length < MIN_CHUNK_SIZE) {
      console.log(`[Room ${data.channelId}] Skipping tiny chunk (${currentChunk.length} bytes) - no audio frames`);
      return;
    }

    // Switch from simulated demo fallback to actual voice translation on first chunk
    if (!session.hasReceivedRealAudio) {
      session.hasReceivedRealAudio = true;
      if (session.phraseInterval) {
        clearInterval(session.phraseInterval);
        session.phraseInterval = null;
      }
      console.log(`[Room ${data.channelId}] Swapped from demo simulator to Live Microphone stream!`);
    }
    session.mimeType = data.mimeType || session.mimeType;

    // Serialize processing per channel: each chunk is a self-contained
    // recording (the client cycles its MediaRecorder per window instead of
    // timeslicing one long recording), so chunks are never concatenated —
    // just processed one at a time. If a call is already in flight, queue
    // this chunk instead of firing a concurrent request, which would double
    // cost and could return out of order.
    if (session.processing) {
      session.pendingChunks.push(currentChunk);
      if (session.pendingChunks.length > 3) {
        session.pendingChunks.shift();
        console.warn(`[Room ${data.channelId}] STT backlog — dropped oldest pending chunk`);
      }
      return;
    }

    session.processing = true;
    try {
      let chunk: Buffer | undefined = currentChunk;
      while (chunk) {
        await processAudioChunk(data.channelId, session, chunk);
        chunk = session.pendingChunks.shift();
      }
    } finally {
      session.processing = false;
    }
  });

  socket.on("disconnect", () => {
    console.log(`[Socket] Client disconnected: ${socket.id}`);
    for (const [channelId, session] of channelSessions) {
      if (session.broadcasterSocketId === socket.id && session.isLive) {
        stopSession(channelId, session, "broadcaster-disconnected");
      }
    }

    // Release this socket's language demand so a departed listener doesn't
    // keep paying to translate into a language nobody is listening in.
    const listenerLangs: Map<string, string> | undefined = (socket.data as any).listenerLangs;
    if (listenerLangs) {
      for (const [channelId, lang] of listenerLangs) {
        const session = channelSessions.get(channelId);
        if (!session) continue;
        const count = session.languageDemand.get(lang) || 0;
        if (count <= 1) session.languageDemand.delete(lang);
        else session.languageDemand.set(lang, count - 1);
        logEvent("listener_left", { channelId, lang });
      }
    }
  });
});

async function startServer() {
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  server.listen(PORT, "0.0.0.0", () => {
    console.log(`=============================================================`);
    console.log(`🎙️  LiveWord Server initialized actively on Port: ${PORT}`);
    console.log(`🔗  Local Broadcaster console: http://localhost:${PORT}`);
    console.log(`=============================================================`);
  });
}

startServer();
