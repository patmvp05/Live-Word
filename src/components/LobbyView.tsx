import React, { useState } from "react";
import { motion } from "motion/react";
import { Radio, Scan, Keyboard, Play, MessageSquareQuote, Headphones, Globe } from "lucide-react";

interface LobbyViewProps {
  onStartBroadcaster: () => void;
  onJoinListener: (channelCode: string) => void;
}

export default function LobbyView({ onStartBroadcaster, onJoinListener }: LobbyViewProps) {
  const [inputCode, setInputCode] = useState("");

  const handleJoin = (e: React.FormEvent) => {
    e.preventDefault();
    const formatted = inputCode.trim().toUpperCase();
    if (formatted.length > 0) {
      onJoinListener(formatted);
    } else {
      alert("Please enter a valid 5-character Room Channel code.");
    }
  };

  return (
    <motion.div
      initial={{ opacity: 0, y: 10 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, y: -10 }}
      className="container flex flex-col justify-center min-h-screen max-w-md mx-auto px-4 py-8"
    >
      {/* App Branding Title */}
      <div className="text-center mb-8 space-y-2">
        <div className="inline-flex p-4 bg-indigo-500/10 border border-indigo-500/20 text-indigo-400 rounded-2xl mb-2 items-center justify-center">
          <Globe size={40} className="animate-spin-slow duration-1000" />
        </div>
        <h1 className="text-4xl font-extrabold tracking-tight text-white font-sans">LiveWord</h1>
        <p className="text-slate-400 text-sm max-w-xs mx-auto leading-relaxed">
          Real-time spoken translations dynamically visual and synthesized in your native language.
        </p>
      </div>

      {/* Main Action Deck cards split */}
      <div className="flex flex-col gap-6">

        {/* 1. Host sessions card */}
        <div className="glass-panel glass-panel-hover rounded-3xl p-6 shadow-2xl relative overflow-hidden group">
          <div className="absolute top-0 right-0 p-4 opacity-[0.03] text-white">
            <Radio size={72} />
          </div>

          <div className="flex items-center gap-3 mb-3">
            <div className="p-2.5 bg-emerald-500/15 text-emerald-400 rounded-2xl border border-emerald-500/20">
              <Radio size={20} className="animate-pulse" />
            </div>
            <h3 className="font-extrabold text-lg text-white font-sans">Broadcast Host</h3>
          </div>

          <p className="text-xs text-slate-400 leading-relaxed mb-5">
            Create a translation workspace, generate a dynamic QR code for listeners, and deliver instant transcription as you speak.
          </p>

          <button
            onClick={onStartBroadcaster}
            className="w-full py-4.5 bg-emerald-500 hover:opacity-90 active:scale-95 text-black font-extrabold text-sm tracking-widest rounded-2xl cursor-pointer transition flex items-center justify-center gap-2 duration-300"
          >
            <Play size={15} fill="currentColor" />
            CREATE CHANNEL & HOST
          </button>
        </div>

        {/* 2. Join Listener forms code */}
        <div className="glass-panel glass-panel-hover rounded-3xl p-6 shadow-2xl relative">
          <div className="flex items-center gap-3 mb-3">
            <div className="p-2.5 bg-indigo-500/15 text-indigo-400 rounded-2xl border border-indigo-500/20">
              <Headphones size={20} />
            </div>
            <h3 className="font-extrabold text-lg text-white font-sans">Tune-In Listener</h3>
          </div>

          <p className="text-xs text-slate-400 leading-relaxed mb-5">
            Join a channel using a room code. Watch live text streams in your custom language and listen seamlessly via voice synthesis.
          </p>

          <form onSubmit={handleJoin} className="space-y-3">
            <div className="flex flex-col gap-1.5">
              <label className="text-[10px] text-indigo-300 font-mono tracking-widest uppercase font-bold">
                Enter Channel Room Code
              </label>
              <div className="flex gap-2">
                <div className="relative flex-1">
                  <span className="absolute inset-y-0 left-0 pl-3.5 flex items-center text-slate-400 font-mono text-sm font-bold">
                    #
                  </span>
                  <input
                    type="text"
                    maxLength={10}
                    placeholder="DEMO"
                    value={inputCode}
                    onChange={(e) => setInputCode(e.target.value.toUpperCase())}
                    className="w-full bg-white/5 border border-white/10 focus:border-indigo-500 hover:bg-white/10 px-3 pl-8 py-3.5 rounded-2xl font-mono text-center font-bold tracking-widest text-[#ffffff] uppercase focus:outline-none transition text-base"
                  />
                </div>
                <button
                  type="submit"
                  className="px-6 py-3.5 bg-indigo-600 hover:bg-indigo-500 text-white font-bold text-sm tracking-wide rounded-2xl cursor-pointer transition flex items-center gap-1 shrink-0"
                >
                  JOIN
                </button>
              </div>
            </div>
          </form>

          {/* Quick Scanner Tip */}
          <div className="mt-4 flex items-center justify-center gap-1.5 text-[10px] font-mono text-slate-500">
            <Scan size={12} className="text-slate-600" />
            <span>Tip: Scan a host's QR code to connect instantly!</span>
          </div>
        </div>

      </div>

      {/* Feature Bullet Points footer */}
      <div className="mt-10 border-t border-white/10 pb-2 pt-5 grid grid-cols-2 gap-4 text-center">
        <div className="flex flex-col items-center gap-1">
          <div className="p-2 bg-white/5 border border-white/5 rounded-xl text-slate-300">
            <MessageSquareQuote size={16} />
          </div>
          <span className="text-xs font-semibold text-white">Live Captions</span>
          <span className="text-[9.5px] text-slate-500 font-mono">Instant text translates</span>
        </div>
        <div className="flex flex-col items-center gap-1">
          <div className="p-2 bg-white/5 border border-white/5 rounded-xl text-slate-300">
            <Headphones size={16} />
          </div>
          <span className="text-xs font-semibold text-white">Speech Audio</span>
          <span className="text-[9.5px] text-slate-500 font-mono">Synthesized native voices</span>
        </div>
      </div>
    </motion.div>
  );
}
