import React, { useEffect, useRef, useState } from "react";
import { io, Socket } from "socket.io-client";
import QRCode from "qrcode";
import { motion, AnimatePresence } from "motion/react";
import {
  Radio,
  Mic,
  MicOff,
  Share2,
  Copy,
  Check,
  Activity,
  Clock,
  ArrowLeft,
  Info
} from "lucide-react";
import { TranslationPayload } from "../types";

interface BroadcasterViewProps {
  onBack: () => void;
}

interface TranscriptLine {
  text: string;
  ts: number;
}

export default function BroadcasterView({ onBack }: BroadcasterViewProps) {
  const [channelId] = useState(() =>
    Math.random().toString(36).substring(2, 7).toUpperCase()
  );
  const [socketConnected, setSocketConnected] = useState(false);
  const [isBroadcasting, setIsBroadcasting] = useState(false);
  const [isProcessing, setIsProcessing] = useState(false);
  const [qrCodeUrl, setQrCodeUrl] = useState<string>("");
  const [copied, setCopied] = useState(false);
  const [transcript, setTranscript] = useState<TranscriptLine[]>([]);

  const socketRef = useRef<Socket | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const animationFrameRef = useRef<number | null>(null);
  const audioContextRef = useRef<AudioContext | null>(null);
  const transcriptEndRef = useRef<HTMLDivElement | null>(null);
  // Mirrors isBroadcasting for use inside closures (draw loop, socket handlers)
  // that must read the live value instead of the value captured at creation time.
  const isBroadcastingRef = useRef(false);
  // Cycles the MediaRecorder every ~3s so each emitted blob is a complete,
  // self-contained file (no server-side header-prepend needed).
  const cycleIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  // Samples the analyser every ~150ms and tracks the rolling peak level
  // across the current recording window, for the silence gate.
  const meterIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const peakLevelRef = useRef(0);
  // Secret proving ownership of this channel, issued by the server on
  // create-channel and required on start/stop/audio-chunk — without this,
  // anyone who guessed or scanned the channelId could inject audio (driving
  // up the API bill) or hijack the session. Persisted to sessionStorage so a
  // socket.io reconnect (network blip) can reclaim the same session.
  const broadcasterTokenRef = useRef<string | null>(
    (() => {
      try {
        return sessionStorage.getItem(`lw-token-${channelId}`);
      } catch {
        return null;
      }
    })()
  );

  // Computed Listener URL
  const listenerUrl = `${window.location.origin}?channel=${channelId}`;

  // Waits briefly for the server's channel-created handshake to complete
  // before letting a broadcast start, in case the user clicks Start faster
  // than the round trip (rare, but start-transmission is rejected without a
  // valid token).
  const waitForBroadcasterToken = async (timeoutMs = 3000): Promise<string | null> => {
    if (broadcasterTokenRef.current) return broadcasterTokenRef.current;
    const deadline = Date.now() + timeoutMs;
    while (!broadcasterTokenRef.current && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return broadcasterTokenRef.current;
  };

  // Turn on Mic and visualizer
  const startMicrophone = async () => {
    const token = await waitForBroadcasterToken();
    if (!token) {
      alert("Still connecting to the server — please try again in a moment.");
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;

      // 1. Setup Audio Visualizer (Web Audio API)
      const audioCtx = new (window.AudioContext || (window as any).webkitAudioContext)();
      // Resume AudioContext — required on iOS where it starts suspended until user gesture
      if (audioCtx.state === "suspended") {
        await audioCtx.resume();
      }
      audioContextRef.current = audioCtx;
      const source = audioCtx.createMediaStreamSource(stream);
      const analyser = audioCtx.createAnalyser();
      analyser.fftSize = 64;
      source.connect(analyser);

      const bufferLength = analyser.frequencyBinCount;
      const dataArray = new Uint8Array(bufferLength);

      // Rolling peak silence gate: sample the raw time-domain signal every
      // ~150ms and track the loudest deviation seen since the last chunk was
      // emitted. A single instant sampled once per 3s chunk boundary would
      // drop chunks that had speech at any other moment in the window (or
      // pass a silent chunk that happened to have a noise spike right at the
      // boundary) — sampling repeatedly across the whole window fixes that.
      const timeDomainData = new Uint8Array(analyser.fftSize);
      meterIntervalRef.current = setInterval(() => {
        analyser.getByteTimeDomainData(timeDomainData);
        let peak = 0;
        for (let i = 0; i < timeDomainData.length; i++) {
          const deviation = Math.abs(timeDomainData[i] - 128);
          if (deviation > peak) peak = deviation;
        }
        if (peak > peakLevelRef.current) peakLevelRef.current = peak;
      }, 150);

      const draw = () => {
        if (!canvasRef.current || !isBroadcastingRef.current) return;
        const canvas = canvasRef.current;
        const ctx = canvas.getContext("2d");
        if (!ctx) return;

        const width = canvas.width;
        const height = canvas.height;

        analyser.getByteFrequencyData(dataArray);
        ctx.clearRect(0, 0, width, height);

        // Draw minimalist wave pulse bars
        const barWidth = (width / bufferLength) * 1.5;
        let barHeight;
        let x = 0;

        for (let i = 0; i < bufferLength; i++) {
          barHeight = dataArray[i] / 2;

          // Gradient styling matching our futuristic cyan/primary aesthetic
          const gradient = ctx.createLinearGradient(0, height, 0, height - barHeight);
          gradient.addColorStop(0, "#007aff");
          gradient.addColorStop(1, "#32d74b");

          ctx.fillStyle = gradient;
          ctx.beginPath();
          if (ctx.roundRect) {
            ctx.roundRect(x, height - barHeight, barWidth - 2, barHeight, 4);
          } else {
            ctx.rect(x, height - barHeight, barWidth - 2, barHeight);
          }
          ctx.fill();

          x += barWidth;
        }

        animationFrameRef.current = requestAnimationFrame(draw);
      };

      // 2. Setup MediaRecorder for timesliced audio chunks with browser fallback support
      // iOS Safari only supports mp4/aac — check those early on Apple devices
      let recorderOptions: { mimeType?: string } = {};
      if (typeof MediaRecorder !== "undefined") {
        const isApple = /iPad|iPhone|iPod|Macintosh/.test(navigator.userAgent) && 'ontouchend' in document;
        if (isApple) {
          if (MediaRecorder.isTypeSupported("audio/mp4")) {
            recorderOptions = { mimeType: "audio/mp4" };
          } else if (MediaRecorder.isTypeSupported("audio/mp4;codecs=aac")) {
            recorderOptions = { mimeType: "audio/mp4;codecs=aac" };
          } else if (MediaRecorder.isTypeSupported("audio/webm;codecs=opus")) {
            recorderOptions = { mimeType: "audio/webm;codecs=opus" };
          }
        } else {
          if (MediaRecorder.isTypeSupported("audio/webm;codecs=opus")) {
            recorderOptions = { mimeType: "audio/webm;codecs=opus" };
          } else if (MediaRecorder.isTypeSupported("audio/webm")) {
            recorderOptions = { mimeType: "audio/webm" };
          } else if (MediaRecorder.isTypeSupported("audio/mp4;codecs=opus")) {
            recorderOptions = { mimeType: "audio/mp4;codecs=opus" };
          } else if (MediaRecorder.isTypeSupported("audio/mp4")) {
            recorderOptions = { mimeType: "audio/mp4" };
          } else if (MediaRecorder.isTypeSupported("audio/ogg;codecs=opus")) {
            recorderOptions = { mimeType: "audio/ogg;codecs=opus" };
          }
        }
      }

      const recorder = new MediaRecorder(stream, recorderOptions);
      mediaRecorderRef.current = recorder;

      recorder.ondataavailable = (e) => {
        if (e.data && e.data.size > 0 && socketRef.current) {
          // Client-side silence gate: skip the chunk unless the rolling peak
          // level tracked across this recording window crossed the threshold.
          // This prevents burning API credits on silent/ambient audio.
          const peak = peakLevelRef.current;
          peakLevelRef.current = 0; // reset the accumulator for the next window
          if (peak < 6) {
            return;
          }

          socketRef.current.emit("audio-chunk", {
            channelId,
            chunk: e.data,
            mimeType: recorder.mimeType,
            token: broadcasterTokenRef.current
          });

          // Visual spark for processing state
          setIsProcessing(true);
          setTimeout(() => setIsProcessing(false), 400);
        }
      };

      // Restart the recorder after each stop so every emitted blob is a
      // complete, self-contained file — cycling replaces the old approach of
      // one long timesliced recording, which required prepending the first
      // chunk's container header onto every later chunk server-side.
      recorder.onstop = () => {
        if (isBroadcastingRef.current && mediaRecorderRef.current === recorder) {
          recorder.start();
        }
      };

      recorder.start(); // no timeslice — dataavailable fires only on stop()

      // Update states
      isBroadcastingRef.current = true;
      setIsBroadcasting(true);

      // Cycle the recorder every 3s: stop() triggers ondataavailable with the
      // completed window, then onstop immediately restarts it.
      cycleIntervalRef.current = setInterval(() => {
        if (mediaRecorderRef.current?.state === "recording") {
          mediaRecorderRef.current.stop();
        }
      }, 3000);

      // Notify server we started transmission
      socketRef.current?.emit("start-transmission", { channelId, token });

      // Start visualization loop
      setTimeout(() => {
        draw();
      }, 100);

    } catch (err) {
      console.error("Microphone capture failed:", err);
      alert("Microphone permission was denied or is unavailable. Please grant access in your settings.");
    }
  };

  const stopMicrophone = () => {
    // Idempotent: if we're not actually broadcasting, do nothing. Without this
    // guard, a server-initiated stop (max-duration, idle, disconnect) and a
    // user-initiated stop can each re-trigger the other via the
    // broadcast-live-status round trip.
    if (!isBroadcastingRef.current) return;
    isBroadcastingRef.current = false;

    // Notify server we're pausing transmission
    socketRef.current?.emit("stop-transmission", { channelId, token: broadcasterTokenRef.current });

    if (cycleIntervalRef.current) {
      clearInterval(cycleIntervalRef.current);
      cycleIntervalRef.current = null;
    }
    if (meterIntervalRef.current) {
      clearInterval(meterIntervalRef.current);
      meterIntervalRef.current = null;
    }
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== "inactive") {
      mediaRecorderRef.current.stop();
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => track.stop());
    }
    if (animationFrameRef.current) {
      cancelAnimationFrame(animationFrameRef.current);
      animationFrameRef.current = null;
    }
    if (audioContextRef.current) {
      audioContextRef.current.close().catch(() => {});
      audioContextRef.current = null;
    }

    setIsBroadcasting(false);
    setIsProcessing(false);
  };

  // Join Socket.io room and build QR Code
  useEffect(() => {
    // Generate QR code asynchronously
    QRCode.toDataURL(
      listenerUrl,
      {
        width: 180,
        margin: 1,
        color: {
          dark: "#121214",
          light: "#ffffff",
        },
      },
      (err, url) => {
        if (!err) setQrCodeUrl(url);
      }
    );

    // Initialize Socket Connection
    const socket = io();
    socketRef.current = socket;

    socket.on("connect", () => {
      setSocketConnected(true);
      // Let the socket join this room authoritative state. Resending the
      // stored token (if any) lets a reconnect reclaim the same session
      // instead of the server treating this as an unrelated observer.
      socket.emit("create-channel", { channelId, token: broadcasterTokenRef.current });
    });

    socket.on("disconnect", () => {
      setSocketConnected(false);
    });

    // Server issues an ownership token the first time this channel is
    // created; store it so start/stop/audio-chunk requests are accepted.
    socket.on("channel-created", (data: { channelId: string; token: string }) => {
      broadcasterTokenRef.current = data.token;
      try {
        sessionStorage.setItem(`lw-token-${channelId}`, data.token);
      } catch {
        // sessionStorage unavailable (private browsing, etc.) — token still
        // works for this page session via the ref, just won't survive reload.
      }
    });

    // Listen to real-time translations received
    socket.on("translation-received", (data: TranslationPayload) => {
      setTranscript((prev) => {
        const next = [...prev, { text: data.original, ts: Date.now() }];
        return next.slice(-15); // keep last 15 lines structure
      });
    });

    // Server can end a session on its own (max duration reached, sustained
    // silence, or this socket disconnecting elsewhere) — mirror that locally
    // so the mic/recorder actually stop instead of continuing to run.
    socket.on("broadcast-live-status", (status: { isLive: boolean }) => {
      if (!status.isLive) stopMicrophone();
    });

    return () => {
      // Stop the mic/recorder BEFORE disconnecting the socket so the
      // stop-transmission emit actually reaches the server; previously the
      // socket disconnected first and the emit was lost, leaking the session.
      stopMicrophone();
      socket.disconnect();
    };
  }, [channelId]);

  // Keep transcript scrolled to bottom
  useEffect(() => {
    transcriptEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [transcript]);

  // Handle Copy share link
  const handleCopyLink = () => {
    navigator.clipboard.writeText(listenerUrl);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const toggleBroadcasting = () => {
    if (isBroadcasting) {
      stopMicrophone();
    } else {
      startMicrophone();
    }
  };

  return (
    <motion.div
      initial={{ opacity: 0, y: 15 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, y: -15 }}
      className="container flex flex-col min-h-screen max-w-xl mx-auto px-4 py-6"
    >
      {/* Header */}
      <header className="flex items-center justify-between pb-4 mb-6 border-b border-white/10">
        <button
          onClick={onBack}
          className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-slate-400 hover:text-white transition cursor-pointer bg-white/5 border border-white/10 rounded-full px-4 py-2"
        >
          <ArrowLeft size={13} />
          Back
        </button>
        <div className="flex items-center gap-2 px-3 py-1 bg-emerald-500/10 border border-emerald-500/30 rounded-full">
          <div className={`w-2 h-2 rounded-full ${socketConnected ? "bg-emerald-500 animate-pulse" : "bg-red-500"}`}></div>
          <span className="text-xs font-bold text-emerald-400 uppercase tracking-tighter">
            {socketConnected ? "Live Connection" : "Disconnected"}
          </span>
        </div>
      </header>

      {/* Main Broadcast Header Branding */}
      <div className="flex items-center gap-3 mb-6">
        <div className="w-10 h-10 bg-indigo-500 rounded-xl flex items-center justify-center shadow-lg shadow-indigo-500/20 text-white font-bold shrink-0">
          🎙️
        </div>
        <h1 className="text-2xl font-bold tracking-tight text-white flex items-center gap-2">
          LiveWord
          <span className="text-indigo-400 text-xs font-semibold uppercase tracking-widest px-2.5 py-0.5 border border-indigo-400/30 bg-indigo-500/10 rounded-full">
            Host
          </span>
        </h1>
      </div>

      {/* Recording/logging disclosure — shown before broadcasting starts */}
      <div className="flex items-start gap-2 mb-5 px-4 py-3 rounded-2xl bg-amber-500/10 border border-amber-500/20 text-amber-200/90 text-xs leading-relaxed">
        <Info size={14} className="shrink-0 mt-0.5 text-amber-400" />
        <span>
          This broadcast is transcribed, translated, and logged (including the spoken transcript) to operate and improve the service. Please inform your listeners before sharing this channel.
        </span>
      </div>

      {/* Main Broadcast Dashboard Grid */}
      <div className="flex flex-col gap-5">

        {/* QR Code & Share Card (Frosted Glass Card) */}
        <div className="glass-panel rounded-3xl p-6 sm:p-8 flex flex-col sm:flex-row gap-6 sm:gap-8 items-center shadow-2xl relative overflow-hidden">
          <div className="absolute top-0 right-0 p-4">
            <div className={`p-1.5 rounded-full ${isBroadcasting ? "bg-emerald-500/10 text-emerald-500" : "bg-white/5 text-zinc-500"}`}>
              <Radio size={16} className={isBroadcasting ? "animate-pulse" : ""} />
            </div>
          </div>

          <div className="bg-white p-3.5 rounded-2xl shadow-2xl hover:scale-105 transition-transform duration-300 flex-shrink-0">
            {qrCodeUrl ? (
              <img src={qrCodeUrl} alt="Channel QR Code" className="w-[120px] h-[120px]" referrerPolicy="no-referrer" />
            ) : (
              <div className="w-[120px] h-[120px] bg-zinc-200 animate-pulse rounded-lg" />
            )}
          </div>

          <div className="flex flex-col gap-1.5 text-center sm:text-left flex-1">
            <span className="text-indigo-300/60 uppercase text-xs font-bold tracking-widest">Active Room Code</span>
            <div className="text-4xl sm:text-5xl font-black tracking-tighter text-white font-sans uppercase">
              LW-{channelId}
            </div>
            <p className="text-slate-400 text-xs sm:text-sm mt-1 leading-normal">
              Scan the QR code or copy the share link below to register listeners to your channel instantly.
            </p>
          </div>
        </div>

        {/* Share Link Row (Frosted Glass Link bar) */}
        <div className="glass-panel rounded-2xl p-3 flex items-center justify-between gap-3 text-xs">
          <span className="text-zinc-400 select-all overflow-hidden text-ellipsis whitespace-nowrap px-2 font-mono">
            {listenerUrl}
          </span>
          <button
            onClick={handleCopyLink}
            className="px-4 py-2 rounded-xl bg-white/10 hover:bg-white/20 border border-white/10 transition flex items-center gap-1.5 text-xs font-bold text-white cursor-pointer shrink-0"
          >
            {copied ? (
              <>
                <Check size={13} className="text-emerald-400" />
                Copied
              </>
            ) : (
              <>
                <Copy size={13} />
                Copy Link
              </>
            )}
          </button>
        </div>

        {/* Mic Visualizer Screen (Only shown when broadcasting) */}
        {isBroadcasting && (
          <div className="glass-panel rounded-2xl p-4 flex flex-col items-center gap-2">
            <span className="text-xs text-indigo-300 font-mono tracking-wide flex items-center gap-1.5 font-bold">
              <Activity size={12} className="animate-pulse text-emerald-400" />
              MICROPHONE STREAM ACTIVE - DIGITAL LEVEL WAVE
            </span>
            <canvas
              ref={canvasRef}
              width={340}
              height={50}
              className="w-full bg-black/10 rounded-xl"
            />
          </div>
        )}

        {/* Core Broadcast CTA Toggle Button */}
        <div>
          <button
            onClick={toggleBroadcasting}
            className={`w-full py-4 rounded-2xl font-bold text-base cursor-pointer tracking-wider transition-all duration-300 flex items-center justify-center gap-2.5 shadow-xl ${
              isBroadcasting
                ? "bg-red-500 hover:bg-red-600 text-white"
                : "bg-emerald-500 hover:opacity-90 active:scale-95 text-black"
            }`}
          >
            {isBroadcasting ? (
              <>
                <MicOff size={18} />
                STOP BROADCASTING
              </>
            ) : (
              <>
                <Mic size={18} />
                START BROADCASTING
              </>
            )}
          </button>

          {/* State Indicators */}
          <div className="text-center mt-3 text-xs font-mono tracking-wider text-slate-400">
            {isProcessing ? (
              <span className="text-indigo-400 animate-pulse font-semibold">
                ● Translating input wave chunk...
              </span>
            ) : isBroadcasting ? (
              <span className="text-emerald-400 font-semibold flex items-center justify-center gap-1.5">
                <span className="w-2 h-2 rounded-full bg-emerald-500 animate-ping" />
                ● Live Stream Running
              </span>
            ) : (
              <span className="text-zinc-500">
                ● System standby • Channel created
              </span>
            )}
          </div>
        </div>

        {/* Live Translation Feed */}
        <div className="glass-panel rounded-3xl p-6 flex flex-col flex-1 gap-4 min-h-[300px]">
          <div className="flex items-center justify-between pb-2 border-b border-white/5">
            <h3 className="text-sm font-semibold text-slate-300 flex items-center gap-2">
              <Clock size={14} className="text-indigo-400" />
              Broadcast Feed
            </h3>
            <span className="text-xs text-slate-500 font-mono">
              Demo stream pulse: 4.5s
            </span>
          </div>

          <div className="h-[220px] overflow-y-auto pr-1 flex flex-col gap-3 font-mono text-xs sm:text-sm text-indigo-200/85 scrollbar-thin">
            {transcript.length === 0 ? (
              <div className="flex flex-col items-center justify-center h-full text-zinc-500 italic text-center p-4">
                <p>Waiting for audio signal...</p>
                <p className="mt-1.5 text-[11px] text-zinc-600 font-mono">
                  Press START BROADCASTING to kick off. The server will automatically dispatch insightful translations every 4.5 seconds to any joined listeners!
                </p>
              </div>
            ) : (
              transcript.map((line, idx) => {
                const isLast = idx === transcript.length - 1;
                return (
                  <motion.div
                    key={idx}
                    initial={{ opacity: 0, scale: 0.98 }}
                    animate={{ opacity: 1, scale: 1 }}
                    className={`p-3 rounded-xl border border-white/10 ${
                      isLast
                        ? "bg-indigo-500/20 border-indigo-500/30 text-white font-medium"
                        : "bg-black/20 text-indigo-300/85"
                    }`}
                  >
                    <span className="text-indigo-400 mr-2">[{new Date(line.ts).toLocaleTimeString([], {hour: '2-digit', minute:'2-digit', second:'2-digit'})}]</span>
                    {line.text}
                  </motion.div>
                );
              })
            )}
            <div ref={transcriptEndRef} />
          </div>
        </div>

      </div>
    </motion.div>
  );
}
