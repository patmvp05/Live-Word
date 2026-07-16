import "dotenv/config";
import express from "express";
import http from "http";
import { Server } from "socket.io";
import path from "path";
import { createServer as createViteServer } from "vite";
import { GoogleGenAI } from "@google/genai";

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: "*",
    methods: ["GET", "POST"]
  }
});

const PORT = parseInt(process.env.PORT || "3000", 10);

// Model IDs are env-configurable because Google retires Gemini models
// aggressively — re-verify these against current docs at deploy time.
const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-3.1-flash-lite";
const GEMINI_FALLBACK_MODEL = process.env.GEMINI_FALLBACK_MODEL || "gemini-3.5-flash";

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
  header: Buffer | null;
  phraseInterval: NodeJS.Timeout | null;
  phraseIndex: number;
  hasReceivedRealAudio: boolean;
  mimeType: string | null;
  usageSeconds: number;
  transmissionStartTime: number | null;
  isLive: boolean;
  broadcasterSocketId: string | null;
  emptyTranscriptionStreak: number;
  lastActivityAt: number;
}

function createSessionState(): SessionState {
  return {
    header: null,
    phraseInterval: null,
    phraseIndex: 0,
    hasReceivedRealAudio: false,
    mimeType: null,
    usageSeconds: 0,
    transmissionStartTime: null,
    isLive: false,
    broadcasterSocketId: null,
    emptyTranscriptionStreak: 0,
    lastActivityAt: Date.now()
  };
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

// Real-time Audio Transcription service
async function transcribeAudio(audioBuffer: Buffer, mimeType: string): Promise<string> {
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
      }
    } catch (err) {
      console.error("[STT] OpenAI Whisper exception:", err);
    }
  }

  // Backup / Default: Native Gemini API
  if (geminiKey) {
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
        response = await client.models.generateContent({
          model: GEMINI_FALLBACK_MODEL,
          contents: { parts: [audioPart, textPart] }
        });
      }

      return response.text?.trim() || "";
    } catch (err) {
      console.error("[STT] Gemini transcription exception:", err);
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

async function translateText(text: string): Promise<TranslationPayload | null> {
  const openAIKey = process.env.OPENAI_API_KEY;
  const geminiKey = process.env.GEMINI_API_KEY;

  const systemInstruction = `You are an expert translation engine for the LiveWord app. Translate the inputted spoken text into the requested languages precisely.
Target languages:
- English (en-US)
- Spanish (es-ES)
- Vietnamese (vi-VN)
- Korean (ko-KR)
- Chinese (zh-CN)

Provide the output strictly in a JSON object with this exact key/structure:
{
  "original": "clean English transcription version of input text",
  "translations": {
    "en-US": "original text in english",
    "es-ES": "spanish translation",
    "vi-VN": "vietnamese translation",
    "ko-KR": "korean translation",
    "zh-CN": "chinese translation"
  }
}
Output only valid stringified JSON. No Markdown block decoration.`;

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
      }
    } catch (err) {
      console.error("[Translation] OpenAI GPT exception:", err);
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
    }
  }

  console.warn("[Translation] No configured API keys found for translation.");
  return null;
}

// Socket communication engine
io.on("connection", (socket) => {
  console.log(`[Socket] Client connected: ${socket.id}`);

  // Broadcaster starts channel
  socket.on("create-channel", (channelId: string) => {
    if (typeof channelId !== "string" || channelId.length === 0 || channelId.length > 128) return;
    socket.join(channelId);
    console.log(`[Channel] Broadcaster joined room & created channel: ${channelId}`);

    // Clean up existing session if any
    const existing = channelSessions.get(channelId);
    if (existing?.phraseInterval) {
      clearInterval(existing.phraseInterval);
    }

    const session = createSessionState();
    session.broadcasterSocketId = socket.id;
    channelSessions.set(channelId, session);
  });

  // Broadcaster starts audio stream transmission
  socket.on("start-transmission", (channelId: string) => {
    if (typeof channelId !== "string" || channelId.length === 0 || channelId.length > 128) return;
    console.log(`[Channel] Transmission STARTED in: ${channelId}`);

    const session = channelSessions.get(channelId) || createSessionState();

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
  socket.on("stop-transmission", (channelId: string) => {
    if (typeof channelId !== "string" || channelId.length === 0 || channelId.length > 128) return;
    console.log(`[Channel] Transmission STOPPED in: ${channelId}`);
    const session = channelSessions.get(channelId);
    if (session) {
      session.header = null; // Reset header stream for new speech
      stopSession(channelId, session, "stopped");
    }
  });

  // Listener joins a channel room
  socket.on("join-channel", (channelId: string) => {
    if (typeof channelId !== "string" || channelId.length === 0 || channelId.length > 128) return;
    socket.join(channelId);
    console.log(`[Channel] Listener joined channel: ${channelId}`);

    // Check if channel currently has active transmission running
    const session = channelSessions.get(channelId);
    socket.emit("broadcast-live-status", { isLive: !!session?.isLive });
  });

  // Raw audio chunks received (to transcribe and translate via Whisper/Gemini)
  socket.on("audio-chunk", async (data: { channelId: string; chunk: any; mimeType?: string }) => {
    // Validate payload shape — reject malformed/garbage input defensively
    if (!data || typeof data !== "object" || typeof data.channelId !== "string") return;

    const session = channelSessions.get(data.channelId);
    if (!session) return;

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

    // Save initial chunk containing container formats & headers
    let isFirstChunk = false;
    if (!session.header) {
      session.header = currentChunk;
      session.mimeType = data.mimeType || null;
      channelSessions.set(data.channelId, session);
      console.log(`[Room ${data.channelId}] Registered container EBML headers (${currentChunk.length} bytes)`);
      isFirstChunk = true;
    }

    // Prepend container headers so chunk is standalone decodable by transcription model
    const playableBuffer = isFirstChunk ? currentChunk : Buffer.concat([session.header, currentChunk]);

    try {
      const transcription = await transcribeAudio(playableBuffer, session.mimeType || "audio/webm");
      console.log(`[Room ${data.channelId}] STT Text: "${transcription}"`);

      if (transcription && transcription.trim().length > 1) {
        session.emptyTranscriptionStreak = 0;
        const payload = await translateText(transcription);
        if (payload) {
          io.to(data.channelId).emit("translation-received", {
            original: payload.original,
            translations: payload.translations,
            channelId: data.channelId
          });
          console.log(`[Room ${data.channelId}] Dispatched live translated audio payload!`);

          // Usage tracking update
          if (session.transmissionStartTime) {
            const now = Date.now();
            const elapsed = (now - session.transmissionStartTime) / 1000;
            session.usageSeconds += elapsed;
            session.transmissionStartTime = now;
          }
          const totalMinutes = Math.ceil(session.usageSeconds / 60);
          io.to(data.channelId).emit("usage-update", {
            channelId: data.channelId,
            totalMinutes
          });
          console.log(`[Usage] Channel ${data.channelId}: ${session.usageSeconds}s used`);
        }
      } else {
        // Repeated silence/noise with no intelligible speech — auto-stop after
        // a sustained streak so a forgotten mic in a quiet room doesn't keep
        // burning transcription calls indefinitely. (The hard time cap above
        // is the backstop for noisy rooms, where this streak never grows.)
        session.emptyTranscriptionStreak += 1;
        if (session.emptyTranscriptionStreak >= MAX_EMPTY_TRANSCRIPTION_STREAK) {
          stopSession(data.channelId, session, "idle");
        }
      }
    } catch (err) {
      console.error(`[Room ${data.channelId}] Error transcribing/translating current chunk:`, err);
    }
  });

  socket.on("disconnect", () => {
    console.log(`[Socket] Client disconnected: ${socket.id}`);
    for (const [channelId, session] of channelSessions) {
      if (session.broadcasterSocketId === socket.id && session.isLive) {
        stopSession(channelId, session, "broadcaster-disconnected");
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
