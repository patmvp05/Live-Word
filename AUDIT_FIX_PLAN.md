# LiveWord — Full Audit Fix Plan

**Audience:** an AI coding agent (or developer) implementing these fixes. Follow phases IN ORDER.
Every finding below was verified against the actual code by an independent reviewer. File/line anchors
refer to the current branch (`claude/ipad-phone-translation-80dtey`, commit `bd36601`). Line numbers may
drift as you edit — always locate by the quoted code, not the number.

## Context — why this plan exists

The owner burned through API credits once already and rejected LiveKit ($50/mo) on cost. The audit found
the burn had FOUR compounding causes, all still live:

1. **The primary Gemini model `gemini-1.5-flash` has been SHUT DOWN by Google (every call 404s).**
   Every single request silently falls through to the fallback `gemini-3.5-flash`, which is a premium
   model (~$1.50/$9 per M tokens — roughly 6–12× the price of the current budget model). The error is
   swallowed by a `catch`, so nothing in the logs makes this obvious.
2. **Every transcription call re-sends and re-transcribes the first 3 seconds of speech.** The server
   stores the ENTIRE first MediaRecorder chunk (header + ~3s of audio) and prepends it to every later
   chunk (`Buffer.concat([session.header, currentChunk])`). ~2× audio payload per call, plus the first
   utterance's text can appear duplicated in every transcript line.
3. **Nothing ever stops a session.** No max duration, no idle stop, no disconnect cleanup. A forgotten
   open mic in a noisy room = ~1,200 STT calls/hour indefinitely. The client silence gate (avg < 3) only
   trips on near-total silence and samples a single ~1.3ms instant per 3s chunk.
4. **No auth or rate limits.** Channel IDs are 5 guessable chars, CORS is `*` (and non-browser clients
   ignore CORS entirely). Anyone can stream chunks into a channel and drive the owner's bill, or emit
   `create-channel` for an active channel and wipe a live session.

## Ground rules for the implementing agent

- **Constraints:** keep it cheap (no LiveKit, no new paid services, no new heavy deps), keep it working
  on iPad/iPhone Safari, keep the demo/fallback phrase simulator working.
- **Do not add npm dependencies.** Everything here is doable with what's installed.
- **After every phase:** run `npm run lint && npm run build && npm run fuzz` — all three must pass.
  The fuzzer needs no API keys and makes zero billable calls.
- **Commit once per phase** with the phase name in the commit message. Push to
  `claude/ipad-phone-translation-80dtey`.
- **Never call the real Gemini/OpenAI APIs while testing.** Test with keys unset.
- Where this plan and the code disagree on a line number, trust the quoted code snippet.

---

## Phase 0 — One-line critical fixes (do these first, ~15 min)

### 0.1 Fix dead/premium Gemini models — make model IDs env-configurable  `server.ts`
**Finding (HIGH, verified):** `gemini-1.5-flash` is shut down (404 on every call); all traffic silently
falls back to premium `gemini-3.5-flash`. This is the single biggest cost bug.

There are 4 model-string call sites: two in `transcribeAudio` (primary + fallback, near lines 163–173)
and two in `translateText` (near lines 261–279). Add near the top of server.ts:

```ts
const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-3.1-flash-lite";
const GEMINI_FALLBACK_MODEL = process.env.GEMINI_FALLBACK_MODEL || "gemini-3.5-flash";
```

Replace `"gemini-1.5-flash"` with `GEMINI_MODEL` and `"gemini-3.5-flash"` with `GEMINI_FALLBACK_MODEL`
at all 4 sites. Also change the two `console.warn` fallback messages to `console.error` and include the
failing model name, so a dead primary is loud, e.g.
`console.error(\`[STT] ${GEMINI_MODEL} failed, falling back to ${GEMINI_FALLBACK_MODEL}\`, innerErr)`.

Why these defaults (verified against live docs, July 2026): `gemini-3.1-flash-lite` is the current
cheapest model (~$0.25/$1.50 per M tokens) with improved speech-recognition audio input.
Do NOT use `gemini-2.5-flash-lite` — it shuts down July 22, 2026. `gemini-3.5-flash` exists and works
(it is what has been serving all traffic) — it is fine as the rarely-used fallback.

### 0.2 Respect `process.env.PORT` — required for Cloud Run  `server.ts:18`
```ts
// before
const PORT = 3000;
// after
const PORT = parseInt(process.env.PORT || "3000", 10);
```

### 0.3 Update `.env.example`
Add (with comments): `GEMINI_MODEL=gemini-3.1-flash-lite`, `GEMINI_FALLBACK_MODEL=gemini-3.5-flash`,
`MAX_BROADCAST_MINUTES=120`, `ALLOWED_ORIGIN=` (used in Phases 1 and 4).

**Acceptance:** lint/build/fuzz pass. `grep -n "gemini-1.5-flash" server.ts` returns nothing.

---

## Phase 1 — Session lifecycle & burn guards (server + one client listener)

All in `server.ts` unless noted. These stop the "nothing ever ends a session" class.

### 1.1 Extend `SessionState`
Add fields to the interface and to BOTH places a fresh session object is built (`create-channel`
handler and the `||` fallback inside `start-transmission`):

```ts
interface SessionState {
  // ...existing fields...
  isLive: boolean;                  // true only between start- and stop-transmission
  broadcasterSocketId: string | null;
  emptyTranscriptionStreak: number; // consecutive empty STT results
  lastActivityAt: number;           // ms epoch, for the idle sweep
}
```

### 1.2 Set/clear the flags
- `create-channel`: set `broadcasterSocketId = socket.id`, `lastActivityAt = Date.now()`.
- `start-transmission`: set `isLive = true`, `broadcasterSocketId = socket.id`,
  `emptyTranscriptionStreak = 0`, `lastActivityAt = Date.now()`.
- `stop-transmission`: set `isLive = false` (keep the existing interval-clear and usage fold-in).

### 1.3 Gate the audio-chunk handler on liveness — THE load-bearing guard
At the top of the `audio-chunk` handler, right after the session lookup succeeds:

```ts
if (!session.isLive) return;   // stopped/expired sessions must not reach the API
session.lastActivityAt = Date.now();
```

### 1.4 Hard max-duration cap
Still in `audio-chunk`, before calling `transcribeAudio`:

```ts
const MAX_BROADCAST_MINUTES = parseInt(process.env.MAX_BROADCAST_MINUTES || "120", 10);
const liveSeconds = session.usageSeconds +
  (session.transmissionStartTime ? (Date.now() - session.transmissionStartTime) / 1000 : 0);
if (liveSeconds > MAX_BROADCAST_MINUTES * 60) {
  stopSession(data.channelId, session, "max-duration");
  return;
}
```

Write the helper once and reuse it everywhere a session ends:

```ts
function stopSession(channelId: string, session: SessionState, reason: string) {
  if (session.phraseInterval) { clearInterval(session.phraseInterval); session.phraseInterval = null; }
  if (session.transmissionStartTime) {
    session.usageSeconds += (Date.now() - session.transmissionStartTime) / 1000;
    session.transmissionStartTime = null;
  }
  session.isLive = false;
  io.to(channelId).emit("broadcast-live-status", { isLive: false, reason });
  console.log(`[Channel] Session ${channelId} stopped (${reason})`);
}
```

Refactor `stop-transmission` to call `stopSession(channelId, session, "stopped")`.

### 1.5 Auto-stop after sustained empty transcriptions
In `audio-chunk`, after `transcribeAudio` returns: if the transcription is empty/whitespace, increment
`session.emptyTranscriptionStreak`; else reset it to 0. If the streak reaches 40 (~2 min of dead air),
call `stopSession(channelId, session, "idle")` and return. (This helps quiet rooms; the Phase 1.4 time
cap is the guard for noisy rooms.)

### 1.6 Disconnect cleanup — kills the orphaned-interval leak
Replace the log-only `disconnect` handler:

```ts
socket.on("disconnect", () => {
  console.log(`[Socket] Client disconnected: ${socket.id}`);
  for (const [channelId, session] of channelSessions) {
    if (session.broadcasterSocketId === socket.id) {
      stopSession(channelId, session, "broadcaster-disconnected");
    }
  }
});
```

Do NOT delete the map entry here — socket.io auto-reconnect would race it (the client re-emits
`create-channel` on reconnect). Deletion happens in the sweep (1.7).

### 1.7 Idle-session sweep — fixes the unbounded `channelSessions` growth
Module level, once, after the map is declared:

```ts
setInterval(() => {
  const cutoff = Date.now() - 10 * 60 * 1000; // 10 min idle
  for (const [channelId, session] of channelSessions) {
    if (!session.isLive && (session.lastActivityAt || 0) < cutoff) {
      if (session.phraseInterval) clearInterval(session.phraseInterval);
      channelSessions.delete(channelId);
      console.log(`[Sweep] Removed idle session ${channelId}`);
    }
  }
}, 60_000);
```

### 1.8 Fix the "live" status lie to late joiners
In `join-channel`, replace
`const isActive = !!(session?.phraseInterval || session?.hasReceivedRealAudio);`
with `const isActive = !!session?.isLive;`.

### 1.9 Client: react to server-side stops + fix teardown ordering  `src/components/BroadcasterView.tsx`
- In the main `useEffect` where socket listeners are registered, add:
  ```ts
  socket.on("broadcast-live-status", (s: { isLive: boolean; reason?: string }) => {
    if (!s.isLive) stopMicrophone();
  });
  ```
  Guard `stopMicrophone` so it's a no-op when already stopped (check `mediaRecorderRef.current`).
  NOTE: `stopMicrophone` emits `stop-transmission`; with the guard this does not loop (server's
  stopSession only emits when called, and a second stop-transmission on a stopped session is harmless).
- In the same effect's cleanup (currently: disconnect socket → cancel rAF → close AudioContext →
  `stopMicrophone()`), reorder to `stopMicrophone()` FIRST, then `socket.disconnect()`. Today the
  `stop-transmission` emit happens after disconnect and never reaches the server — even graceful
  back-navigation leaks the session.

**Acceptance:** lint/build/fuzz pass. Manual check with `npm run dev` (no API keys): start broadcast,
kill the tab → server logs `broadcaster-disconnected` and the demo interval stops; wait 10+ min →
sweep log removes the session.

---

## Phase 2 — Audio pipeline rework (client + server TOGETHER — do not split this phase)

This phase removes the header-prepend duplication (2× cost + duplicate transcript text), makes every
chunk self-contained (also more correct on iOS fMP4), fixes the silence gate, serializes API calls, and
merges transcribe+translate into ONE model call (halves latency and per-chunk LLM round-trips).

### 2.1 Client: recorder cycling — every blob is a complete standalone file  `BroadcasterView.tsx`
Replace `recorder.start(3000)` (single long-lived recorder with timeslice) with a stop/start cycle:

```ts
recorder.start();                       // NO timeslice argument
const cycle = setInterval(() => {
  if (mediaRecorderRef.current?.state === "recording") {
    mediaRecorderRef.current.stop();    // fires ondataavailable with a COMPLETE file
  }
}, 3000);
cycleIntervalRef.current = cycle;       // add this ref; clear it in stopMicrophone

recorder.onstop = () => {
  // restart for the next window unless the user stopped broadcasting
  if (isBroadcastingRef.current && streamRef.current?.active) {
    recorder.start();
  }
};
```

(`isBroadcastingRef` is added in Phase 5.1 — add it now if doing phases in order; set it `true` in
`startMicrophone`, `false` at the top of `stopMicrophone`.)
Keep `ondataavailable` as the emit point. Each blob now decodes on its own — Safari fMP4 fragments
included, since each file has its own `ftyp/moov`.

### 2.2 Client: replace the point-sample silence gate with a rolling peak  `BroadcasterView.tsx`
The current gate reads the analyser once at the chunk boundary (a ~1.3ms window) — it drops chunks
containing speech and passes silent ones. Replace with a rolling peak sampled across the window:

```ts
// refs: const peakLevelRef = useRef(0);
// in startMicrophone, after the analyser is wired:
const meter = setInterval(() => {
  analyser.getByteTimeDomainData(dataArray);       // time domain, NOT frequency
  let peak = 0;
  for (let i = 0; i < dataArray.length; i++) {
    const dev = Math.abs(dataArray[i] - 128);
    if (dev > peak) peak = dev;
  }
  if (peak > peakLevelRef.current) peakLevelRef.current = peak;
}, 150);
meterIntervalRef.current = meter;                   // clear in stopMicrophone
```

In `ondataavailable`: send the chunk only if `peakLevelRef.current >= 6` (deviation on the 0–128 scale;
~5% amplitude), then reset `peakLevelRef.current = 0`. Remove the old `getByteFrequencyData` average
check. With recorder cycling there is no header dependency, so it is now SAFE to drop any chunk,
including the first.

### 2.3 Server: delete the header-prepend machinery  `server.ts`
In the `audio-chunk` handler: remove `session.header` storage, the `isFirstChunk` logic, and
`Buffer.concat([session.header, currentChunk])`. Pass `currentChunk` directly to the model. Keep
`session.mimeType = data.mimeType || null` (set it whenever provided). Remove `header` from
`SessionState` and the `session.header = null` reset in `stop-transmission`. **This must land in the
same commit as 2.1** — standalone files with a prepended extra file would re-introduce duplication.

### 2.4 Server: per-channel in-flight serialization with a bounded queue  `server.ts`
Prevents concurrent API calls (cost spikes) and out-of-order translations when the API is slower than
the 3s cadence. Add `processing: boolean` and `pendingChunks: Buffer[]` to `SessionState` (init in both
construction sites). In `audio-chunk`, after the validation/liveness gates:

```ts
if (session.processing) {
  session.pendingChunks.push(currentChunk);
  if (session.pendingChunks.length > 3) {        // live captioning: drop the OLDEST, keep fresh
    session.pendingChunks.shift();
    console.warn(`[Room ${data.channelId}] STT backlog — dropped oldest pending chunk`);
  }
  return;
}
session.processing = true;
try {
  let chunk: Buffer | undefined = currentChunk;
  while (chunk) {
    await processChunk(data.channelId, session, chunk);   // extract existing transcribe→emit logic
    chunk = session.pendingChunks.shift();
  }
} finally {
  session.processing = false;
}
```

IMPORTANT: chunks are now standalone files — process them one at a time in order; NEVER
`Buffer.concat` two standalone files (the result is not decodable).

### 2.5 Server: merge transcribe+translate into ONE Gemini call  `server.ts`
Today every chunk costs two serial LLM round-trips (audio→text, then text→5 translations). Gemini
accepts audio input with a JSON response directly. Add `transcribeAndTranslate(audioBuffer, mimeType)`:
send the audio part plus a text part combining the existing transcription instruction and the existing
5-language JSON translation instruction (reuse the JSON shape from `translateText`, adding: *"If there
is no intelligible speech, return exactly {\"original\": \"\", \"translations\": {}}"*), with
`config: { responseMimeType: "application/json" }` and the same primary/fallback model pattern from
Phase 0.1. In the chunk path, call it instead of the two-step; skip emitting when `original` is empty.
Keep the existing `transcribeAudio`/`translateText` functions for the OpenAI path: if
`process.env.OPENAI_API_KEY` is set, use the old two-step (Whisper has no translate-to-5 mode);
otherwise use the merged single call. Parsing guard: wrap `JSON.parse` in try/catch; on failure log and
skip the chunk (do NOT retry — retries double cost).

**Acceptance:** lint/build/fuzz pass. With `npm run dev` and NO keys: broadcasting logs show chunks
arriving with no "Registered container EBML headers" line (it's gone), and no crash. Optionally, with a
real key and a 1-minute test: transcript lines no longer repeat the first utterance, and each spoken
sentence appears exactly once.

---

## Phase 3 — Listener TTS: stop cutting sentences off  `src/components/ListenerView.tsx`

**Finding (HIGH, verified):** `speakOutput` starts with `window.speechSynthesis.cancel()`, and new
translations arrive every ~3–5s while TTS of a sentence takes longer — playback is perpetually cut off
mid-sentence. Listeners never hear a complete thought.

Fix — queue with a small cap instead of cancel-always:
- Add `const pendingUtterancesRef = useRef(0);`
- Give `speakOutput` a new optional param `interrupt = false`.
- In `speakOutput`:
  ```ts
  if (interrupt || pendingUtterancesRef.current >= 2) {
    window.speechSynthesis.cancel();          // drop stale backlog, keep only the newest
    pendingUtterancesRef.current = 0;
    setTimeout(() => reallySpeak(text, ...), 0); // some Chromium builds drop speak() called sync after cancel()
    return;
  }
  reallySpeak(text, ...);
  ```
  where `reallySpeak` builds the utterance exactly as today, plus: increment `pendingUtterancesRef`
  before `speak()`, decrement in both `onend` and `onerror`.
- The voice-preview call (the `select` onChange handler) passes `interrupt = true` — immediate feedback
  is correct there.
- Leave the 10s keepalive, unmount cleanup, and Voice OFF cancel as they are.

Also (trivial, same file): the join overlay hardcodes `CHANNEL STATUS: ACTIVE` before any socket
exists. Change the badge text to `READY` (or bind it to real status after join). Honest UI, one line.

**Acceptance:** lint/build pass. Manual: with demo mode (no keys) and Voice ON, sentences complete;
when phrases arrive faster than speech, old backlog is skipped but the newest phrase always plays.

---

## Phase 4 — Abuse guards: auth token, create-channel protection, rate + size caps  `server.ts` + client

**Finding (HIGH, verified):** no auth, open CORS, guessable 5-char IDs. Attackers can stream chunks into
a channel (bill abuse) or reset a live session via `create-channel`.

### 4.1 Broadcaster token
- Server, `create-channel`: if NO session exists → generate `broadcasterToken` (e.g.
  `crypto.randomUUID()` — import `crypto` from `node:crypto`), store on the session, reply
  `socket.emit("channel-created", { channelId, token })`. If a session EXISTS → only reset it when the
  payload carries the matching token; otherwise just `socket.join(channelId)` and re-associate
  `broadcasterSocketId` **only if the token matches**. Change the event payload to
  `{ channelId, token? }` (keep accepting a bare string for one release: `typeof arg === "string"`).
- Server: `start-transmission`, `stop-transmission`, `audio-chunk` — require `token` in the payload to
  match `session.broadcasterToken`; silently drop otherwise. `join-channel` stays open (listeners).
- Client `BroadcasterView.tsx`: on `channel-created`, store the token in a ref AND
  `sessionStorage.setItem("lw-token-" + channelId, token)` (survives socket.io reconnects and page
  reloads). Send `{ channelId, token }` on start/stop/audio-chunk. On reconnect, `create-channel`
  already re-fires — include the stored token so the broadcaster reclaims the session.
- **Update `fuzz/monkey-fuzz.mjs`:** it emits token-less events — that is now the point (they must be
  dropped, not crash). Add one legitimate flow to the liveness section: emit `create-channel` with a
  fresh id, await `channel-created`, then `start-transmission` with the token and assert
  `broadcast-live-status` arrives. Keep the token-less barrage as-is.

### 4.2 Caps (cheap, in the audio-chunk handler)
- Max chunk size: `if (currentChunk.length > 1_000_000) return;` (1MB ≫ any real 3s audio chunk).
- Per-socket rate: track `socket.data.chunkTimestamps: number[]`; push `Date.now()`, drop entries older
  than 60s, and if `length > 40` (40 chunks/min ≫ the legit ~20) drop the chunk.
- Note: the usage ceiling (Phase 1.4) is the real cost backstop — an attacker with their own channel
  still hits the per-channel cap.

### 4.3 CORS
`origin: process.env.ALLOWED_ORIGIN || "*"` in the `Server` options — locked down in prod via env,
frictionless in dev. (CORS only stops browsers; the token + caps above are the real controls.)

**Acceptance:** lint/build/fuzz pass (fuzzer updated per 4.1). Manual: DevTools console
`socket.emit("audio-chunk", {channelId: "<live id>", chunk: new ArrayBuffer(9999)})` from a second tab
does nothing (no STT log line).

---

## Phase 5 — Small verified fixes (each independent, all in `src/components/BroadcasterView.tsx`)

1. **Visualizer never renders** (stale closure): add `isBroadcastingRef` (see 2.1), change `draw`'s
   guard from `!isBroadcasting` to `!isBroadcastingRef.current`, and in `stopMicrophone` add
   `if (animationFrameRef.current) { cancelAnimationFrame(animationFrameRef.current); animationFrameRef.current = null; }`.
2. **AudioContext double-close:** unmount cleanup currently closes the context (no catch) AND calls
   `stopMicrophone()` which closes again. Remove the direct `close()` from the cleanup (keep
   `stopMicrophone()`, which already guards), and in `stopMicrophone` null the ref after closing:
   `audioContextRef.current?.close().catch(() => {}); audioContextRef.current = null;`
3. **Transcript timestamps:** `transcript` becomes `{ text: string; ts: number }[]`; store
   `ts: Date.now()` in the `translation-received` handler; render `new Date(line.ts).toLocaleTimeString(...)`.
   (Today every row shows the render-time clock, so all history rewrites on each update.)

**Acceptance:** lint/build pass; visualizer bars animate while speaking (this was broken before —
verify it now works); transcript times stay fixed as new lines arrive.

---

## Phase 6 (optional, biggest remaining cost win) — translate only to languages listeners actually use

Today every chunk is translated into all 5 languages even with zero listeners, and translation output
is the dominant token cost. Server: track per-channel language demand — on `join-channel` accept
`{ channelId, lang }` (default `en-US`), keep `Map<lang, count>` on the session, add a
`set-language { channelId, lang }` event (client emits on join and on language switch; decrement old,
increment new; decrement on listener disconnect via `socket.data`). Build the translation prompt's
target-language list dynamically from languages with count > 0 (plus `en-US` for the broadcaster's
transcript feed). Listener fallback already exists (`msg.translations[selectedLang.code] || msg.original`),
so a just-switched listener sees the original for one message — acceptable. Expected saving: ~60–80% of
translation output tokens for typical single-language audiences.

---

## Verification appendix

After ALL phases: `npm run lint && npm run build && npm run fuzz` — all green, then a manual pass with
`npm run dev`, no API keys (demo mode): host a channel, join from a second tab/phone via QR, confirm
demo phrases flow + TTS completes sentences + visualizer animates + killing the host tab stops the
listener's "live" badge within seconds. Finally, with a real `GEMINI_API_KEY`, speak ~1 minute and
confirm: each sentence transcribed once (no duplicated first utterance), usage-update minutes advance,
one `[STT]` log per spoken chunk, silence produces no `[STT]` lines.

**Cost sanity (after fixes, `gemini-3.1-flash-lite`, single-call pipeline):** ~20 chunks/min speech,
~100–150 audio tokens + ~300 prompt tokens in, ~150 JSON tokens out per chunk → roughly **$0.005–0.01
per spoken minute** (≈ $5–10 per 1,000 minutes of continuous speech; typical sessions with pauses less —
and Phase 6 cuts it further). Before this plan the same traffic ran on `gemini-3.5-flash` with doubled
audio and no session caps — an order of magnitude more.

**Deployment notes:** microphone capture (`getUserMedia`) requires HTTPS or `localhost` — an
`http://<LAN-IP>:3000` QR link lets listeners work but blocks a phone from BROADCASTING; use the
deployed HTTPS URL to host from an iPhone/iPad. Cloud Run needs Phase 0.2 (env PORT). Set
`ALLOWED_ORIGIN` in prod. Model IDs are env-swappable (Phase 0.1) because Google retires models
aggressively — re-verify IDs at deploy time.
