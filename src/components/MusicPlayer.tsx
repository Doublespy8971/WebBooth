"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronUp,
  Clock,
  Disc3,
  Loader2,
  Music2,
  Pause,
  Play,
  RotateCcw,
  Trash2,
  Volume2,
  Youtube,
} from "lucide-react";
import type { BroadcastHandler } from "@/hooks/useRoomPresence";
import {
  formatSeconds,
  getMusicSelectionKey,
  getPreloadedTrack,
  getYouTubeEmbedErrorMessage,
  parseTimeToSeconds,
  parseYouTubeUrl,
  PRELOADED_TRACKS,
  type MusicSource,
  type RoomMusicSelection,
} from "@/lib/music";
import type { RoomSlot } from "@/lib/rooms";
import {
  loadYouTubeIframeApi,
  type YTPlayerInstance,
} from "@/lib/youtube-api";

interface MusicPlayerProps {
  roomCode: string;
  participantId: string;
  slot: RoomSlot;
  bothConnected: boolean;
  selection: RoomMusicSelection | null;
  partnerMusicReadyKey: string | null;
  /** Compact mode when actively inside Standard or Couple booth while keeping player visible. */
  isInActiveBooth: boolean;
  onSelectionPersisted: (next: RoomMusicSelection | null) => void;
  onResolvedTitleChange?: (title: string | null) => void;
  onMusicReadyChange: (readyKey: string | null) => Promise<void>;
  sendEvent: (event: string, payload: Record<string, unknown>) => Promise<void>;
  subscribeEvent: (event: string, handler: BroadcastHandler) => () => void;
}

export function MusicPlayer({
  roomCode,
  participantId,
  slot,
  bothConnected,
  selection,
  partnerMusicReadyKey,
  isInActiveBooth,
  onSelectionPersisted,
  onResolvedTitleChange,
  onMusicReadyChange,
  sendEvent,
  subscribeEvent,
}: MusicPlayerProps) {
  const [sourceTab, setSourceTab] = useState<MusicSource>(
    selection?.source ?? "youtube",
  );
  const [youtubeUrlInput, setYoutubeUrlInput] = useState("");
  const [startTimeInput, setStartTimeInput] = useState(
    selection ? formatSeconds(selection.startSeconds) : "0:00",
  );
  const [showPicker, setShowPicker] = useState(!selection);

  const [isSaving, setIsSaving] = useState(false);
  const [inputError, setInputError] = useState<string | null>(null);
  const [playbackError, setPlaybackError] = useState<{
    title: string;
    description: string;
  } | null>(null);

  const [selfReadyKey, setSelfReadyKey] = useState<string | null>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [needsManualResume, setNeedsManualResume] = useState(false);
  const [ytPlayerReady, setYtPlayerReady] = useState(false);
  const [resolvedYoutubeTitle, setResolvedYoutubeTitle] = useState<
    string | null
  >(null);

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const ytContainerRef = useRef<HTMLDivElement | null>(null);
  const ytPlayerRef = useRef<YTPlayerInstance | null>(null);
  const ytPrimingRef = useRef<boolean>(false);
  const lastTriggeredSyncKeyRef = useRef<string | null>(null);
  const playStartedPerfRef = useRef<number | null>(null);
  const selectionRef = useRef<RoomMusicSelection | null>(selection);

  const currentSelectionKey = getMusicSelectionKey(selection);
  const selfReady = Boolean(
    currentSelectionKey && selfReadyKey === currentSelectionKey,
  );
  const partnerReady = Boolean(
    currentSelectionKey && partnerMusicReadyKey === currentSelectionKey,
  );

  useEffect(() => {
    selectionRef.current = selection;
  }, [selection]);

  // Reset per-track ready & error state whenever the chosen song or start time changes
  useEffect(() => {
    setSelfReadyKey(null);
    setIsPlaying(false);
    setNeedsManualResume(false);
    setPlaybackError(null);
    setResolvedYoutubeTitle(null);
    lastTriggeredSyncKeyRef.current = null;
    playStartedPerfRef.current = null;
    void onMusicReadyChange(null);

    if (selection) {
      setSourceTab(selection.source);
      setStartTimeInput(formatSeconds(selection.startSeconds));
      setShowPicker(false);
    } else {
      setShowPicker(true);
    }
  }, [currentSelectionKey, selection, onMusicReadyChange]);

  // Clear musicReady presence on unmount
  useEffect(() => {
    return () => {
      void onMusicReadyChange(null);
    };
  }, [onMusicReadyChange]);

  // Mount & manage the official YouTube IFrame Player API when source === "youtube"
  useEffect(() => {
    if (!selection || selection.source !== "youtube") {
      if (ytPlayerRef.current) {
        try {
          ytPlayerRef.current.destroy();
        } catch {
          // Ignore destroy errors
        }
        ytPlayerRef.current = null;
      }
      setYtPlayerReady(false);
      return;
    }

    let cancelled = false;
    setYtPlayerReady(false);

    const mountPlayer = async () => {
      try {
        const YT = await loadYouTubeIframeApi();
        if (cancelled || !ytContainerRef.current) return;

        // Destroy any previous instance before mounting fresh player node
        if (ytPlayerRef.current) {
          try {
            ytPlayerRef.current.destroy();
          } catch {
            // Ignore
          }
          ytPlayerRef.current = null;
        }

        // Create dedicated inner mount target so React doesn't fight YouTube's iframe replacement
        ytContainerRef.current.innerHTML = "";
        const mountNode = document.createElement("div");
        mountNode.style.width = "100%";
        mountNode.style.height = "100%";
        ytContainerRef.current.appendChild(mountNode);

        const player = new YT.Player(mountNode, {
          videoId: selection.trackId,
          width: "100%",
          height: "100%",
          playerVars: {
            autoplay: 0,
            controls: 1,
            playsinline: 1, // Crucial for iPhone Safari inline playback
            rel: 0,
            modestbranding: 1,
            start: selection.startSeconds,
            origin: window.location.origin,
          },
          events: {
            onReady: (event) => {
              if (cancelled) return;
              setYtPlayerReady(true);
              const title = event.target.getVideoData?.()?.title;
              if (title) {
                setResolvedYoutubeTitle(title);
              }
            },
            onStateChange: (event) => {
              if (cancelled) return;
              const { PLAYING, PAUSED, ENDED } = YT.PlayerState;
              // If we were muted-priming inside the "Ready" tap, pause immediately once buffered/playing
              if (ytPrimingRef.current && event.data === PLAYING) {
                ytPrimingRef.current = false;
                try {
                  event.target.pauseVideo();
                  event.target.seekTo(selection.startSeconds, true);
                  event.target.unMute();
                } catch {
                  // Ignore
                }
                return;
              }

              if (event.data === PLAYING) {
                setIsPlaying(true);
                const title = event.target.getVideoData?.()?.title;
                if (title) setResolvedYoutubeTitle(title);
              } else if (event.data === PAUSED || event.data === ENDED) {
                setIsPlaying(false);
              }
            },
            onError: (event) => {
              if (cancelled) return;
              ytPrimingRef.current = false;
              const info = getYouTubeEmbedErrorMessage(event.data);
              setPlaybackError({
                title: info.title,
                description: info.description,
              });
              setIsPlaying(false);
              setSelfReadyKey(null);
              void onMusicReadyChange(null);

              // Notify partner if this video cannot be embedded so neither user is stuck
              if (info.unembeddable) {
                void sendEvent("music_embed_error", {
                  trackKey: getMusicSelectionKey(selection),
                  errorCode: event.data,
                });
              }
            },
          },
        });

        ytPlayerRef.current = player;
      } catch (err) {
        if (!cancelled) {
          setPlaybackError({
            title: "Could not load YouTube player",
            description:
              err instanceof Error
                ? err.message
                : "Check your connection or choose a preloaded track.",
          });
        }
      }
    };

    void mountPlayer();

    return () => {
      cancelled = true;
      ytPrimingRef.current = false;
      if (ytPlayerRef.current) {
        try {
          ytPlayerRef.current.destroy();
        } catch {
          // Ignore
        }
        ytPlayerRef.current = null;
      }
    };
  }, [selection, onMusicReadyChange, sendEvent]);

  // Execute synchronized playback at exact startSeconds on this device
  const startLocalPlayback = useCallback(async (startSeconds: number) => {
    const active = selectionRef.current;
    if (!active) return;

    playStartedPerfRef.current = performance.now();
    setNeedsManualResume(false);

    if (active.source === "youtube") {
      const player = ytPlayerRef.current;
      if (!player) return;
      ytPrimingRef.current = false;
      try {
        player.unMute();
        player.seekTo(startSeconds, true);
        player.playVideo();
        setIsPlaying(true);
      } catch {
        setNeedsManualResume(true);
      }
      return;
    }

    const audio = audioRef.current;
    if (!audio) return;
    try {
      audio.muted = false;
      audio.currentTime = startSeconds;
      await audio.play();
      setIsPlaying(true);
    } catch {
      setNeedsManualResume(true);
    }
  }, []);

  const pauseLocalPlayback = useCallback(() => {
    const active = selectionRef.current;
    if (!active) return;
    setIsPlaying(false);

    if (active.source === "youtube") {
      try {
        ytPlayerRef.current?.pauseVideo();
      } catch {
        // Ignore
      }
      return;
    }

    audioRef.current?.pause();
  }, []);

  // Subscribe to Realtime music events (selection updates, synced play/pause, embed errors)
  useEffect(() => {
    const unsubUpdated = subscribeEvent("music_updated", (payload) => {
      const raw = payload.music as RoomMusicSelection | null | undefined;
      if (raw === null) {
        onSelectionPersisted(null);
      } else if (
        raw &&
        (raw.source === "youtube" || raw.source === "preloaded") &&
        typeof raw.trackId === "string"
      ) {
        onSelectionPersisted({
          source: raw.source,
          trackId: raw.trackId,
          title: typeof raw.title === "string" ? raw.title : "",
          startSeconds:
            typeof raw.startSeconds === "number" ? raw.startSeconds : 0,
        });
      }
    });

    const unsubPlay = subscribeEvent("music_play_sync", (payload) => {
      const trackKey =
        typeof payload.trackKey === "string" ? payload.trackKey : null;
      const startSec =
        typeof payload.startSeconds === "number" ? payload.startSeconds : 0;

      if (!trackKey || trackKey !== getMusicSelectionKey(selectionRef.current)) {
        return;
      }

      void startLocalPlayback(startSec);
    });

    const unsubPause = subscribeEvent("music_pause_sync", () => {
      pauseLocalPlayback();
    });

    const unsubEmbedError = subscribeEvent("music_embed_error", (payload) => {
      const trackKey =
        typeof payload.trackKey === "string" ? payload.trackKey : null;
      const code =
        typeof payload.errorCode === "number" ? payload.errorCode : 150;
      if (trackKey && trackKey === getMusicSelectionKey(selectionRef.current)) {
        const info = getYouTubeEmbedErrorMessage(code);
        setPlaybackError({
          title: info.title,
          description: info.description,
        });
        setIsPlaying(false);
        setSelfReadyKey(null);
        void onMusicReadyChange(null);
      }
    });

    return () => {
      unsubUpdated();
      unsubPlay();
      unsubPause();
      unsubEmbedError();
    };
  }, [
    subscribeEvent,
    onSelectionPersisted,
    startLocalPlayback,
    pauseLocalPlayback,
    onMusicReadyChange,
  ]);

  // Trigger synchronized playback automatically the moment BOTH users have tapped "Ready"
  useEffect(() => {
    if (
      !bothConnected ||
      !selection ||
      !currentSelectionKey ||
      !selfReady ||
      !partnerReady ||
      playbackError ||
      lastTriggeredSyncKeyRef.current === currentSelectionKey
    ) {
      return;
    }

    lastTriggeredSyncKeyRef.current = currentSelectionKey;

    // Host (Slot 1) emits the single `self: true` broadcast so both devices start together
    if (slot === 1) {
      void sendEvent("music_play_sync", {
        trackKey: currentSelectionKey,
        startSeconds: selection.startSeconds,
      });
    }
  }, [
    bothConnected,
    selection,
    currentSelectionKey,
    selfReady,
    partnerReady,
    playbackError,
    slot,
    sendEvent,
  ]);

  const persistMusicSelection = async (next: RoomMusicSelection | null) => {
    setIsSaving(true);
    setInputError(null);
    setPlaybackError(null);

    try {
      const res = await fetch("/api/rooms/music", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          code: roomCode,
          participantId,
          source: next ? next.source : null,
          trackId: next ? next.trackId : null,
          title: next ? next.title : null,
          startSeconds: next ? next.startSeconds : 0,
        }),
      });

      if (!res.ok) {
        const errBody = (await res.json().catch(() => null)) as {
          message?: string;
        } | null;
        setInputError(errBody?.message ?? "Could not save song selection.");
        return;
      }

      onSelectionPersisted(next);
      await sendEvent("music_updated", { music: next });
    } catch {
      setInputError("Network error while saving song choice. Please try again.");
    } finally {
      setIsSaving(false);
    }
  };

  const handleYouTubeSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setInputError(null);

    const parsed = parseYouTubeUrl(youtubeUrlInput);
    if (!parsed) {
      setInputError(
        "Paste a valid YouTube link (e.g. youtube.com/watch?v=... or youtu.be/...).",
      );
      return;
    }

    const manualStart = parseTimeToSeconds(startTimeInput);
    const startSeconds =
      manualStart > 0 ? manualStart : parsed.startSeconds;

    await persistMusicSelection({
      source: "youtube",
      trackId: parsed.videoId,
      title: `YouTube (${parsed.videoId})`,
      startSeconds,
    });
  };

  const handleSelectPreloaded = async (trackId: string) => {
    const track = getPreloadedTrack(trackId);
    if (!track) return;
    const startSeconds = parseTimeToSeconds(startTimeInput);
    await persistMusicSelection({
      source: "preloaded",
      trackId: track.id,
      title: track.title,
      startSeconds,
    });
  };

  /**
   * Direct user gesture handler: unlocks mobile Safari / Chrome autoplay
   * by priming the media element muted inside the click event, then marks
   * this device Ready in Realtime Presence.
   */
  const handleTapReady = () => {
    if (!selection || !currentSelectionKey || playbackError) return;

    if (selection.source === "preloaded") {
      const audio = audioRef.current;
      if (audio) {
        audio.muted = true;
        audio.currentTime = selection.startSeconds;
        void audio
          .play()
          .then(() => {
            audio.pause();
            audio.currentTime = selection.startSeconds;
            audio.muted = false;
          })
          .catch(() => {
            audio.muted = false;
          });
      }
    } else if (selection.source === "youtube") {
      const player = ytPlayerRef.current;
      if (player && ytPlayerReady) {
        ytPrimingRef.current = true;
        try {
          player.mute();
          player.seekTo(selection.startSeconds, true);
          player.playVideo();
        } catch {
          ytPrimingRef.current = false;
        }
      }
    }

    setSelfReadyKey(currentSelectionKey);
    void onMusicReadyChange(currentSelectionKey);
  };

  const handleManualSyncResume = () => {
    if (!selection) return;
    const elapsedSec =
      playStartedPerfRef.current !== null
        ? (performance.now() - playStartedPerfRef.current) / 1000
        : 0;
    void startLocalPlayback(selection.startSeconds + elapsedSec);
  };

  const handleRestartSynced = () => {
    if (!selection || !currentSelectionKey) return;
    void sendEvent("music_play_sync", {
      trackKey: currentSelectionKey,
      startSeconds: selection.startSeconds,
    });
  };

  const handleTogglePlayPause = () => {
    if (!selection || !currentSelectionKey) return;
    if (isPlaying) {
      void sendEvent("music_pause_sync", { trackKey: currentSelectionKey });
    } else {
      void sendEvent("music_play_sync", {
        trackKey: currentSelectionKey,
        startSeconds: selection.startSeconds,
      });
    }
  };

  const preloadedTrack =
    selection?.source === "preloaded"
      ? getPreloadedTrack(selection.trackId)
      : undefined;

  const displayTitle =
    selection?.source === "youtube"
      ? resolvedYoutubeTitle || selection.title || `YouTube (${selection.trackId})`
      : preloadedTrack?.title || selection?.title || "No song selected";

  useEffect(() => {
    onResolvedTitleChange?.(selection ? displayTitle : null);
  }, [selection, displayTitle, onResolvedTitleChange]);

  return (
    <section
      aria-labelledby="music-panel-heading"
      className="rounded-3xl border border-[#e8dfd5] bg-white p-4 shadow-[0_12px_36px_-18px_rgba(28,25,23,0.14)] sm:p-6"
    >
      {/* Header Row */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex items-center gap-2.5">
          <div
            className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl ${
              isPlaying
                ? "bg-[#c94a57] text-white"
                : "bg-[#faf6f0] text-[#1c1917]"
            }`}
          >
            {isPlaying ? (
              <Disc3 className="h-5 w-5 animate-spin" />
            ) : (
              <Music2 className="h-5 w-5" />
            )}
          </div>
          <div className="min-w-0">
            <h2
              id="music-panel-heading"
              className="text-sm font-bold text-[#1c1917] sm:text-base"
            >
              Booth Soundtrack
            </h2>
            <p className="truncate text-xs text-[#6b625b]">
              {selection
                ? `${displayTitle} · starts at ${formatSeconds(selection.startSeconds)}`
                : "Optional — pick a song together before starting"}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          {selection && (
            <button
              type="button"
              onClick={() => void persistMusicSelection(null)}
              disabled={isSaving}
              aria-label="Clear song"
              className="inline-flex min-h-[44px] touch-manipulation items-center gap-1.5 rounded-xl border border-[#e8dfd5] px-3 py-2 text-xs font-semibold text-[#6b625b] transition hover:border-rose-200 hover:bg-rose-50 hover:text-rose-700 sm:min-h-[36px]"
            >
              <Trash2 className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">Clear</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => setShowPicker((prev) => !prev)}
            className="inline-flex min-h-[44px] touch-manipulation items-center gap-1.5 rounded-xl border border-[#e8dfd5] bg-[#faf6f0] px-3.5 py-2 text-xs font-semibold text-[#1c1917] transition hover:bg-[#f1e9df] sm:min-h-[36px]"
          >
            {showPicker ? (
              <>
                Hide picker
                <ChevronUp className="h-3.5 w-3.5" />
              </>
            ) : (
              <>
                {selection ? "Change song" : "Pick a song"}
                <ChevronDown className="h-3.5 w-3.5" />
              </>
            )}
          </button>
        </div>
      </div>

      {/* Song Picker (YouTube link OR Preloaded /public/audio tracks) */}
      {showPicker && (
        <div className="mt-4 space-y-4 border-t border-[#f0e9e0] pt-4">
          {/* Segmented Source Tabs */}
          <div className="grid grid-cols-2 gap-2 rounded-2xl bg-[#faf6f0] p-1.5">
            <button
              type="button"
              onClick={() => {
                setSourceTab("youtube");
                setInputError(null);
              }}
              className={`inline-flex min-h-[44px] touch-manipulation items-center justify-center gap-2 rounded-xl px-3 text-xs font-semibold transition sm:text-sm ${
                sourceTab === "youtube"
                  ? "bg-white text-[#1c1917] shadow-xs"
                  : "text-[#6b625b] hover:text-[#1c1917]"
              }`}
            >
              <Youtube className="h-4 w-4 text-[#c94a57]" />
              YouTube Link
            </button>

            <button
              type="button"
              onClick={() => {
                setSourceTab("preloaded");
                setInputError(null);
              }}
              className={`inline-flex min-h-[44px] touch-manipulation items-center justify-center gap-2 rounded-xl px-3 text-xs font-semibold transition sm:text-sm ${
                sourceTab === "preloaded"
                  ? "bg-white text-[#1c1917] shadow-xs"
                  : "text-[#6b625b] hover:text-[#1c1917]"
              }`}
            >
              <Volume2 className="h-4 w-4 text-[#c94a57]" />
              Preloaded Tracks
            </button>
          </div>

          {/* Shared Start-Time Input */}
          <div className="flex flex-col gap-1.5 sm:flex-row sm:items-center sm:justify-between">
            <label
              htmlFor="music-start-time"
              className="inline-flex items-center gap-1.5 text-xs font-semibold text-[#6b625b]"
            >
              <Clock className="h-3.5 w-3.5" />
              Start at timestamp (mm:ss)
            </label>
            <input
              id="music-start-time"
              type="text"
              inputMode="text"
              placeholder="0:00"
              value={startTimeInput}
              onChange={(e) => setStartTimeInput(e.target.value)}
              className="min-h-[44px] w-full rounded-xl border border-[#e2d7ca] bg-[#faf6f0] px-3.5 py-2 font-mono text-base font-semibold text-[#1c1917] focus:border-[#1c1917] focus:bg-white focus:outline-none sm:w-32 sm:text-sm"
            />
          </div>

          {sourceTab === "youtube" ? (
            <form onSubmit={handleYouTubeSubmit} className="space-y-3">
              <div>
                <label
                  htmlFor="youtube-url-input"
                  className="block text-xs font-semibold uppercase tracking-[0.12em] text-[#6b625b]"
                >
                  Paste a YouTube link
                </label>
                <div className="mt-1.5 flex flex-col gap-2 sm:flex-row">
                  <input
                    id="youtube-url-input"
                    type="url"
                    inputMode="url"
                    autoComplete="off"
                    placeholder="https://www.youtube.com/watch?v=..."
                    value={youtubeUrlInput}
                    onChange={(e) => {
                      setYoutubeUrlInput(e.target.value);
                      if (inputError) setInputError(null);
                    }}
                    className="min-h-[48px] flex-1 rounded-2xl border border-[#e2d7ca] bg-[#faf6f0] px-3.5 py-2.5 text-base text-[#1c1917] placeholder:text-[#a89c91] focus:border-[#1c1917] focus:bg-white focus:outline-none sm:text-sm"
                  />
                  <button
                    type="submit"
                    disabled={isSaving || !youtubeUrlInput.trim()}
                    className="inline-flex min-h-[48px] touch-manipulation items-center justify-center gap-2 rounded-2xl bg-[#1c1917] px-5 py-2.5 text-sm font-semibold text-white transition hover:bg-[#332e2b] disabled:cursor-not-allowed disabled:bg-[#d5cbc0] disabled:text-[#7c736b]"
                  >
                    {isSaving ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <Youtube className="h-4 w-4" />
                    )}
                    Load video
                  </button>
                </div>
                <p className="mt-1.5 text-[11px] text-[#8a7f76]">
                  Supports youtube.com, youtu.be, Shorts, and timestamps like{" "}
                  <code className="font-mono">?t=45</code>. The player remains
                  visible while playing.
                </p>
              </div>
            </form>
          ) : (
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {PRELOADED_TRACKS.map((track) => {
                const isSelected =
                  selection?.source === "preloaded" &&
                  selection.trackId === track.id;
                return (
                  <button
                    key={track.id}
                    type="button"
                    disabled={isSaving}
                    onClick={() => void handleSelectPreloaded(track.id)}
                    className={`flex min-h-[58px] touch-manipulation items-center justify-between gap-3 rounded-2xl border px-4 py-3 text-left transition ${
                      isSelected
                        ? "border-[#c94a57] bg-[#fdf1f2]"
                        : "border-[#e8dfd5] bg-[#fcfaf7] hover:border-[#cbbdb0] hover:bg-[#faf6f0]"
                    }`}
                  >
                    <div className="min-w-0">
                      <p className="truncate text-sm font-semibold text-[#1c1917]">
                        {track.title}
                      </p>
                      <p className="truncate text-xs text-[#6b625b]">
                        {track.vibe} ·{" "}
                        <span className="font-mono text-[11px]">
                          /audio/{track.filename}
                        </span>
                      </p>
                    </div>
                    {isSelected ? (
                      <Check className="h-4 w-4 shrink-0 text-[#c94a57]" />
                    ) : (
                      <Play className="h-4 w-4 shrink-0 text-[#8a7f76]" />
                    )}
                  </button>
                );
              })}
            </div>
          )}

          {inputError && (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-2xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs text-rose-900"
            >
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-600" />
              <span>{inputError}</span>
            </div>
          )}
        </div>
      )}

      {/* Active Song Player & Two-Device "Ready" Autoplay Sync */}
      {selection && (
        <div className="mt-4 space-y-3.5 border-t border-[#f0e9e0] pt-4">
          {/* Visible YouTube IFrame Player (always remains visible when YouTube is selected) */}
          {selection.source === "youtube" && (
            <div
              className={`mx-auto w-full overflow-hidden rounded-2xl border border-[#e8dfd5] bg-black transition-all ${
                isInActiveBooth ? "max-w-[300px]" : "max-w-md"
              }`}
            >
              <div className="relative aspect-video w-full">
                <div ref={ytContainerRef} className="h-full w-full" />
                {!ytPlayerReady && !playbackError && (
                  <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-[#1c1917]/80 text-xs text-white">
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                    Loading YouTube player…
                  </div>
                )}
              </div>
            </div>
          )}

          {/* Preloaded HTML5 Audio Player */}
          {selection.source === "preloaded" && preloadedTrack && (
            <div className="rounded-2xl border border-[#ece3d9] bg-[#faf6f0] p-3">
              <audio
                ref={audioRef}
                key={preloadedTrack.src}
                src={preloadedTrack.src}
                preload="auto"
                controls
                onPlay={() => setIsPlaying(true)}
                onPause={() => setIsPlaying(false)}
                onError={() => {
                  setPlaybackError({
                    title: "Preloaded track file not found",
                    description: `Place your royalty-free MP3 at public/audio/${preloadedTrack.filename}, or switch to a YouTube link.`,
                  });
                  setSelfReadyKey(null);
                  void onMusicReadyChange(null);
                }}
                className="w-full"
              />
            </div>
          )}

          {/* Unembeddable Video / Playback Error Alert */}
          {playbackError && (
            <div
              role="alert"
              className="flex items-start gap-2.5 rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-950"
            >
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" />
              <div className="min-w-0 flex-1">
                <p className="font-semibold">{playbackError.title}</p>
                <p className="mt-0.5 text-xs text-amber-900">
                  {playbackError.description}
                </p>
                <button
                  type="button"
                  onClick={() => setShowPicker(true)}
                  className="mt-2 inline-flex min-h-[38px] touch-manipulation items-center rounded-xl bg-amber-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-amber-800"
                >
                  Choose another song
                </button>
              </div>
            </div>
          )}

          {/* Autoplay-Safe Two-Device Ready Sync Controls */}
          {!playbackError && (
            <div className="rounded-2xl border border-[#ece3d9] bg-[#fcfaf7] p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="flex flex-wrap items-center gap-2">
                  <span
                    className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 font-semibold ${
                      selfReady
                        ? "bg-emerald-50 text-emerald-800"
                        : "bg-white text-[#6b625b] ring-1 ring-[#e8dfd5]"
                    }`}
                  >
                    {selfReady ? (
                      <Check className="h-3 w-3" />
                    ) : (
                      <span className="h-2 w-2 rounded-full bg-amber-400" />
                    )}
                    You: {selfReady ? "Ready" : "Tap Ready"}
                  </span>

                  <span
                    className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 font-semibold ${
                      partnerReady
                        ? "bg-emerald-50 text-emerald-800"
                        : "bg-white text-[#6b625b] ring-1 ring-[#e8dfd5]"
                    }`}
                  >
                    {partnerReady ? (
                      <Check className="h-3 w-3" />
                    ) : (
                      <span className="h-2 w-2 rounded-full bg-[#cbbdb0]" />
                    )}
                    Friend: {partnerReady ? "Ready" : "Waiting"}
                  </span>
                </div>

                <span className="font-mono text-[11px] font-semibold text-[#6b625b]">
                  Start {formatSeconds(selection.startSeconds)}
                </span>
              </div>

              <div className="mt-3 flex flex-col gap-2 sm:flex-row">
                {!selfReady ? (
                  <button
                    type="button"
                    onClick={handleTapReady}
                    disabled={
                      selection.source === "youtube" && !ytPlayerReady
                    }
                    className="inline-flex min-h-[48px] w-full touch-manipulation items-center justify-center gap-2 rounded-2xl bg-[#c94a57] px-4 py-3 text-sm font-semibold text-white shadow-xs transition hover:bg-[#b53e4b] disabled:cursor-not-allowed disabled:bg-[#d5cbc0] disabled:text-[#7c736b]"
                  >
                    <Play className="h-4 w-4" />
                    Ready — unlock audio on my device
                  </button>
                ) : !partnerReady ? (
                  <div className="flex min-h-[48px] w-full items-center justify-center gap-2 rounded-2xl border border-emerald-200 bg-emerald-50/70 px-4 py-2.5 text-xs font-semibold text-emerald-900">
                    <Loader2 className="h-4 w-4 animate-spin" />
                    Audio unlocked · Waiting for friend to tap Ready…
                  </div>
                ) : (
                  <div className="grid w-full grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={handleTogglePlayPause}
                      className="inline-flex min-h-[46px] touch-manipulation items-center justify-center gap-2 rounded-2xl bg-[#1c1917] px-4 py-2.5 text-xs font-semibold text-white transition hover:bg-[#332e2b] sm:text-sm"
                    >
                      {isPlaying ? (
                        <>
                          <Pause className="h-4 w-4" />
                          Pause both
                        </>
                      ) : (
                        <>
                          <Play className="h-4 w-4" />
                          Play both
                        </>
                      )}
                    </button>

                    <button
                      type="button"
                      onClick={handleRestartSynced}
                      className="inline-flex min-h-[46px] touch-manipulation items-center justify-center gap-2 rounded-2xl border border-[#e2d7ca] bg-white px-4 py-2.5 text-xs font-semibold text-[#1c1917] transition hover:bg-[#faf6f0] sm:text-sm"
                    >
                      <RotateCcw className="h-4 w-4" />
                      Restart sync
                    </button>
                  </div>
                )}
              </div>

              {needsManualResume && (
                <button
                  type="button"
                  onClick={handleManualSyncResume}
                  className="mt-2 inline-flex min-h-[44px] w-full touch-manipulation items-center justify-center gap-2 rounded-xl bg-amber-100 px-3 py-2 text-xs font-semibold text-amber-950 hover:bg-amber-200"
                >
                  <Volume2 className="h-4 w-4" />
                  Browser paused autoplay — tap to unmute &amp; sync
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
