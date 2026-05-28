/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useEffect, useState } from "react";
import BroadcasterView from "./components/BroadcasterView";
import ListenerView from "./components/ListenerView";
import LobbyView from "./components/LobbyView";

type AppViewState = "lobby" | "broadcaster" | "listener";

export default function App() {
  const [view, setView] = useState<AppViewState>("lobby");
  const [activeChannel, setActiveChannel] = useState<string | null>(null);

  // Parse URL search parameters on load (handles QR Code redirects or direct roles)
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const channelParam = params.get("channel");
    const roleParam = params.get("role");

    if (channelParam) {
      setActiveChannel(channelParam.toUpperCase());
      setView("listener");
    } else if (roleParam === "broadcaster") {
      setView("broadcaster");
    }
  }, []);

  // Update views manually and sync URL state cleanly
  const handleStartBroadcaster = () => {
    window.history.pushState({}, "", "?role=broadcaster");
    setView("broadcaster");
  };

  const handleJoinListener = (channelCode: string) => {
    window.history.pushState({}, "", `?channel=${channelCode}`);
    setActiveChannel(channelCode);
    setView("listener");
  };

  const handleGoBack = () => {
    window.history.pushState({}, "", window.location.origin + window.location.pathname);
    setActiveChannel(null);
    setView("lobby");
  };

  return (
    <div className="min-h-screen w-full radial-glow-bg flex flex-col justify-between text-zinc-100 overflow-x-hidden select-none">
      <main className="flex-1 w-full flex flex-col justify-center items-center">
        {view === "lobby" && (
          <LobbyView 
            onStartBroadcaster={handleStartBroadcaster}
            onJoinListener={handleJoinListener}
          />
        )}
        
        {view === "broadcaster" && (
          <BroadcasterView 
            onBack={handleGoBack}
          />
        )}
        
        {view === "listener" && (
          <ListenerView 
            channelId={activeChannel}
            onBack={handleGoBack}
          />
        )}
      </main>

      {/* Aesthetic branding footer */}
      <footer className="w-full text-center py-4 border-t border-zinc-900 bg-zinc-950/25">
        <p className="text-[10px] text-zinc-600 font-mono tracking-wider">
          LIVEWORD v1.1.0 • SYSTEM ACTIVE • SECURE TRANSLATION ENVIRONMENT
        </p>
      </footer>
    </div>
  );
}
