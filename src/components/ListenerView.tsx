import React, { useEffect, useRef, useState } from "react";
import { io, Socket } from "socket.io-client";
import { motion, AnimatePresence } from "motion/react";
import {
  Volume2,
  VolumeX,
  Eye,
  EyeOff,
  ArrowLeft,
  Tv,
  User,
  Settings,
  CaseSensitive,
  HelpCircle,
  Info
} from "lucide-react";
import { TranslationPayload, SUPPORTED_LANGUAGES, LanguageOption } from "../types";

interface ListenerViewProps {
  channelId: string | null;
  onBack: () => void;
}

export default function ListenerView({ channelId, onBack }: ListenerViewProps) {
  const code = channelId || "DEMO";
  
  // States
  const [joined, setJoined] = useState(false);
  const [socketConnected, setSocketConnected] = useState(false);
  const [isBroadcasterLive, setIsBroadcasterLive] = useState(false);
  const [selectedLang, setSelectedLang] = useState<LanguageOption>(SUPPORTED_LANGUAGES[0]);
  const [audioEnabled, setAudioEnabled] = useState(false);
  const [showOriginal, setShowOriginal] = useState(true);
  const [fontSize, setFontSize] = useState<"sm" | "md" | "lg" | "xl">("md");
  const [messages, setMessages] = useState<TranslationPayload[]>([]);
  const [isSpeechSpeaking, setIsSpeechSpeaking] = useState(false);
  const [availableVoices, setAvailableVoices] = useState<SpeechSynthesisVoice[]>([]);
  const [selectedVoice, setSelectedVoice] = useState<SpeechSynthesisVoice | null>(null);

  const socketRef = useRef<Socket | null>(null);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  // Tracks utterances queued/speaking so speakOutput can cap the backlog
  // instead of cancelling on every call (which cut sentences off mid-word).
  const pendingUtterancesRef = useRef(0);

  // Sync state with refs to prevent socket room reconnection on user selections
  const selectedLangRef = useRef(selectedLang);
  const audioEnabledRef = useRef(audioEnabled);
  const selectedVoiceRef = useRef(selectedVoice);

  useEffect(() => {
    selectedLangRef.current = selectedLang;
  }, [selectedLang]);

  useEffect(() => {
    audioEnabledRef.current = audioEnabled;
  }, [audioEnabled]);

  useEffect(() => {
    selectedVoiceRef.current = selectedVoice;
  }, [selectedVoice]);

  // Load browser Speech Synthesis voices dynamically
  useEffect(() => {
    if (typeof window === "undefined" || !window.speechSynthesis) return;

    const loadVoices = () => {
      const voices = window.speechSynthesis.getVoices();
      if (voices.length > 0) {
        setAvailableVoices(voices);
      }
    };

    loadVoices();
    if (window.speechSynthesis.onvoiceschanged !== undefined) {
      window.speechSynthesis.onvoiceschanged = loadVoices;
    }
    // iOS sometimes delays voice loading — retry a few times
    const retryTimer = setTimeout(loadVoices, 500);
    const retryTimer2 = setTimeout(loadVoices, 1500);
    return () => {
      clearTimeout(retryTimer);
      clearTimeout(retryTimer2);
    };
  }, []);

  // Compute matched voices for selected language accents
  const filteredVoices = React.useMemo(() => {
    const targetLangToken = selectedLang.code.split("-")[0].toLowerCase();
    
    // First, find exact matches (e.g. "en-US" matches "en-US")
    let matches = availableVoices.filter(
      (v) => v.lang.toLowerCase().replace("_", "-") === selectedLang.code.toLowerCase()
    );
    
    // If no exact match, grab any voice starting with prefix "en", "es", "vi", "ko", "zh"
    if (matches.length === 0) {
      matches = availableVoices.filter((v) => {
        const normalizedVoiceLang = v.lang.toLowerCase().replace("_", "-");
        return (
          normalizedVoiceLang.startsWith(targetLangToken) ||
          targetLangToken.startsWith(normalizedVoiceLang)
        );
      });
    }
    
    return matches;
  }, [selectedLang.code, availableVoices]);

  // Handle voice auto-management whenever active selections or voice load changes
  useEffect(() => {
    if (filteredVoices.length > 0) {
      const preferred = filteredVoices.find(
        (v) => v.lang.toLowerCase().replace("_", "-") === selectedLang.code.toLowerCase()
      ) || filteredVoices.find((v) => v.default) || filteredVoices[0];
      
      setSelectedVoice(preferred);
    } else {
      setSelectedVoice(null);
    }
  }, [filteredVoices, selectedLang.code]);

  // iOS speech synthesis keepalive — prevents the gesture unlock from expiring
  useEffect(() => {
    if (!joined || !audioEnabled) return;
    const keepalive = setInterval(() => {
      if (!window.speechSynthesis.speaking) {
        const ping = new SpeechSynthesisUtterance("");
        ping.volume = 0;
        window.speechSynthesis.speak(ping);
      }
    }, 10000);
    return () => clearInterval(keepalive);
  }, [joined, audioEnabled]);

  // Initialize socket room connection
  useEffect(() => {
    if (!joined) return;

    const socket = io();
    socketRef.current = socket;

    socket.on("connect", () => {
      setSocketConnected(true);
      // Join the channel room, reporting our selected language so the
      // server only pays to translate into languages listeners actually want
      socket.emit("join-channel", { channelId: code, lang: selectedLangRef.current.code });
    });

    socket.on("disconnect", () => {
      setSocketConnected(false);
    });

    // Check broadcast status
    socket.on("broadcast-live-status", (status: { isLive: boolean }) => {
      setIsBroadcasterLive(status.isLive);
    });

    // Handle translation updates
    socket.on("translation-received", (data: TranslationPayload) => {
      setMessages((prev) => {
        const next = [...prev, data];
        return next.slice(-8);
      });

      // Play audio speaking natively using precise state Ref states
      const currentLang = selectedLangRef.current;
      const currentAudioEnabled = audioEnabledRef.current;
      const currentVoice = selectedVoiceRef.current;

      const translation = data.translations[currentLang.code];
      if (translation && currentAudioEnabled) {
        speakOutput(translation, currentLang.code, currentVoice);
      }
    });

    return () => {
      socket.disconnect();
      window.speechSynthesis.cancel();
    };
  }, [joined, code]);

  // Keep messages scrolled to bottom
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, joined]);

  // Switching language mid-session tells the server so it can move
  // translation demand off the old language and onto the new one, instead
  // of continuing to pay for every language ever selected in the session.
  const handleSelectLanguage = (lang: LanguageOption) => {
    setSelectedLang(lang);
    socketRef.current?.emit("set-language", { channelId: code, lang: lang.code });
  };

  const handleJoin = () => {
    // Warm up speech synthesis on mobile/safari browsers to bypass gesture locks.
    // Must happen synchronously within the click handler for iOS to unlock audio.
    try {
      window.speechSynthesis.cancel();
      const utterance = new SpeechSynthesisUtterance(" ");
      utterance.volume = 0;
      utterance.rate = 2;
      window.speechSynthesis.speak(utterance);
    } catch (e) {
      console.warn("Speech Synthesis warm up error skipped:", e);
    }

    // Also create and resume an AudioContext to fully unlock audio on iOS
    try {
      const ctx = new (window.AudioContext || (window as any).webkitAudioContext)();
      ctx.resume().then(() => ctx.close());
    } catch (e) {
      // non-critical
    }

    setJoined(true);
    setAudioEnabled(true);
  };

  // Speaks a translation. By default utterances QUEUE (speechSynthesis does
  // this natively) instead of cancelling the previous one — translations
  // arrive every ~3-5s but a sentence can take longer to speak, so cancelling
  // on every call meant listeners never heard a complete sentence. Once the
  // backlog reaches the cap, drop it and speak only the newest text; pass
  // interrupt=true for callers that want immediate feedback (e.g. voice
  // preview) regardless of backlog.
  const speakOutput = (
    text: string,
    locale: string,
    voiceToUse: SpeechSynthesisVoice | null,
    interrupt = false
  ) => {
    const reallySpeak = () => {
      try {
        const utterance = new SpeechSynthesisUtterance(text);
        utterance.lang = locale;

        if (voiceToUse) {
          utterance.voice = voiceToUse;
          utterance.lang = voiceToUse.lang;
        }

        utterance.rate = 0.95; // Slightly slower for crisp comprehension

        pendingUtterancesRef.current += 1;
        utterance.onstart = () => setIsSpeechSpeaking(true);
        utterance.onend = () => {
          setIsSpeechSpeaking(false);
          pendingUtterancesRef.current = Math.max(0, pendingUtterancesRef.current - 1);
        };
        utterance.onerror = () => {
          setIsSpeechSpeaking(false);
          pendingUtterancesRef.current = Math.max(0, pendingUtterancesRef.current - 1);
        };

        window.speechSynthesis.speak(utterance);
      } catch (err) {
        console.error("Text to speech play error:", err);
      }
    };

    const BACKLOG_CAP = 2;
    if (interrupt || pendingUtterancesRef.current >= BACKLOG_CAP) {
      window.speechSynthesis.cancel();
      pendingUtterancesRef.current = 0;
      // Some Chromium builds silently drop a speak() issued synchronously
      // right after cancel() — defer to the next tick.
      setTimeout(reallySpeak, 0);
      return;
    }
    reallySpeak();
  };

  // Convert font classes
  const getFontSizeClass = () => {
    switch (fontSize) {
      case "sm": return "text-lg md:text-xl leading-relaxed";
      case "md": return "text-xl md:text-2xl leading-relaxed";
      case "lg": return "text-2xl md:text-3xl leading-relaxed font-medium";
      case "xl": return "text-3xl md:text-4xl leading-loose font-semibold";
    }
  };

  return (
    <div className="relative min-h-screen bg-transparent flex flex-col w-full max-w-xl mx-auto px-4 py-6">
      
      {/* Entry Glass Overlay to bypass Audio auto-play blocking and connect safely */}
      <AnimatePresence>
        {!joined && (
          <motion.div 
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 bg-[#020617]/90 backdrop-blur-xl z-50 flex flex-col items-center justify-center p-6 text-center"
          >
            <motion.div 
              initial={{ scale: 0.95, y: 15 }}
              animate={{ scale: 1, y: 0 }}
              className="max-w-sm flex flex-col items-center gap-6 glass-panel rounded-3xl p-8 shadow-2xl"
            >
              <div className="p-4 bg-indigo-500/10 rounded-2xl border border-indigo-500/20 text-indigo-400">
                <Tv size={42} className="animate-pulse" />
              </div>

              <div className="flex flex-col gap-2">
                <h2 className="text-2xl font-bold tracking-tight text-white font-sans">Join Live Broadcast</h2>
                <p className="text-slate-400 text-sm leading-normal">
                  Connect to channel room <span className="font-mono text-indigo-400 font-bold tracking-wider">LW-{code}</span> for synchronized live translation and audio.
                </p>
              </div>

              <div className="w-full bg-white/5 border border-white/10 rounded-2xl p-4 flex justify-between items-center text-xs font-mono">
                <span className="text-slate-400">CHANNEL STATUS</span>
                <span className="bg-emerald-500/15 border border-emerald-500/35 px-3 py-1 rounded-full text-emerald-400 font-bold tracking-widest flex items-center gap-1.5">
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />
                  READY
                </span>
              </div>

              <div className="w-full flex items-start gap-2 px-3 py-2.5 rounded-xl bg-amber-500/10 border border-amber-500/20 text-amber-200/90 text-[11px] leading-relaxed text-left">
                <Info size={13} className="shrink-0 mt-0.5 text-amber-400" />
                <span>
                  This session's captions are transcribed, translated, and logged to operate and improve the service.
                </span>
              </div>

              <button
                onClick={handleJoin}
                className="w-full py-4 bg-indigo-600 hover:bg-indigo-500 text-white font-bold rounded-2xl transition duration-300 shadow-xl shadow-indigo-950/20 cursor-pointer text-base uppercase tracking-wider"
              >
                Join & Enable Audio
              </button>

              <button 
                onClick={onBack}
                className="text-slate-500 hover:text-slate-400 transition text-sm cursor-pointer"
              >
                Cancel and Go Back
              </button>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Main Content Layout */}
      <header className="flex items-center justify-between pb-4 mb-5 border-b border-white/10">
        <button 
          onClick={onBack}
          className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-slate-400 hover:text-white transition cursor-pointer bg-white/5 border border-white/10 rounded-full px-4 py-2"
        >
          <ArrowLeft size={13} />
          Leave
        </button>
        <div className="flex items-center gap-1.5 font-mono text-xs">
          <span className="bg-indigo-500/10 border border-indigo-500/30 text-indigo-300 font-sans font-bold text-xs px-3 py-1 rounded-full">
            LW-{code}
          </span>
        </div>
      </header>

      {/* Broadcaster Stream Status */}
      <div className="mb-4">
        {isBroadcasterLive ? (
          <div className="bg-emerald-500/10 border border-emerald-500/20 rounded-2xl px-4 py-3 flex items-center justify-between text-xs font-mono text-emerald-400">
            <div className="flex items-center gap-2">
              <span className="relative flex h-2 w-2">
                <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75"></span>
                <span className="relative inline-flex rounded-full h-2 w-2 bg-emerald-500"></span>
              </span>
              BROADCASTER ONLINE - LIVE TRANSLATING
            </div>
            {isSpeechSpeaking && (
              <span className="text-[10px] bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 px-2.5 py-0.5 rounded-lg animate-pulse">
                Speaking...
              </span>
            )}
          </div>
        ) : (
          <div className="bg-white/5 border border-white/15 rounded-2xl px-4 py-3 flex items-center justify-between text-xs font-mono text-slate-400">
            <div className="flex items-center gap-2">
              <span className="w-2 h-2 rounded-full bg-slate-600" />
              Broadcaster Standby
            </div>
            <span className="text-[10px] text-slate-500">
              Live translation auto-stream
            </span>
          </div>
        )}
      </div>

      {/* Language Dial Selector Panel */}
      <div className="flex flex-col gap-2.5 mb-4">
        <label className="text-[11px] text-indigo-300 font-mono tracking-widest uppercase font-bold flex items-center gap-1.5">
          <Settings size={12} className="text-indigo-400" />
          Select Translation Language
        </label>
        
        {/* Custom Touch-Friendly Glass Buttons in a grid for dense, elegant mockup look */}
        <div className="grid grid-cols-2 gap-2">
          {SUPPORTED_LANGUAGES.map((lang) => {
            const isActive = selectedLang.code === lang.code;
            return (
              <button
                key={lang.code}
                onClick={() => handleSelectLanguage(lang)}
                className={`relative flex items-center gap-3 p-3 rounded-2xl border text-left cursor-pointer transition-all duration-350 ${
                  isActive
                    ? "bg-indigo-600/80 border-indigo-400 text-white shadow-lg font-bold"
                    : "bg-white/5 border-white/5 hover:bg-white/10 text-slate-300"
                }`}
              >
                <span className="text-xl">{lang.flag}</span>
                <div className="flex flex-col leading-tight">
                  <span className="text-[11.5px] uppercase font-bold tracking-tight">
                    {lang.name}
                  </span>
                  <span className={`text-[9px] font-mono ${isActive ? "text-indigo-200" : "text-slate-500"}`}>
                    {lang.code}
                  </span>
                </div>
              </button>
            );
          })}
        </div>
      </div>

      {/* Dynamic Voice Profile & Accent Selector Panel (Requested update) */}
      <div className="flex flex-col gap-2 mb-5">
        <label className="text-[11px] text-indigo-300 font-mono tracking-widest uppercase font-bold flex items-center gap-1.5">
          <Volume2 size={12} className="text-indigo-400 animate-pulse" />
          Voice Profile & Accent
        </label>
        
        <div className="relative">
          <select
            id="voice-synthesis-profile-selector"
            value={selectedVoice?.name || ""}
            onChange={(e) => {
              const voice = availableVoices.find(v => v.name === e.target.value);
              if (voice) {
                setSelectedVoice(voice);
                // Dynamically play preview message in native selected voice accent if Voice is ON
                if (audioEnabled) {
                  const previewText = {
                    "en-US": "Voice accent updated.",
                    "es-ES": "Acento de voz cambiado.",
                    "vi-VN": "Giọng nói của bạn đã hướng dẫn.",
                    "ko-KR": "목소리 억양이 변경되었습니다.",
                    "zh-CN": "语音口音已修改。"
                  }[selectedLang.code] || "Voice accent changed.";
                  speakOutput(previewText, selectedLang.code, voice, true);
                }
              }
            }}
            className="w-full bg-white/5 border border-white/10 text-slate-200 px-4 py-3.5 rounded-2xl focus:outline-none focus:border-indigo-400 hover:bg-white/10 transition font-sans text-sm cursor-pointer appearance-none pr-10"
          >
            {filteredVoices.length === 0 ? (
              <option value="" className="bg-[#0b0c16] text-slate-400">
                ⚠️ Default System Voice (No specific accent profiles)
              </option>
            ) : (
              filteredVoices.map((voice) => (
                <option 
                  key={voice.name} 
                  value={voice.name}
                  className="bg-[#0b0c16] text-slate-200 text-xs"
                >
                  {voice.name} ({voice.lang}) {voice.localService ? "• Local" : ""}
                </option>
              ))
            )}
          </select>
          {/* Custom arrow indicator decorator overlay */}
          <div className="pointer-events-none absolute inset-y-0 right-0 flex items-center px-4 text-indigo-400">
            <svg className="fill-current h-4 w-4" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20">
              <path d="M9.293 12.95l.707.707L15.657 8l-1.414-1.414L10 10.828 5.757 6.586 4.343 8z"/>
            </svg>
          </div>
        </div>
        {filteredVoices.length > 0 && (
          <span className="text-[10px] text-slate-500 font-mono tracking-wide">
            Found {filteredVoices.length} voice accent profile(s) in browser for {selectedLang.name}.
          </span>
        )}
      </div>

      {/* Big Real-Time Translation Text Box */}
      <div className="flex flex-col gap-2.5 flex-1 mb-24 min-h-[300px]">
        <label className="text-[11px] text-indigo-300 font-mono tracking-widest uppercase font-bold">
          Live Translation Feed
        </label>
        
        <div className="glass-panel rounded-3xl p-5 flex flex-col flex-1 overflow-y-auto max-h-[420px] scrollbar-thin">
          {messages.length === 0 ? (
            <div className="flex flex-col items-center justify-center h-full text-slate-500 text-center flex-1 italic p-4">
              <HelpCircle size={24} className="text-indigo-900 mb-2 animate-bounce" />
              <p className="text-sm font-medium">Listening for incoming translation pulses...</p>
              <p className="text-xs text-slate-600 mt-1 font-mono max-w-sm leading-normal">
                Translations will stream instantly once the Broadcaster broadcasts live.
              </p>
            </div>
          ) : (
            <div className="flex flex-col gap-4">
              {messages.map((msg, index) => {
                const isLast = index === messages.length - 1;
                const originalText = msg.original;
                const translatedText = msg.translations ? msg.translations[selectedLang.code] : null;
                const isEnglishSelected = selectedLang.code === "en-US";

                return (
                  <motion.div
                    key={index}
                    initial={{ opacity: 0, y: 10 }}
                    animate={{ opacity: 1, y: 0 }}
                    className={`p-4 rounded-2xl flex flex-col gap-2.5 ${
                      isLast 
                        ? "bg-indigo-600 border border-white/20 shadow-lg" 
                        : "bg-indigo-500/10 border border-white/5"
                    }`}
                  >
                    {/* English Original (only show if not English-to-English translation and showOriginal is enabled) */}
                    {!isEnglishSelected && showOriginal && (
                      <div className="flex flex-col gap-0.5 opacity-60">
                        <span className="text-[9px] font-bold text-indigo-300 uppercase tracking-widest">Original (EN)</span>
                        <p className="text-sm text-slate-200 font-normal leading-normal italic">{originalText}</p>
                      </div>
                    )}

                    {/* Divider line if both are shown */}
                    {!isEnglishSelected && showOriginal && (
                      <div className="h-[1px] w-full bg-white/10" />
                    )}

                    {/* Translation Section */}
                    <div className="flex flex-col gap-0.5">
                      {!isEnglishSelected && (
                        <span className={`text-[9px] font-bold uppercase tracking-widest ${isLast ? "text-white/70" : "text-slate-400"}`}>
                          {selectedLang.name} Translation
                        </span>
                      )}
                      <p className={`leading-snug font-bold text-white select-all selection:bg-indigo-300/50 ${getFontSizeClass()}`}>
                        {isEnglishSelected 
                          ? originalText 
                          : (translatedText || (
                            <span className="text-slate-400 italic font-medium animate-pulse text-sm">
                              Translating...
                            </span>
                          ))
                        }
                      </p>
                    </div>
                  </motion.div>
                );
              })}
              <div ref={messagesEndRef} />
            </div>
          )}
        </div>
      </div>

      {/* Sticky Bottom Control Settings Panel */}
      <footer className="fixed bottom-3 left-3 right-3 border border-white/10 bg-[#0b0c16]/85 backdrop-blur-xl z-40 px-3 py-3 rounded-2xl shadow-2xl max-w-lg mx-auto flex items-center justify-between gap-3">
        
        {/* original transcript visual switcher */}
        <button
          onClick={() => setShowOriginal(!showOriginal)}
          className={`flex-1 py-2.5 px-1 bg-white/5 hover:bg-white/10 text-white rounded-xl text-xs font-semibold flex flex-col items-center justify-center gap-1 border transition cursor-pointer ${
            showOriginal 
              ? "border-white/10 opacity-100" 
              : "border-transparent opacity-60"
          }`}
        >
          {showOriginal ? <Eye size={15} /> : <EyeOff size={15} />}
          <span className="text-[10px] font-medium">{showOriginal ? "Hide English" : "Show English"}</span>
        </button>

        {/* Font resize cycles */}
        <button
          onClick={() => {
            const sizes: ("sm" | "md" | "lg" | "xl")[] = ["sm", "md", "lg", "xl"];
            const currentIdx = sizes.indexOf(fontSize);
            const nextIdx = (currentIdx + 1) % sizes.length;
            setFontSize(sizes[nextIdx]);
          }}
          className="flex-1 py-2.5 px-1 bg-white/5 hover:bg-white/10 text-white border border-white/10 rounded-xl text-xs font-semibold flex flex-col items-center justify-center gap-1 cursor-pointer"
        >
          <CaseSensitive size={15} />
          <span className="text-[10px] font-medium">Size: {fontSize.toUpperCase()}</span>
        </button>

        {/* Speakers speech synthesis toggle */}
        <button
          onClick={() => {
            const nextVal = !audioEnabled;
            setAudioEnabled(nextVal);
            if (!nextVal) {
              window.speechSynthesis.cancel();
            }
          }}
          className={`flex-1 py-2.5 px-1 rounded-xl text-xs font-bold flex flex-col items-center justify-center gap-1 border transition cursor-pointer duration-300 ${
            audioEnabled 
              ? "bg-emerald-500 border-emerald-400 text-black hover:bg-emerald-400 shadow-xl shadow-emerald-900/20" 
              : "bg-red-500/10 border-red-500/20 text-red-400 hover:bg-red-500/20"
          }`}
        >
          {audioEnabled ? <Volume2 size={15} /> : <VolumeX size={15} />}
          <span className="text-[10px] font-bold">{audioEnabled ? "Voice ON" : "Voice OFF"}</span>
        </button>

      </footer>

    </div>
  );
}
