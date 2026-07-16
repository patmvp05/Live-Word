/**
 * Monkey fuzz test for the LiveWord socket server.
 *
 * Spawns the server with NO API keys (so transcribeAudio/translateText return
 * early and never make real billable API calls), then bombards every socket
 * event handler with random and malformed payloads. The goal is to prove the
 * server survives garbage input without crashing or leaking unhandled errors.
 *
 * Usage:  node fuzz/monkey-fuzz.mjs [iterations]
 * Exit code 0 = server stayed alive, 1 = server crashed / failed liveness.
 */
import { spawn } from "node:child_process";
import { io } from "socket.io-client";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const PORT = 3000;
const ITERATIONS = parseInt(process.argv[2] || "2000", 10);

// ---- Random payload generators ----------------------------------------------

function randInt(max) {
  return Math.floor(Math.random() * max);
}

const GARBAGE_PRIMITIVES = [
  null,
  undefined,
  0,
  1,
  -1,
  NaN,
  Infinity,
  true,
  false,
  "",
  "x",
  "A".repeat(10000),
  {},
  [],
  { channelId: null },
  { channelId: 12345 },
  { channelId: {} },
  { foo: "bar" },
  Symbol.iterator?.toString?.() ?? "sym",
];

function randomChannelId() {
  const choice = randInt(8);
  switch (choice) {
    case 0: return "FUZZ1";              // valid-ish
    case 1: return null;
    case 2: return undefined;
    case 3: return randInt(1e9);         // number
    case 4: return {};                   // object
    case 5: return [];                   // array
    case 6: return "X".repeat(randInt(5000)); // huge / empty string
    case 7: return Math.random().toString(36).slice(2); // random valid string
  }
}

function randomChunk() {
  const choice = randInt(11);
  switch (choice) {
    case 0: return null;
    case 1: return undefined;
    case 2: return randInt(1000);                       // number — would break Buffer.from
    case 3: return true;                                // boolean
    case 4: return "a random string chunk";             // string
    case 5: return {};                                  // empty object
    case 6: return { buffer: "not a real buffer" };     // fake buffer-like
    case 7: return new ArrayBuffer(randInt(4096));      // empty arraybuffer
    case 8: {                                           // random-filled typed array
      const len = randInt(8192);
      const arr = new Uint8Array(len);
      for (let i = 0; i < len; i++) arr[i] = randInt(256);
      return arr;
    }
    case 9: {                                           // huge buffer (stress)
      const len = 100000 + randInt(400000);
      const arr = new Uint8Array(len);
      for (let i = 0; i < len; i++) arr[i] = randInt(256);
      return arr;
    }
    case 10: return Array.from({ length: randInt(2000) }, () => randInt(256));
  }
}

function randomToken() {
  const choice = randInt(4);
  switch (choice) {
    case 0: return undefined;             // no token — must be rejected
    case 1: return null;
    case 2: return 12345;                 // wrong type
    case 3: return "not-a-real-token";    // well-formed but wrong value
  }
}

function randomAudioPayload() {
  const choice = randInt(7);
  switch (choice) {
    case 0: return GARBAGE_PRIMITIVES[randInt(GARBAGE_PRIMITIVES.length)];
    case 1: return { channelId: randomChannelId(), chunk: randomChunk(), token: randomToken() };
    case 2: return { channelId: randomChannelId(), chunk: randomChunk(), mimeType: randInt(2) ? 12345 : "audio/" + Math.random(), token: randomToken() };
    case 3: return { chunk: randomChunk() };            // missing channelId
    case 4: return { channelId: randomChannelId() };    // missing chunk and token
    case 5: return null;
    case 6: return { channelId: randomChannelId(), chunk: randomChunk() }; // missing token entirely
  }
}

const EVENTS = ["create-channel", "start-transmission", "stop-transmission", "join-channel", "audio-chunk"];

// ---- Server lifecycle -------------------------------------------------------

function startServer() {
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    // Strip API keys so no real billable calls are ever made during fuzzing.
    delete env.GEMINI_API_KEY;
    delete env.OPENAI_API_KEY;

    // Spawn tsx directly (not via npx) so SIGKILL reliably reaches the
    // actual server process instead of leaving an orphaned child behind.
    const proc = spawn("node_modules/.bin/tsx", ["server.ts"], {
      cwd: ROOT,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let ready = false;
    const onData = (buf) => {
      const s = buf.toString();
      if (!ready && s.includes("LiveWord Server initialized")) {
        ready = true;
        resolve(proc);
      }
    };
    proc.stdout.on("data", onData);
    proc.stderr.on("data", (b) => {
      const s = b.toString();
      // Surface real crashes (unhandled errors) loudly
      if (/UnhandledPromiseRejection|uncaughtException|Error:/.test(s)) {
        process.stderr.write(`[server-stderr] ${s}`);
      }
    });
    proc.on("exit", (code) => {
      if (!ready) reject(new Error(`Server exited before ready (code ${code})`));
    });
    setTimeout(() => { if (!ready) reject(new Error("Server start timeout")); }, 20000);
  });
}

function waitConnect(socket) {
  return new Promise((resolve, reject) => {
    socket.on("connect", resolve);
    socket.on("connect_error", reject);
    setTimeout(() => reject(new Error("connect timeout")), 8000);
  });
}

// The fuzz barrage below deliberately sends token-less/malformed events —
// after the auth hardening, the server must silently drop those rather than
// crash. This checks the OTHER half: that a legitimate, correctly-token'd
// broadcaster flow still actually works.
async function testLegitimateFlow(url) {
  const channelId = "LEGIT" + Math.floor(Math.random() * 1e6);
  const socket = io(url, { transports: ["websocket"], reconnection: false });
  await waitConnect(socket);

  const token = await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("channel-created timeout")), 5000);
    socket.on("channel-created", (data) => { clearTimeout(t); resolve(data.token); });
    socket.emit("create-channel", { channelId, token: null });
  });
  if (!token || typeof token !== "string") throw new Error("no token issued");

  const isLive = await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("broadcast-live-status timeout")), 5000);
    socket.on("broadcast-live-status", (status) => { clearTimeout(t); resolve(status.isLive); });
    socket.emit("start-transmission", { channelId, token });
  });
  if (!isLive) throw new Error("start-transmission did not report live");

  socket.emit("stop-transmission", { channelId, token });
  await new Promise((r) => setTimeout(r, 300));
  socket.close();
}

// ---- Main fuzz loop ---------------------------------------------------------

async function main() {
  console.log(`🐒 Monkey fuzz starting — ${ITERATIONS} iterations, no API keys (zero credit burn)`);
  const server = await startServer();
  console.log("✅ Server is up. Beginning fuzz barrage...");

  const url = `http://localhost:${PORT}`;

  try {
    await testLegitimateFlow(url);
    console.log("✅ Legitimate token flow works (create-channel → start-transmission → stop-transmission).");
  } catch (err) {
    console.error("❌ FAIL — legitimate broadcaster flow broke:", err.message);
    server.kill("SIGKILL");
    process.exit(1);
  }

  const fuzzer = io(url, { transports: ["websocket"], reconnection: true });
  await waitConnect(fuzzer);

  let sent = 0;
  for (let i = 0; i < ITERATIONS; i++) {
    const event = EVENTS[randInt(EVENTS.length)];
    let payload;
    if (event === "audio-chunk") {
      payload = randomAudioPayload();
    } else if (event === "join-channel") {
      payload = randomChannelId(); // join-channel takes a bare channelId, no token
    } else {
      // create-channel/start-transmission/stop-transmission: mix bare
      // channelId strings with { channelId, token } shapes carrying garbage
      // tokens, to exercise both parseChannelArg branches.
      payload = randInt(2) === 0
        ? randomChannelId()
        : { channelId: randomChannelId(), token: randomToken() };
    }
    try {
      fuzzer.emit(event, payload);
      sent++;
    } catch (e) {
      console.error(`Client-side emit threw on ${event}:`, e.message);
    }
    // Occasionally yield so the server can process the backlog
    if (i % 200 === 0) await new Promise((r) => setTimeout(r, 20));
  }

  // Give the server a moment to drain the queue
  await new Promise((r) => setTimeout(r, 1500));
  console.log(`📨 Sent ${sent} fuzz events.`);

  // ---- Liveness check: a fresh client must still connect & get a response ----
  const probe = io(url, { transports: ["websocket"], reconnection: false });
  let alive = false;
  try {
    await waitConnect(probe);
    alive = await new Promise((resolve) => {
      const t = setTimeout(() => resolve(false), 5000);
      probe.on("broadcast-live-status", () => { clearTimeout(t); resolve(true); });
      probe.emit("join-channel", "LIVENESS_PROBE");
    });
  } catch {
    alive = false;
  }

  fuzzer.close();
  probe.close();
  const serverAlive = server.exitCode === null && !server.killed;
  server.kill("SIGKILL");

  if (alive && serverAlive) {
    console.log("🎉 PASS — server survived the fuzz barrage and stayed responsive.");
    process.exit(0);
  } else {
    console.error(`❌ FAIL — liveness probe responded: ${alive}, server process alive: ${serverAlive}`);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error("Fuzz harness error:", err);
  process.exit(1);
});
