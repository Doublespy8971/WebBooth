"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import {
  AlertCircle,
  ArrowRight,
  Camera,
  Check,
  Clock,
  Copy,
  KeyRound,
  Link2,
  Loader2,
  RefreshCw,
  Share2,
  Users,
  WifiOff,
} from "lucide-react";
import { CoupleBooth } from "@/components/CoupleBooth";
import { ModePanel } from "@/components/ModePanel";
import { MusicPlayer } from "@/components/MusicPlayer";
import { PresenceBar } from "@/components/PresenceBar";
import { StandardBooth } from "@/components/StandardBooth";
import { useRoomPresence } from "@/hooks/useRoomPresence";
import type { RoomMusicSelection } from "@/lib/music";
import {
  formatRemainingTime,
  getRoomErrorCopy,
  isValidRoomCode,
  normalizeRoomCode,
  ROOM_CODE_LENGTH,
  type RoomData,
  type RoomErrorCode,
  type RoomErrorResponse,
  type RoomJoinResponse,
  type RoomMode,
  type RoomSlot,
} from "@/lib/rooms";
import {
  getOrCreateParticipantId,
  getSavedActiveRoomCode,
  saveActiveRoomCode,
} from "@/lib/session";

interface ActiveRoomState {
  room: RoomData;
  slot: RoomSlot;
  role: "host" | "guest";
}

interface UiErrorState {
  code: RoomErrorCode;
  title: string;
  description: string;
}

function buildErrorState(
  code: RoomErrorCode,
  customMessage?: string,
): UiErrorState {
  const copy = getRoomErrorCopy(code);
  return {
    code,
    title: copy.title,
    description: customMessage || copy.description,
  };
}

function extractCodeFromInput(raw: string): string {
  const trimmed = raw.trim();
  // Support pasting a shared invite URL like https://.../ ?code=AB3K9Q
  if (trimmed.includes("code=")) {
    try {
      const parsed = new URL(trimmed);
      const fromQuery = parsed.searchParams.get("code");
      if (fromQuery) {
        return normalizeRoomCode(fromQuery).slice(0, ROOM_CODE_LENGTH);
      }
    } catch {
      const match = trimmed.match(/code=([A-Za-z0-9]+)/i);
      if (match?.[1]) {
        return normalizeRoomCode(match[1]).slice(0, ROOM_CODE_LENGTH);
      }
    }
  }
  return normalizeRoomCode(trimmed).slice(0, ROOM_CODE_LENGTH);
}

export function PhotoboothLobby() {
  const [participantId, setParticipantId] = useState<string | null>(null);
  const [activeRoom, setActiveRoom] = useState<ActiveRoomState | null>(null);

  const [isCreating, setIsCreating] = useState(false);
  const [createError, setCreateError] = useState<UiErrorState | null>(null);

  const [joinCode, setJoinCode] = useState("");
  const [isJoining, setIsJoining] = useState(false);
  const [joinError, setJoinError] = useState<UiErrorState | null>(null);

  const [isLeaving, setIsLeaving] = useState(false);
  const [isSavingMode, setIsSavingMode] = useState(false);
  const [modeError, setModeError] = useState<string | null>(null);

  const [copiedType, setCopiedType] = useState<"code" | "link" | null>(null);
  const [resolvedSongTitle, setResolvedSongTitle] = useState<string | null>(
    null,
  );
  const [expiredNotice, setExpiredNotice] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  const {
    channelStatus,
    partnerStatus,
    partnerCameraReady,
    partnerMusicReadyKey,
    presentCount,
    bothConnected,
    selectedMode,
    lastNotice,
    broadcastMode,
    setCameraReady,
    setMusicReadyKey,
    sendEvent,
    subscribeEvent,
    disconnect,
  } = useRoomPresence({
    roomCode: activeRoom?.room.code ?? null,
    participantId,
    slot: activeRoom?.slot ?? null,
    initialMode: activeRoom?.room.selectedMode ?? null,
  });

  // Initialize per-tab participant ID, check ?code= query param, or restore active room
  useEffect(() => {
    const id = getOrCreateParticipantId();
    setParticipantId(id);

    const params = new URLSearchParams(window.location.search);
    const queryCode = params.get("code");
    if (queryCode) {
      const cleaned = normalizeRoomCode(queryCode).slice(0, ROOM_CODE_LENGTH);
      if (cleaned) {
        setJoinCode(cleaned);
      }
    }

    const savedRoomCode = getSavedActiveRoomCode();
    if (!savedRoomCode || !id) return;

    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch("/api/rooms/join", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ code: savedRoomCode, participantId: id }),
        });

        if (cancelled) return;

        if (res.ok) {
          const data = (await res.json()) as RoomJoinResponse;
          setActiveRoom({
            room: data.room,
            slot: data.slot,
            role: data.slot === 1 ? "host" : "guest",
          });
        } else {
          const errBody = (await res.json().catch(() => null)) as
            | RoomErrorResponse
            | null;
          saveActiveRoomCode(null);
          if (errBody?.error === "ROOM_EXPIRED") {
            setExpiredNotice(
              "Your previous booth room expired after 24 hours. Generate or enter a new code to start again.",
            );
          }
        }
      } catch {
        // Ignore silent restore errors on initial load
      }
    })();

    return () => {
      cancelled = true;
    };
  }, []);

  // Tick remaining time and auto-handle 24h expiration while in a room
  useEffect(() => {
    if (!activeRoom) return;
    setNowMs(Date.now());
    const interval = window.setInterval(() => {
      setNowMs(Date.now());
    }, 15_000);
    return () => window.clearInterval(interval);
  }, [activeRoom]);

  const expiryInfo = activeRoom
    ? formatRemainingTime(activeRoom.room.expiresAt, nowMs)
    : null;

  useEffect(() => {
    if (!activeRoom || !expiryInfo?.expired) return;
    void disconnect();
    saveActiveRoomCode(null);
    setActiveRoom(null);
    setExpiredNotice(
      `Room ${activeRoom.room.code} has reached its 24-hour expiration limit. Generate a fresh code to continue.`,
    );
  }, [activeRoom, expiryInfo?.expired, disconnect]);

  const leaveRoomOnServer = useCallback(
    async (code: string, id: string) => {
      try {
        await fetch("/api/rooms/leave", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ code, participantId: id }),
        });
      } catch {
        // Best-effort cleanup
      }
    },
    [],
  );

  const handleGenerateCode = async () => {
    const id = participantId ?? getOrCreateParticipantId();
    if (!participantId) setParticipantId(id);

    setCreateError(null);
    setJoinError(null);
    setExpiredNotice(null);
    setIsCreating(true);

    try {
      // If user already created an empty room, clean it up before creating a new one
      if (activeRoom) {
        await disconnect();
        await leaveRoomOnServer(activeRoom.room.code, id);
      }

      const res = await fetch("/api/rooms", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ participantId: id }),
      });

      if (!res.ok) {
        const errBody = (await res.json().catch(() => null)) as
          | RoomErrorResponse
          | null;
        setCreateError(
          buildErrorState(errBody?.error ?? "SERVER_ERROR", errBody?.message),
        );
        return;
      }

      const data = (await res.json()) as RoomJoinResponse;
      saveActiveRoomCode(data.room.code);
      setActiveRoom({
        room: data.room,
        slot: data.slot,
        role: "host",
      });
    } catch {
      setCreateError(buildErrorState("SERVER_ERROR"));
    } finally {
      setIsCreating(false);
    }
  };

  const handleJoinSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const id = participantId ?? getOrCreateParticipantId();
    if (!participantId) setParticipantId(id);

    const normalized = normalizeRoomCode(joinCode);
    setJoinError(null);
    setCreateError(null);
    setExpiredNotice(null);

    if (!isValidRoomCode(normalized)) {
      setJoinError(buildErrorState("INVALID_FORMAT"));
      return;
    }

    setIsJoining(true);

    try {
      const res = await fetch("/api/rooms/join", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: normalized, participantId: id }),
      });

      if (!res.ok) {
        const errBody = (await res.json().catch(() => null)) as
          | RoomErrorResponse
          | null;
        setJoinError(
          buildErrorState(errBody?.error ?? "SERVER_ERROR", errBody?.message),
        );
        return;
      }

      const data = (await res.json()) as RoomJoinResponse;

      // If joining a different room while holding an old waiting room, release the old one
      if (activeRoom && activeRoom.room.code !== data.room.code) {
        await disconnect();
        await leaveRoomOnServer(activeRoom.room.code, id);
      }

      saveActiveRoomCode(data.room.code);
      setActiveRoom({
        room: data.room,
        slot: data.slot,
        role: "guest",
      });
    } catch {
      setJoinError(buildErrorState("SERVER_ERROR"));
    } finally {
      setIsJoining(false);
    }
  };

  const handleLeaveRoom = async () => {
    if (!activeRoom || !participantId) return;
    setIsLeaving(true);
    setModeError(null);

    try {
      await disconnect();
      await leaveRoomOnServer(activeRoom.room.code, participantId);
    } finally {
      saveActiveRoomCode(null);
      setActiveRoom(null);
      setIsLeaving(false);
    }
  };

  const handleSelectMode = async (mode: RoomMode | null) => {
    if (!activeRoom || !participantId) return;
    setIsSavingMode(true);
    setModeError(null);

    try {
      const res = await fetch("/api/rooms/mode", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          code: activeRoom.room.code,
          participantId,
          mode,
        }),
      });

      if (!res.ok) {
        const errBody = (await res.json().catch(() => null)) as
          | RoomErrorResponse
          | null;
        if (errBody?.error === "ROOM_EXPIRED") {
          await disconnect();
          saveActiveRoomCode(null);
          setActiveRoom(null);
          setExpiredNotice(
            "This room expired after 24 hours. Generate a new code to start fresh.",
          );
          return;
        }
        setModeError(errBody?.message ?? "Could not save mode selection.");
        return;
      }

      await broadcastMode(mode);
      setActiveRoom((prev) =>
        prev
          ? {
              ...prev,
              room: {
                ...prev.room,
                selectedMode: mode,
              },
            }
          : null,
      );
    } catch {
      setModeError("Network error while saving your mode. Please try again.");
    } finally {
      setIsSavingMode(false);
    }
  };

  const copyInline = async (type: "code" | "link") => {
    if (!activeRoom) return;
    try {
      if (type === "code") {
        await navigator.clipboard.writeText(activeRoom.room.code);
      } else {
        const url = new URL(window.location.href);
        url.search = `?code=${activeRoom.room.code}`;
        await navigator.clipboard.writeText(url.toString());
      }
      setCopiedType(type);
      setTimeout(() => setCopiedType(null), 2000);
    } catch {
      // Clipboard API unavailable
    }
  };

  const handleMusicSelectionPersisted = useCallback(
    (next: RoomMusicSelection | null) => {
      setActiveRoom((prev) =>
        prev
          ? {
              ...prev,
              room: {
                ...prev.room,
                music: next,
              },
            }
          : null,
      );
    },
    [],
  );

  // Switch into full Booth Room view once both users connect, when partner disconnects
  // after connecting, or when joining as a guest.
  const showFullRoomView = Boolean(
    activeRoom &&
      (bothConnected ||
        partnerStatus === "disconnected" ||
        activeRoom.role === "guest"),
  );

  return (
    <div className="mx-auto flex min-h-[100dvh] w-full max-w-5xl flex-col px-3.5 pt-5 pb-[max(1.5rem,env(safe-area-inset-bottom))] sm:px-6 sm:py-10">
      {/* Header */}
      <header className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex items-center gap-2.5">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl bg-[#23191e] text-white shadow-sm">
            <Camera className="h-5 w-5" />
          </div>
          <div>
            <span className="font-display block text-xl leading-none tracking-tight text-[#23191e]">
              Duo Booth
            </span>
            <span className="block text-xs text-[#6e5a63]">
              Two-Person Photobooth
            </span>
          </div>
        </div>

        <div className="flex items-center gap-1.5 rounded-full border border-[#e8dfd5] bg-white/80 px-3 py-1.5 text-[11px] font-medium text-[#6b625b] backdrop-blur-xs sm:gap-2 sm:px-3.5 sm:text-xs">
          <Users className="h-3.5 w-3.5 shrink-0 text-[#c94a57]" />
          <span>2-person rooms</span>
          <span aria-hidden="true" className="text-[#d6cbc0]">
            ·
          </span>
          <span>24h expiry</span>
        </div>
      </header>

      {/* Main Content */}
      <main className="my-auto py-6 sm:py-12">
        {expiredNotice && (
          <div
            role="alert"
            className="mb-6 flex items-start gap-3 rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3.5 text-sm text-amber-950"
          >
            <Clock className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" />
            <p>{expiredNotice}</p>
          </div>
        )}

        {showFullRoomView && activeRoom ? (
          <div className="space-y-6">
            <PresenceBar
              code={activeRoom.room.code}
              slot={activeRoom.slot}
              expiresLabel={expiryInfo?.label ?? "24h left"}
              channelStatus={channelStatus}
              partnerStatus={partnerStatus}
              presentCount={presentCount}
              lastNotice={lastNotice}
              isLeaving={isLeaving}
              onLeave={handleLeaveRoom}
            />

            {bothConnected ? (
              <>
                {participantId && (
                  <MusicPlayer
                    roomCode={activeRoom.room.code}
                    participantId={participantId}
                    slot={activeRoom.slot}
                    bothConnected={bothConnected}
                    selection={activeRoom.room.music}
                    partnerMusicReadyKey={partnerMusicReadyKey}
                    isInActiveBooth={
                      selectedMode === "standard" || selectedMode === "couple"
                    }
                    onSelectionPersisted={handleMusicSelectionPersisted}
                    onResolvedTitleChange={setResolvedSongTitle}
                    onMusicReadyChange={setMusicReadyKey}
                    sendEvent={sendEvent}
                    subscribeEvent={subscribeEvent}
                  />
                )}

                {selectedMode === "standard" && participantId ? (
                  <StandardBooth
                    roomCode={activeRoom.room.code}
                    participantId={participantId}
                    slot={activeRoom.slot}
                    bothConnected={bothConnected}
                    channelStatus={channelStatus}
                    partnerCameraReady={partnerCameraReady}
                    songTitle={
                      resolvedSongTitle ?? activeRoom.room.music?.title ?? null
                    }
                    onCameraReadyChange={setCameraReady}
                    sendEvent={sendEvent}
                    subscribeEvent={subscribeEvent}
                    onBackToModes={() => void handleSelectMode(null)}
                  />
                ) : selectedMode === "couple" && participantId ? (
                  <CoupleBooth
                    roomCode={activeRoom.room.code}
                    participantId={participantId}
                    slot={activeRoom.slot}
                    channelStatus={channelStatus}
                    onCameraReadyChange={setCameraReady}
                    sendEvent={sendEvent}
                    subscribeEvent={subscribeEvent}
                    onBackToModes={() => void handleSelectMode(null)}
                  />
                ) : (
                  <ModePanel
                    selectedMode={selectedMode}
                    isSaving={isSavingMode}
                    errorMessage={modeError}
                    onSelectMode={(mode) => void handleSelectMode(mode)}
                  />
                )}
              </>
            ) : (
              <section className="rounded-3xl border border-[#e8dfd5] bg-white p-8 text-center shadow-[0_18px_48px_-22px_rgba(28,25,23,0.14)]">
                <div
                  className={`mx-auto flex h-14 w-14 items-center justify-center rounded-2xl ${
                    partnerStatus === "disconnected"
                      ? "bg-amber-50 text-amber-700"
                      : "bg-[#faf6f0] text-[#c94a57]"
                  }`}
                >
                  {partnerStatus === "disconnected" ? (
                    <WifiOff className="h-6 w-6" />
                  ) : (
                    <Loader2 className="h-6 w-6 animate-spin" />
                  )}
                </div>

                <h2 className="font-display mt-4 text-3xl text-[#23191e]">
                  {partnerStatus === "disconnected"
                    ? "Your friend disconnected"
                    : "Waiting for your friend"}
                </h2>
                <p className="mx-auto mt-2 max-w-md text-base leading-relaxed text-[#6e5a63]">
                  {partnerStatus === "disconnected"
                    ? "Their connection dropped. Once they rejoin with the room code above, Together and Take Turns modes will appear automatically."
                    : "As soon as both of you are connected in the room, you'll be able to choose between Together and Take Turns."}
                </p>

                <div className="mt-6 inline-flex items-center gap-2 rounded-2xl border border-[#e8dfd5] bg-[#faf6f0] px-5 py-3">
                  <span className="text-xs font-semibold uppercase tracking-[0.14em] text-[#6b625b]">
                    Code
                  </span>
                  <span className="font-mono text-xl font-bold tracking-[0.26em] text-[#1c1917]">
                    {activeRoom.room.code}
                  </span>
                </div>
              </section>
            )}
          </div>
        ) : (
          <>
            {/* Hero copy */}
            <div className="mx-auto max-w-2xl text-center">
              <h1 className="font-display text-[2.25rem] leading-[1.08] tracking-tight text-[#1c1917] sm:text-6xl">
                Step inside your{" "}
                <span className="italic text-[#c94a57]">shared</span>{" "}
                photobooth.
              </h1>
              <p className="mt-3 text-base leading-relaxed text-[#6e5a63] sm:text-xl">
                Start a private room with a 6-character code or join your
                friend&apos;s booth. Once you&apos;re both in, pick your mode.
              </p>
            </div>

            {/* Two Home Screen Panels */}
            <div className="mt-7 grid grid-cols-1 gap-5 sm:mt-10 sm:gap-6 md:grid-cols-2">
              {/* Panel 1: Share your code */}
              <section
                aria-labelledby="share-panel-title"
                className="flex flex-col justify-between rounded-3xl border border-[#e8dfd5] bg-white p-5 shadow-[0_18px_48px_-22px_rgba(28,25,23,0.16)] sm:p-8"
              >
                <div>
                  <div className="flex items-center justify-between">
                    <div className="flex h-11 w-11 items-center justify-center rounded-2xl bg-[#fdf1f2] text-[#c94a57]">
                      <Share2 className="h-5 w-5" />
                    </div>
                    <span className="rounded-full bg-[#faf6f0] px-3 py-1 text-xs font-medium text-[#6b625b]">
                      Host a booth
                    </span>
                  </div>

                  <h2
                    id="share-panel-title"
                    className="font-display mt-5 text-3xl text-[#1c1917]"
                  >
                    Share your code
                  </h2>
                  <p className="mt-2 text-base leading-snug text-[#6e5a63]">
                    Generate a private 6-character booth code and send it to
                    your friend. Rooms hold 2 people and expire after 24 hours.
                  </p>

                  {activeRoom ? (
                    <div className="mt-6 space-y-4">
                      {/* 6-character tile display */}
                      <div className="rounded-2xl border border-[#e8dfd5] bg-[#faf6f0] p-4">
                        <div className="flex items-center justify-between text-xs text-[#6b625b]">
                          <span className="font-semibold uppercase tracking-[0.14em]">
                            Your booth code
                          </span>
                          <span className="inline-flex items-center gap-1">
                            <Clock className="h-3.5 w-3.5" />
                            {expiryInfo?.label ?? "24h left"}
                          </span>
                        </div>

                        <div
                          aria-label={`Room code ${activeRoom.room.code}`}
                          className="mt-3 grid grid-cols-6 gap-1.5 sm:gap-2"
                        >
                          {activeRoom.room.code.split("").map((char, idx) => (
                            <span
                              key={`${char}-${idx}`}
                              className="flex h-12 items-center justify-center rounded-xl border border-[#e2d7ca] bg-white font-mono text-xl font-bold text-[#1c1917] shadow-2xs sm:h-14 sm:text-2xl"
                            >
                              {char}
                            </span>
                          ))}
                        </div>

                        <div className="mt-3.5 grid grid-cols-2 gap-2">
                          <button
                            type="button"
                            onClick={() => copyInline("code")}
                            className="inline-flex min-h-[44px] touch-manipulation items-center justify-center gap-1.5 rounded-xl border border-[#e2d7ca] bg-white px-3 py-2 text-xs font-semibold text-[#1c1917] transition hover:bg-[#f7f1e9]"
                          >
                            {copiedType === "code" ? (
                              <>
                                <Check className="h-3.5 w-3.5 text-emerald-600" />
                                Code copied
                              </>
                            ) : (
                              <>
                                <Copy className="h-3.5 w-3.5 text-[#6b625b]" />
                                Copy code
                              </>
                            )}
                          </button>

                          <button
                            type="button"
                            onClick={() => copyInline("link")}
                            className="inline-flex min-h-[44px] touch-manipulation items-center justify-center gap-1.5 rounded-xl border border-[#e2d7ca] bg-white px-3 py-2 text-xs font-semibold text-[#1c1917] transition hover:bg-[#f7f1e9]"
                          >
                            {copiedType === "link" ? (
                              <>
                                <Check className="h-3.5 w-3.5 text-emerald-600" />
                                Link copied
                              </>
                            ) : (
                              <>
                                <Link2 className="h-3.5 w-3.5 text-[#6b625b]" />
                                Copy link
                              </>
                            )}
                          </button>
                        </div>
                      </div>

                      {/* Inline live presence pill */}
                      <div className="flex items-center justify-between rounded-2xl border border-[#ece3d9] bg-[#fcfaf7] px-4 py-3">
                        <div className="flex items-center gap-2.5">
                          <span className="relative flex h-2.5 w-2.5 shrink-0">
                            {channelStatus === "connected" ? (
                              <>
                                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75" />
                                <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-emerald-500" />
                              </>
                            ) : channelStatus === "error" ? (
                              <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-rose-500" />
                            ) : (
                              <span className="relative inline-flex h-2.5 w-2.5 animate-pulse rounded-full bg-amber-400" />
                            )}
                          </span>
                          <span className="text-xs font-medium text-[#1c1917]">
                            {channelStatus === "connected"
                              ? "You're connected · Waiting for your friend…"
                              : channelStatus === "error"
                                ? "Realtime error — check Supabase keys"
                                : "Connecting to Realtime presence…"}
                          </span>
                        </div>
                        <span className="ml-2 shrink-0 font-mono text-xs font-semibold text-[#6b625b]">
                          {presentCount}/2
                        </span>
                      </div>

                      <div className="flex items-center justify-between pt-1">
                        <button
                          type="button"
                          onClick={handleGenerateCode}
                          disabled={isCreating}
                          className="inline-flex min-h-[44px] touch-manipulation items-center gap-1.5 rounded-xl px-2 text-xs font-semibold text-[#6b625b] transition hover:bg-[#faf6f0] hover:text-[#1c1917] disabled:opacity-50"
                        >
                          <RefreshCw className="h-3.5 w-3.5" />
                          Generate new code
                        </button>
                        <button
                          type="button"
                          onClick={handleLeaveRoom}
                          disabled={isLeaving}
                          className="inline-flex min-h-[44px] touch-manipulation items-center rounded-xl px-2 text-xs font-semibold text-[#c94a57] transition hover:bg-[#fdf1f2] disabled:opacity-50"
                        >
                          {isLeaving ? "Closing…" : "Leave room"}
                        </button>
                      </div>
                    </div>
                  ) : null}

                  {createError && (
                    <div
                      role="alert"
                      className="mt-5 flex items-start gap-2.5 rounded-2xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-900"
                    >
                      <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-600" />
                      <div>
                        <p className="font-semibold">{createError.title}</p>
                        <p className="mt-0.5 text-xs text-rose-800">
                          {createError.description}
                        </p>
                      </div>
                    </div>
                  )}
                </div>

                {!activeRoom && (
                  <div className="mt-6 sm:mt-8">
                    <button
                      type="button"
                      onClick={handleGenerateCode}
                      disabled={isCreating}
                      className="inline-flex min-h-[52px] w-full touch-manipulation items-center justify-center gap-2 rounded-2xl bg-[#c94a57] px-5 py-3.5 text-base font-semibold text-white shadow-sm transition hover:bg-[#b53e4b] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#c94a57] disabled:cursor-wait disabled:opacity-60 sm:text-sm"
                    >
                      {isCreating ? (
                        <>
                          <Loader2 className="h-4 w-4 animate-spin" />
                          Generating code…
                        </>
                      ) : (
                        <>
                          Generate 6-character code
                          <ArrowRight className="h-4 w-4" />
                        </>
                      )}
                    </button>
                  </div>
                )}
              </section>

              {/* Panel 2: Enter your friend's code */}
              <section
                aria-labelledby="join-panel-title"
                className="flex flex-col justify-between rounded-3xl border border-[#e8dfd5] bg-white p-5 shadow-[0_18px_48px_-22px_rgba(28,25,23,0.16)] sm:p-8"
              >
                <div>
                  <div className="flex items-center justify-between">
                    <div className="flex h-11 w-11 items-center justify-center rounded-2xl bg-[#faf6f0] text-[#1c1917]">
                      <KeyRound className="h-5 w-5" />
                    </div>
                    <span className="rounded-full bg-[#faf6f0] px-3 py-1 text-xs font-medium text-[#6b625b]">
                      Join a booth
                    </span>
                  </div>

                  <h2
                    id="join-panel-title"
                    className="font-display mt-5 text-3xl text-[#1c1917]"
                  >
                    Enter your friend&apos;s code
                  </h2>
                  <p className="mt-2 text-base leading-snug text-[#6e5a63]">
                    Got a 6-character code from your friend? Type or paste it
                    below to step right into their booth.
                  </p>

                  <form
                    id="join-room-form"
                    onSubmit={handleJoinSubmit}
                    className="mt-6 space-y-4"
                    noValidate
                  >
                    <div>
                      <label
                        htmlFor="room-code-input"
                        className="block text-xs font-semibold uppercase tracking-[0.14em] text-[#6b625b]"
                      >
                        6-character code
                      </label>
                      <input
                        id="room-code-input"
                        name="code"
                        type="text"
                        inputMode="text"
                        autoComplete="off"
                        autoCapitalize="characters"
                        spellCheck={false}
                        maxLength={ROOM_CODE_LENGTH}
                        placeholder="A B 3 K 9 Q"
                        value={joinCode}
                        onChange={(e) => {
                          setJoinCode(extractCodeFromInput(e.target.value));
                          if (joinError) setJoinError(null);
                        }}
                        onPaste={(e) => {
                          const pasted = e.clipboardData.getData("text");
                          if (pasted) {
                            e.preventDefault();
                            setJoinCode(extractCodeFromInput(pasted));
                            if (joinError) setJoinError(null);
                          }
                        }}
                        aria-invalid={Boolean(joinError)}
                        aria-describedby={
                          joinError ? "join-code-error" : "join-code-hint"
                        }
                        className={`mt-2 min-h-[54px] w-full rounded-2xl border bg-[#faf6f0] px-3 py-3 text-center font-mono text-xl font-bold uppercase tracking-[0.26em] text-[#1c1917] placeholder:tracking-[0.2em] placeholder:text-[#c7bbb0] focus:bg-white focus:outline-none focus:ring-2 sm:px-4 sm:py-3.5 sm:text-2xl sm:tracking-[0.35em] ${
                          joinError
                            ? "border-rose-300 focus:border-rose-400 focus:ring-rose-200"
                            : "border-[#e2d7ca] focus:border-[#1c1917] focus:ring-[#1c1917]/10"
                        }`}
                      />
                      <p
                        id="join-code-hint"
                        className="mt-2 text-xs text-[#6b625b]"
                      >
                        {joinCode.length}/{ROOM_CODE_LENGTH} characters · Letters
                        &amp; numbers only
                      </p>
                    </div>

                    {joinError && (
                      <div
                        id="join-code-error"
                        role="alert"
                        className={`flex items-start gap-2.5 rounded-2xl border px-4 py-3 text-sm ${
                          joinError.code === "ROOM_EXPIRED"
                            ? "border-amber-200 bg-amber-50 text-amber-950"
                            : "border-rose-200 bg-rose-50 text-rose-900"
                        }`}
                      >
                        <AlertCircle
                          className={`mt-0.5 h-4 w-4 shrink-0 ${
                            joinError.code === "ROOM_EXPIRED"
                              ? "text-amber-600"
                              : "text-rose-600"
                          }`}
                        />
                        <div>
                          <p className="font-semibold">{joinError.title}</p>
                          <p className="mt-0.5 text-xs opacity-90">
                            {joinError.description}
                          </p>
                        </div>
                      </div>
                    )}
                  </form>
                </div>

                <div className="mt-6 sm:mt-8">
                  <button
                    type="submit"
                    form="join-room-form"
                    disabled={isJoining || joinCode.length < ROOM_CODE_LENGTH}
                    className="inline-flex min-h-[52px] w-full touch-manipulation items-center justify-center gap-2 rounded-2xl bg-[#1c1917] px-5 py-3.5 text-base font-semibold text-white shadow-sm transition hover:bg-[#332e2b] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1c1917] disabled:cursor-not-allowed disabled:bg-[#d5cbc0] disabled:text-[#7c736b] sm:text-sm"
                  >
                    {isJoining ? (
                      <>
                        <Loader2 className="h-4 w-4 animate-spin" />
                        Joining room…
                      </>
                    ) : (
                      <>
                        Join room
                        <ArrowRight className="h-4 w-4" />
                      </>
                    )}
                  </button>
                </div>
              </section>
            </div>
          </>
        )}
      </main>

      {/* Footer */}
      <footer className="border-t border-[#ece3d9] pt-5 text-center text-xs text-[#8a7f76]">
        Private 2-person sessions · Codes automatically expire after 24 hours
      </footer>
    </div>
  );
}
