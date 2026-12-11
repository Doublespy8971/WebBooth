"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  ArrowLeft,
  Camera,
  CameraOff,
  Check,
  Download,
  EyeOff,
  Heart,
  Loader2,
  Lock,
  RefreshCw,
  RotateCcw,
  Share,
  Sparkles,
  X,
} from "lucide-react";
import { useCamera } from "@/hooks/useCamera";
import type {
  BroadcastHandler,
  ChannelStatus,
} from "@/hooks/useRoomPresence";
import {
  COUPLE_POLL_INTERVAL_MS,
  COUPLE_REVEAL_TIMEOUT_MS,
  COUPLE_TOTAL_POSES,
  COUPLE_TOTAL_SHOTS,
  shouldPollCoupleState,
  withTimeout,
  type CoupleRevealUrls,
  type CoupleStateResponse,
} from "@/lib/couple";
import {
  getPhotoFilter,
  PHOTO_FILTERS,
  type PhotoFilterId,
} from "@/lib/filters";
import type { RoomSlot } from "@/lib/rooms";
import { captureFilteredFrameBlob, composeVerticalStrip } from "@/lib/strip";
import { getSupabaseBrowserClient } from "@/lib/supabase/client";

interface CoupleBoothProps {
  roomCode: string;
  participantId: string;
  slot: RoomSlot;
  channelStatus: ChannelStatus;
  onCameraReadyChange: (ready: boolean) => Promise<void>;
  sendEvent: (event: string, payload: Record<string, unknown>) => Promise<void>;
  subscribeEvent: (event: string, handler: BroadcastHandler) => () => void;
  onBackToModes: () => void;
}

interface CoupleUploadUrlResponse {
  bucket: string;
  path: string;
  token: string;
  signedUrl: string;
  slot: RoomSlot;
  poseIndex: number;
}

interface CoupleStripUploadResponse {
  bucket: string;
  path: string;
  token: string;
  signedUrl: string;
}

interface CoupleStripDownloadResponse {
  path: string;
  filename: string;
  downloadUrl: string;
}

function slotDisplayName(slot: RoomSlot): string {
  return slot === 1 ? "User A" : "User B";
}

export function CoupleBooth({
  roomCode,
  participantId,
  slot,
  channelStatus,
  onCameraReadyChange,
  sendEvent,
  subscribeEvent,
  onBackToModes,
}: CoupleBoothProps) {
  const {
    videoRef,
    getVideoElement,
    status: cameraStatus,
    error: cameraError,
    startCamera,
  } = useCamera(true);

  const [coupleState, setCoupleState] = useState<CoupleStateResponse | null>(
    null,
  );
  const [isLoadingState, setIsLoadingState] = useState(true);
  const [initialLoadError, setInitialLoadError] = useState<string | null>(null);
  const [isUpdatingFilter, setIsUpdatingFilter] = useState(false);
  const [isResetting, setIsResetting] = useState(false);

  const [countdownValue, setCountdownValue] = useState<number | null>(null);
  const [isCapturing, setIsCapturing] = useState(false);
  const [isFlashing, setIsFlashing] = useState(false);
  const [captureStage, setCaptureStage] = useState<string | null>(null);

  const [isBuildingStrip, setIsBuildingStrip] = useState(false);
  const [revealError, setRevealError] = useState<string | null>(null);
  const [stripPreviewUrl, setStripPreviewUrl] = useState<string | null>(null);
  const [stripBlob, setStripBlob] = useState<Blob | null>(null);
  const [signedDownloadUrl, setSignedDownloadUrl] = useState<string | null>(
    null,
  );
  const [stripFilename, setStripFilename] = useState(
    `duobooth-take-turns-${roomCode.toLowerCase()}.png`,
  );
  const [uploadedStripToStorage, setUploadedStripToStorage] = useState(false);
  const [canWebShareFile, setCanWebShareFile] = useState(false);

  const [boothError, setBoothError] = useState<string | null>(null);

  const rafRef = useRef<number | null>(null);
  const flashTimerRef = useRef<number | null>(null);
  const stripUrlRef = useRef<string | null>(null);

  // Tracks which session has an active or completed strip build without tying
  // cancellation to `coupleState` object-reference changes.
  const revealSessionIdRef = useRef<string | null>(null);
  const buildRunIdRef = useRef<number>(0);
  const stripReadyResolverRef = useRef<(() => void) | null>(null);
  const latestStateRef = useRef<CoupleStateResponse | null>(null);
  const fetchInFlightRef = useRef<boolean>(false);
  const prevChannelStatusRef = useRef<ChannelStatus>(channelStatus);
  const mountedRef = useRef(true);

  useEffect(() => {
    latestStateRef.current = coupleState;
  }, [coupleState]);

  const revokeStripUrl = useCallback(() => {
    if (stripUrlRef.current) {
      URL.revokeObjectURL(stripUrlRef.current);
      stripUrlRef.current = null;
    }
  }, []);

  const clearCountdown = useCallback(() => {
    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (flashTimerRef.current !== null) {
      window.clearTimeout(flashTimerRef.current);
      flashTimerRef.current = null;
    }
  }, []);

  const clearStripArtifacts = useCallback(() => {
    buildRunIdRef.current += 1;
    revealSessionIdRef.current = null;
    stripReadyResolverRef.current?.();
    stripReadyResolverRef.current = null;
    revokeStripUrl();
    setStripPreviewUrl(null);
    setStripBlob(null);
    setSignedDownloadUrl(null);
    setUploadedStripToStorage(false);
    setIsBuildingStrip(false);
    setRevealError(null);
  }, [revokeStripUrl]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      buildRunIdRef.current += 1;
      clearCountdown();
      revokeStripUrl();
      void onCameraReadyChange(false);
    };
  }, [clearCountdown, revokeStripUrl, onCameraReadyChange]);

  useEffect(() => {
    void onCameraReadyChange(cameraStatus === "ready");
  }, [cameraStatus, onCameraReadyChange]);

  // Background persistence of the composed strip to private Supabase Storage.
  // Never blocks displaying the already-composed strip to the user.
  const persistStripInBackground = useCallback(
    async (
      sessionId: string,
      composedBlob: Blob,
      runId: number,
    ) => {
      const isStale = () => !mountedRef.current || buildRunIdRef.current !== runId;

      const uploadStrip = async () => {
        const signRes = await fetch("/api/rooms/couple/strip-url", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            code: roomCode,
            participantId,
            sessionId,
            action: "upload",
          }),
        });
        if (!signRes.ok) return false;
        const signed = (await signRes.json()) as CoupleStripUploadResponse;
        const supabase = getSupabaseBrowserClient();
        const { error } = await supabase.storage
          .from(signed.bucket)
          .uploadToSignedUrl(signed.path, signed.token, composedBlob, {
            contentType: "image/png",
          });
        return !error;
      };

      try {
        if (slot === 1) {
          const ok = await uploadStrip();
          if (ok && !isStale()) {
            await sendEvent("couple_strip_ready", { sessionId });
          }
        } else {
          await new Promise<void>((resolve) => {
            const timeout = window.setTimeout(() => {
              stripReadyResolverRef.current = null;
              resolve();
            }, 3000);
            stripReadyResolverRef.current = () => {
              window.clearTimeout(timeout);
              stripReadyResolverRef.current = null;
              resolve();
            };
          });
        }

        if (isStale()) return;

        let dlRes = await fetch("/api/rooms/couple/strip-url", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            code: roomCode,
            participantId,
            sessionId,
            action: "download",
          }),
        });

        if (!dlRes.ok && slot === 2) {
          await uploadStrip();
          if (isStale()) return;
          dlRes = await fetch("/api/rooms/couple/strip-url", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              code: roomCode,
              participantId,
              sessionId,
              action: "download",
            }),
          });
        }

        if (dlRes.ok && !isStale()) {
          const dlData = (await dlRes.json()) as CoupleStripDownloadResponse;
          setSignedDownloadUrl(dlData.downloadUrl);
          setStripFilename(dlData.filename);
          setUploadedStripToStorage(true);
        }
      } catch (err) {
        // Non-fatal: the composed strip is already visible & downloadable locally
        console.warn("[CoupleBooth] Background strip storage sync failed:", err);
      }
    },
    [roomCode, participantId, slot, sendEvent],
  );

  // Build and reveal the side-by-side strip with an explicit timeout and retryable error state.
  // Scoped strictly by `buildRunIdRef` (never cancelled by redundant state refreshes for the same session).
  const startStripReveal = useCallback(
    async (
      sessionId: string,
      filterId: PhotoFilterId,
      reveal: CoupleRevealUrls,
    ) => {
      const runId = ++buildRunIdRef.current;
      revealSessionIdRef.current = sessionId;

      const isStale = () => !mountedRef.current || buildRunIdRef.current !== runId;

      setIsBuildingStrip(true);
      setRevealError(null);
      setBoothError(null);

      try {
        const composedBlob = await withTimeout(
          composeVerticalStrip({
            slot1Urls: reveal.slot1Urls,
            slot2Urls: reveal.slot2Urls,
            roomCode,
            filterId,
            modeLabel: "TAKE TURNS",
          }),
          COUPLE_REVEAL_TIMEOUT_MS,
          "Revealing your strip took too long. Tap Retry to fetch fresh photo links and try again.",
        );

        if (isStale()) return;

        revokeStripUrl();
        const objectUrl = URL.createObjectURL(composedBlob);
        stripUrlRef.current = objectUrl;
        setStripBlob(composedBlob);
        setStripPreviewUrl(objectUrl);

        const filename = `duobooth-take-turns-${roomCode.toLowerCase()}.png`;
        setStripFilename(filename);

        try {
          const shareFile = new File([composedBlob], filename, {
            type: "image/png",
          });
          setCanWebShareFile(
            Boolean(
              typeof navigator !== "undefined" &&
                typeof navigator.canShare === "function" &&
                navigator.canShare({ files: [shareFile] }),
            ),
          );
        } catch {
          setCanWebShareFile(false);
        }

        // Reveal the finished strip immediately; upload to private Storage in the background
        setIsBuildingStrip(false);
        void persistStripInBackground(sessionId, composedBlob, runId);
      } catch (err) {
        if (isStale()) return;
        revealSessionIdRef.current = null;
        setIsBuildingStrip(false);
        setRevealError(
          err instanceof Error
            ? err.message
            : "Could not reveal the combined Take Turns strip. Tap Retry to try again.",
        );
      }
    },
    [roomCode, revokeStripUrl, persistStripInBackground],
  );

  // Fetch authoritative Couple session state from Postgres (used on load, reconnect, poll, and retry)
  const fetchCoupleState = useCallback(
    async (options?: { forceRevealRetry?: boolean; silent?: boolean }) => {
      if (fetchInFlightRef.current && !options?.forceRevealRetry) {
        return null;
      }
      fetchInFlightRef.current = true;

      try {
        const res = await withTimeout(
          fetch("/api/rooms/couple/state", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ code: roomCode, participantId }),
          }),
          15_000,
          "Loading Take Turns session timed out. Tap Retry to reconnect.",
        );

        if (!res.ok) {
          const errBody = (await res.json().catch(() => null)) as {
            message?: string;
          } | null;
          throw new Error(
            errBody?.message ?? "Could not load Take Turns session.",
          );
        }

        const data = (await res.json()) as CoupleStateResponse;
        if (!mountedRef.current) return null;

        // If a fresh session was started (e.g. partner clicked Retake), clear old strip preview
        if (
          revealSessionIdRef.current &&
          revealSessionIdRef.current !== data.session.id
        ) {
          clearStripArtifacts();
        }

        setCoupleState(data);
        setInitialLoadError(null);
        if (!options?.silent) {
          setBoothError(null);
        }

        // If all 8 shots are taken and we haven't started revealing this session yet (or retry was forced), start reveal
        if (
          data.session.status === "completed" &&
          data.reveal &&
          (options?.forceRevealRetry ||
            revealSessionIdRef.current !== data.session.id)
        ) {
          void startStripReveal(data.session.id, data.session.filter, data.reveal);
        }

        return data;
      } catch (err) {
        if (!mountedRef.current) return null;
        const message =
          err instanceof Error
            ? err.message
            : "Could not load Take Turns state.";
        if (!latestStateRef.current) {
          setInitialLoadError(message);
        } else if (options?.forceRevealRetry) {
          setRevealError(message);
          setIsBuildingStrip(false);
        } else if (!options?.silent) {
          setBoothError(message);
        }
        return null;
      } finally {
        fetchInFlightRef.current = false;
        if (mountedRef.current) {
          setIsLoadingState(false);
        }
      }
    },
    [roomCode, participantId, clearStripArtifacts, startStripReveal],
  );

  // 1. Hydrate immediately on mount (restores state after page refresh)
  useEffect(() => {
    void fetchCoupleState();
  }, [fetchCoupleState]);

  // 2. Refetch whenever Realtime reconnects or the tab returns to foreground / comes online
  useEffect(() => {
    const prev = prevChannelStatusRef.current;
    prevChannelStatusRef.current = channelStatus;
    if (channelStatus === "connected" && prev !== "connected") {
      void fetchCoupleState({ silent: true });
    }
  }, [channelStatus, fetchCoupleState]);

  useEffect(() => {
    const handleResume = () => {
      if (document.visibilityState === "visible") {
        void fetchCoupleState({ silent: true });
      }
    };
    window.addEventListener("online", handleResume);
    document.addEventListener("visibilitychange", handleResume);
    return () => {
      window.removeEventListener("online", handleResume);
      document.removeEventListener("visibilitychange", handleResume);
    };
  }, [fetchCoupleState]);

  // 3. Poll server state while waiting so we never rely on a single Realtime broadcast
  const pollingEnabled = shouldPollCoupleState({
    sessionStatus: coupleState?.session.status ?? null,
    currentTurnSlot: coupleState?.session.currentTurnSlot ?? null,
    callerSlot: slot,
    hasRevealUrls: Boolean(coupleState?.reveal),
    hasStripPreview: Boolean(stripPreviewUrl),
    isCapturing,
  });

  useEffect(() => {
    if (!pollingEnabled) return;
    const interval = window.setInterval(() => {
      void fetchCoupleState({ silent: true });
    }, COUPLE_POLL_INTERVAL_MS);
    return () => window.clearInterval(interval);
  }, [pollingEnabled, fetchCoupleState]);

  // 4. Listen for Realtime broadcasts for instant turn transitions & strip upload notifications
  useEffect(() => {
    const unsubState = subscribeEvent("couple_state_changed", (payload) => {
      const triggeredBy =
        typeof payload.triggeredBy === "string" ? payload.triggeredBy : null;
      const payloadSessionId =
        typeof payload.sessionId === "string" ? payload.sessionId : null;
      const payloadTakenCount =
        typeof payload.takenCount === "number" ? payload.takenCount : null;

      // Skip redundant self-echo when this tab already applied the exact same state update
      const current = latestStateRef.current;
      if (
        triggeredBy === participantId &&
        current &&
        payloadSessionId === current.session.id &&
        payloadTakenCount !== null &&
        payloadTakenCount <= current.session.takenCount
      ) {
        return;
      }

      void fetchCoupleState({ silent: true });
    });

    const unsubStripReady = subscribeEvent("couple_strip_ready", (payload) => {
      const sid = typeof payload.sessionId === "string" ? payload.sessionId : null;
      if (sid && revealSessionIdRef.current === sid) {
        stripReadyResolverRef.current?.();
      }
    });

    return () => {
      unsubState();
      unsubStripReady();
    };
  }, [subscribeEvent, fetchCoupleState, participantId]);

  // 5. Fallback trigger if state transitions to completed with reveal URLs directly (e.g. shot-complete)
  const completedSessionId =
    coupleState?.session.status === "completed" ? coupleState.session.id : null;
  const completedFilter = coupleState?.session.filter ?? "none";
  const completedReveal = coupleState?.reveal ?? null;

  useEffect(() => {
    if (
      !completedSessionId ||
      !completedReveal ||
      revealSessionIdRef.current === completedSessionId ||
      revealError
    ) {
      return;
    }
    void startStripReveal(completedSessionId, completedFilter, completedReveal);
  }, [
    completedSessionId,
    completedFilter,
    completedReveal,
    revealError,
    startStripReveal,
  ]);

  const handleRetryReveal = () => {
    setRevealError(null);
    setIsBuildingStrip(true);
    revealSessionIdRef.current = null;
    void fetchCoupleState({ forceRevealRetry: true });
  };

  const handleRetryInitialLoad = () => {
    setInitialLoadError(null);
    setIsLoadingState(true);
    void fetchCoupleState();
  };

  const handleSelectFilter = async (filterId: PhotoFilterId) => {
    if (!coupleState || coupleState.session.status !== "in_progress" || isCapturing) {
      return;
    }

    setIsUpdatingFilter(true);
    setBoothError(null);

    try {
      const res = await fetch("/api/rooms/couple/filter", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          code: roomCode,
          participantId,
          sessionId: coupleState.session.id,
          filter: filterId,
        }),
      });

      if (!res.ok) {
        await fetchCoupleState();
        return;
      }

      const updated = (await res.json()) as CoupleStateResponse;
      if (mountedRef.current) {
        setCoupleState(updated);
      }
      await sendEvent("couple_state_changed", {
        sessionId: updated.session.id,
        filter: filterId,
        triggeredBy: participantId,
      });
    } catch {
      setBoothError("Could not update filter. Please try again.");
    } finally {
      if (mountedRef.current) {
        setIsUpdatingFilter(false);
      }
    }
  };

  const executePoseSnap = useCallback(
    async (sessionId: string, poseIndex: number, filterId: PhotoFilterId) => {
      const videoEl = getVideoElement();
      if (!videoEl) {
        throw new Error("Camera preview is not active.");
      }

      // Trigger shutter flash
      setIsFlashing(true);
      flashTimerRef.current = window.setTimeout(() => {
        if (mountedRef.current) setIsFlashing(false);
      }, 220);

      setCaptureStage(`Saving Pose ${poseIndex} securely…`);
      const blob = await captureFilteredFrameBlob(videoEl, filterId, true);

      // 1. Server verifies it's strictly this user's turn before issuing Signed Upload URL
      const urlRes = await fetch("/api/rooms/couple/shot-upload-url", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          code: roomCode,
          participantId,
          sessionId,
          poseIndex,
        }),
      });

      if (!urlRes.ok) {
        const errBody = (await urlRes.json().catch(() => null)) as {
          message?: string;
        } | null;
        await fetchCoupleState();
        throw new Error(
          errBody?.message ?? "Could not authorize upload for this turn.",
        );
      }

      const signed = (await urlRes.json()) as CoupleUploadUrlResponse;

      // 2. Upload directly to private Supabase Storage via Signed Upload URL
      const supabase = getSupabaseBrowserClient();
      const { error: uploadErr } = await supabase.storage
        .from(signed.bucket)
        .uploadToSignedUrl(signed.path, signed.token, blob, {
          contentType: "image/png",
        });

      if (uploadErr) {
        throw new Error(`Upload failed: ${uploadErr.message}`);
      }

      // 3. Commit shot atomically in Postgres to advance turn (or unlock reveal at 8/8!)
      const completeRes = await fetch("/api/rooms/couple/shot-complete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          code: roomCode,
          participantId,
          sessionId,
          poseIndex,
        }),
      });

      if (!completeRes.ok) {
        const errBody = (await completeRes.json().catch(() => null)) as {
          message?: string;
        } | null;
        await fetchCoupleState();
        throw new Error(
          errBody?.message ?? "Could not record shot on the server.",
        );
      }

      const updatedState = (await completeRes.json()) as CoupleStateResponse;
      if (mountedRef.current) {
        setCoupleState(updatedState);
      }

      // Notify partner so their turn activates immediately (or reveal triggers on 8/8)
      await sendEvent("couple_state_changed", {
        sessionId: updatedState.session.id,
        takenCount: updatedState.session.takenCount,
        triggeredBy: participantId,
      });
    },
    [getVideoElement, roomCode, participantId, fetchCoupleState, sendEvent],
  );

  const handleSnapTurn = () => {
    if (
      !coupleState ||
      coupleState.session.status !== "in_progress" ||
      coupleState.session.currentTurnSlot !== slot ||
      cameraStatus !== "ready" ||
      isCapturing
    ) {
      return;
    }

    const sessionId = coupleState.session.id;
    const poseIndex = coupleState.session.currentPose;
    const filterId = coupleState.session.filter;

    setBoothError(null);
    setIsCapturing(true);
    setCaptureStage(`Pose ${poseIndex} of ${COUPLE_TOTAL_POSES}`);

    const COUNTDOWN_MS = 3000;
    const startPerf = performance.now();
    let snapped = false;

    const tick = () => {
      if (!mountedRef.current) return;
      const elapsed = performance.now() - startPerf;
      const remaining = COUNTDOWN_MS - elapsed;

      if (remaining <= 0) {
        if (!snapped) {
          snapped = true;
          setCountdownValue(null);
          void executePoseSnap(sessionId, poseIndex, filterId)
            .catch((err) => {
              if (mountedRef.current) {
                setBoothError(
                  err instanceof Error
                    ? err.message
                    : "Could not capture this pose.",
                );
              }
            })
            .finally(() => {
              if (mountedRef.current) {
                setIsCapturing(false);
                setCaptureStage(null);
              }
            });
        }
        return;
      }

      setCountdownValue(Math.ceil(remaining / 1000));
      rafRef.current = window.requestAnimationFrame(tick);
    };

    setCountdownValue(3);
    rafRef.current = window.requestAnimationFrame(tick);
  };

  const handleResetSession = async () => {
    setIsResetting(true);
    setBoothError(null);
    clearCountdown();

    try {
      const currentFilter = coupleState?.session.filter ?? "none";
      const res = await fetch("/api/rooms/couple/reset", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          code: roomCode,
          participantId,
          filter: currentFilter,
        }),
      });

      if (!res.ok) {
        const errBody = (await res.json().catch(() => null)) as {
          message?: string;
        } | null;
        throw new Error(errBody?.message ?? "Could not start a new shoot.");
      }

      const fresh = (await res.json()) as CoupleStateResponse;
      if (!mountedRef.current) return;

      clearStripArtifacts();
      setCoupleState(fresh);

      await sendEvent("couple_state_changed", {
        sessionId: fresh.session.id,
        takenCount: 0,
        reset: true,
        triggeredBy: participantId,
      });
    } catch (err) {
      if (mountedRef.current) {
        setBoothError(
          err instanceof Error ? err.message : "Could not reset Take Turns.",
        );
      }
    } finally {
      if (mountedRef.current) {
        setIsResetting(false);
      }
    }
  };

  const handleDownloadPng = () => {
    const href = stripPreviewUrl ?? signedDownloadUrl;
    if (!href) return;
    const link = document.createElement("a");
    link.href = href;
    link.download = stripFilename;
    link.rel = "noopener";
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  };

  const handleShareStrip = async () => {
    if (!stripBlob) return;
    try {
      const file = new File([stripBlob], stripFilename, { type: "image/png" });
      await navigator.share({
        title: "Duo Booth — Take Turns Strip",
        files: [file],
      });
    } catch {
      // User dismissed share sheet
    }
  };

  const session = coupleState?.session ?? null;
  const activeFilter: PhotoFilterId = session?.filter ?? "none";
  const activeFilterDef = getPhotoFilter(activeFilter);
  const isCompleted = session?.status === "completed";
  const isMyTurn =
    Boolean(session) &&
    !isCompleted &&
    session?.currentTurnSlot === slot;
  const partnerSlot: RoomSlot = slot === 1 ? 2 : 1;
  const partnerTakenSet = new Set(coupleState?.partnerTakenPoses ?? []);

  return (
    <section
      aria-labelledby="couple-booth-heading"
      className="rounded-3xl border border-[#e8dfd5] bg-white p-4 shadow-[0_18px_48px_-22px_rgba(28,25,23,0.18)] sm:p-8"
    >
      {/* Top Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#f0e9e0] pb-4">
        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            onClick={onBackToModes}
            disabled={isCapturing || isBuildingStrip}
            className="inline-flex min-h-[44px] touch-manipulation items-center gap-1.5 rounded-xl border border-[#e8dfd5] bg-[#faf6f0] px-3.5 py-2 text-xs font-semibold text-[#1c1917] transition hover:border-[#d4c7b9] hover:bg-[#f2ebe2] disabled:opacity-40 sm:min-h-[38px]"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            Change mode
          </button>

          <div>
            <h2
              id="couple-booth-heading"
              className="font-display text-2xl leading-none text-[#23191e] sm:text-3xl"
            >
              Take Turns
            </h2>
            <p className="mt-1 text-xs text-[#6e5a63]">
              4 poses taking turns · Secret until all 8 photos are taken
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <span className="inline-flex items-center gap-1.5 rounded-full bg-[#fdf1f2] px-3 py-1.5 font-mono text-xs font-semibold text-[#c94a57]">
            <Heart className="h-3.5 w-3.5 fill-[#c94a57]" />
            {session ? `${session.takenCount}/${COUPLE_TOTAL_SHOTS}` : "…"}
          </span>
        </div>
      </div>

      {/* Error banner */}
      {boothError && (
        <div
          role="alert"
          className="mt-4 flex items-start gap-2.5 rounded-2xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-900"
        >
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-600" />
          <div className="flex-1">
            <p className="font-semibold">Take Turns notice</p>
            <p className="mt-0.5 text-xs text-rose-800">{boothError}</p>
          </div>
          <button
            type="button"
            onClick={() => setBoothError(null)}
            aria-label="Dismiss error"
            className="flex min-h-[44px] min-w-[44px] -m-2 touch-manipulation items-center justify-center rounded-xl text-rose-700 hover:bg-rose-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {/* Initial loading / error state */}
      {!session ? (
        initialLoadError ? (
          <div
            role="alert"
            className="mt-6 flex flex-col items-center justify-center rounded-3xl border border-rose-200 bg-rose-50/70 px-6 py-12 text-center"
          >
            <AlertCircle className="h-8 w-8 text-rose-600" />
            <h3 className="font-display mt-3 text-2xl text-[#23191e]">
              Couldn&apos;t load your Take Turns session
            </h3>
            <p className="mt-1.5 max-w-md text-sm text-rose-900">
              {initialLoadError}
            </p>
            <button
              type="button"
              onClick={handleRetryInitialLoad}
              className="mt-5 inline-flex min-h-[48px] touch-manipulation items-center gap-2 rounded-2xl bg-[#1c1917] px-5 py-3 text-sm font-semibold text-white transition hover:bg-[#332e2b]"
            >
              <RefreshCw className="h-4 w-4" />
              Retry
            </button>
          </div>
        ) : (
          <div className="flex flex-col items-center justify-center py-16 text-center">
            <Loader2 className="h-8 w-8 animate-spin text-[#c94a57]" />
            <p className="mt-3 text-sm font-medium text-[#1c1917]">
              {isLoadingState
                ? "Loading your Take Turns session…"
                : "Syncing Take Turns session…"}
            </p>
          </div>
        )
      ) : isCompleted ? (
        /* REVEAL VIEW (ALL 8 SHOTS TAKEN) */
        <div className="mt-6">
          {revealError ? (
            <div
              role="alert"
              className="flex flex-col items-center justify-center rounded-3xl border border-rose-200 bg-rose-50/70 px-6 py-12 text-center"
            >
              <AlertCircle className="h-9 w-9 text-rose-600" />
              <h3 className="font-display mt-3 text-3xl text-[#1c1917]">
                Couldn&apos;t load your strip yet
              </h3>
              <p className="mt-2 max-w-md text-sm text-rose-900">
                {revealError}
              </p>
              <button
                type="button"
                onClick={handleRetryReveal}
                className="mt-5 inline-flex min-h-[48px] touch-manipulation items-center gap-2 rounded-2xl bg-[#c94a57] px-6 py-3 text-sm font-semibold text-white shadow-sm transition hover:bg-[#b53e4b]"
              >
                <RefreshCw className="h-4 w-4" />
                Retry reveal
              </button>
            </div>
          ) : isBuildingStrip || !stripPreviewUrl ? (
            <div className="flex flex-col items-center justify-center rounded-3xl border border-[#f0d5d9] bg-[#fdf4f5] px-6 py-16 text-center">
              <Loader2 className="h-9 w-9 animate-spin text-[#c94a57]" />
              <h3 className="font-display mt-4 text-3xl text-[#1c1917]">
                All 8 poses complete — revealing your strip!
              </h3>
              <p className="mt-2 max-w-md text-sm text-[#6b625b]">
                Unlocking both halves from private storage and combining them
                side by side…
              </p>
              <button
                type="button"
                onClick={handleRetryReveal}
                className="mt-6 inline-flex min-h-[44px] touch-manipulation items-center gap-1.5 rounded-xl border border-[#e5ccd0] bg-white px-4 py-2 text-xs font-semibold text-[#6b625b] transition hover:bg-[#faf6f0] hover:text-[#1c1917]"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                Refresh reveal
              </button>
            </div>
          ) : (
            <div className="grid grid-cols-1 items-start gap-8 lg:grid-cols-[minmax(0,360px)_1fr]">
              {/* Combined Side-by-Side Couple Strip */}
              <div className="mx-auto w-full max-w-[340px] rounded-2xl border border-[#f0d5d9] bg-[#fdf4f5] p-3 shadow-md">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={stripPreviewUrl}
                  alt={`Revealed Take Turns photobooth strip for room ${roomCode}`}
                  className="w-full rounded-xl shadow-sm"
                />
              </div>

              {/* Reveal details & actions */}
              <div className="space-y-6">
                <div>
                  <span className="inline-flex items-center gap-1.5 rounded-full bg-[#fdf1f2] px-3 py-1 text-xs font-semibold text-[#c94a57]">
                    <Sparkles className="h-3.5 w-3.5" />
                    The Big Reveal · 8/8 poses unlocked
                  </span>
                  <h3 className="font-display mt-3 text-3xl text-[#1c1917] sm:text-4xl">
                    Together side by side!
                  </h3>
                  <p className="mt-2 text-sm leading-relaxed text-[#6b625b]">
                    Every pose was kept hidden until all 8 turns finished. Left
                    half is{" "}
                    <strong className="text-[#1c1917]">User A</strong> and right
                    half is <strong className="text-[#1c1917]">User B</strong>.
                  </p>
                </div>

                {uploadedStripToStorage && (
                  <div className="flex items-center gap-2.5 rounded-2xl border border-[#ece3d9] bg-[#faf6f0] px-4 py-3 text-xs text-[#6b625b]">
                    <Lock className="h-4 w-4 shrink-0 text-emerald-700" />
                    <span>
                      Saved privately in Supabase Storage via signed URLs.
                    </span>
                  </div>
                )}

                <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap">
                  <button
                    type="button"
                    onClick={handleDownloadPng}
                    className="inline-flex min-h-[50px] w-full touch-manipulation items-center justify-center gap-2 rounded-2xl bg-[#1c1917] px-5 py-3.5 text-base font-semibold text-white shadow-sm transition hover:bg-[#332e2b] sm:w-auto sm:text-sm"
                  >
                    <Download className="h-4 w-4" />
                    Download PNG
                  </button>

                  {canWebShareFile && (
                    <button
                      type="button"
                      onClick={handleShareStrip}
                      className="inline-flex min-h-[50px] w-full touch-manipulation items-center justify-center gap-2 rounded-2xl bg-[#c94a57] px-5 py-3.5 text-base font-semibold text-white shadow-sm transition hover:bg-[#b53e4b] sm:w-auto sm:text-sm"
                    >
                      <Share className="h-4 w-4" />
                      Save / Share Photo
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={() => void handleResetSession()}
                    disabled={isResetting}
                    className="inline-flex min-h-[50px] w-full touch-manipulation items-center justify-center gap-2 rounded-2xl border border-[#e2d7ca] bg-white px-5 py-3.5 text-base font-semibold text-[#1c1917] transition hover:border-[#cbbdb0] hover:bg-[#faf6f0] disabled:opacity-50 sm:w-auto sm:text-sm"
                  >
                    {isResetting ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <RotateCcw className="h-4 w-4" />
                    )}
                    Take another strip
                  </button>
                </div>

                <p className="text-xs leading-relaxed text-[#8a7f76]">
                  On iPhone, you can also press and hold the strip image to Save
                  to Photos. Refreshing the page keeps your revealed strip right
                  here.
                </p>
              </div>
            </div>
          )}
        </div>
      ) : (
        /* TURN-BY-TURN CAPTURE VIEW */
        <div className="mt-5 space-y-5">
          {/* Prominent Turn Banner */}
          <div
            role="status"
            aria-live="polite"
            className={`flex flex-col gap-2 rounded-2xl border px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between ${
              isMyTurn
                ? "border-[#f0c7cd] bg-[#fdf1f2] text-[#1c1917]"
                : "border-[#e8dfd5] bg-[#faf6f0] text-[#1c1917]"
            }`}
          >
            <div className="flex items-center gap-3">
              <span
                className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl ${
                  isMyTurn
                    ? "bg-[#c94a57] text-white"
                    : "bg-[#1c1917] text-white"
                }`}
              >
                {isMyTurn ? (
                  <Camera className="h-4 w-4" />
                ) : (
                  <Loader2 className="h-4 w-4 animate-spin" />
                )}
              </span>
              <div>
                <p className="text-sm font-bold">
                  {isMyTurn
                    ? `Your turn — Pose ${session.currentPose} of ${COUPLE_TOTAL_POSES}`
                    : `${slotDisplayName(session.currentTurnSlot ?? 1)}'s turn — Pose ${session.currentPose} of ${COUPLE_TOTAL_POSES}`}
                </p>
                <p className="text-xs text-[#6b625b]">
                  {isMyTurn
                    ? `You are ${slotDisplayName(slot)}. Strike your pose — your friend won't see it until all 8 shots are done.`
                    : `Waiting for your friend (${slotDisplayName(partnerSlot)}) to snap Pose ${session.currentPose}. Their photo stays hidden until 8/8.`}
                </p>
              </div>
            </div>

            <span className="inline-flex w-fit items-center gap-1.5 rounded-full bg-white px-3 py-1 text-xs font-semibold text-[#6e5a63] shadow-2xs">
              <EyeOff className="h-3.5 w-3.5 text-[#d94c70]" />
              Friend&apos;s shots hidden
            </span>
          </div>

          <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,400px)_1fr]">
            {/* Left column: Portrait Camera Preview */}
            <div className="mx-auto w-full max-w-[400px]">
              <div className="relative isolate aspect-[3/4] w-full overflow-hidden rounded-3xl border-2 border-[#e8dfd5] bg-[#1c1917] shadow-inner">
                {cameraStatus === "error" && cameraError ? (
                  <div className="flex h-full flex-col items-center justify-center p-6 text-center text-white">
                    <div className="flex h-14 w-14 items-center justify-center rounded-2xl bg-rose-500/20 text-rose-300">
                      <CameraOff className="h-7 w-7" />
                    </div>
                    <h3 className="mt-4 text-lg font-bold">
                      {cameraError.title}
                    </h3>
                    <p className="mt-2 max-w-xs text-xs leading-relaxed text-stone-300">
                      {cameraError.description}
                    </p>
                    <button
                      type="button"
                      onClick={() => void startCamera()}
                      className="mt-5 inline-flex min-h-[44px] touch-manipulation items-center gap-2 rounded-xl bg-white px-5 py-2.5 text-sm font-semibold text-[#1c1917] transition hover:bg-stone-100"
                    >
                      <RefreshCw className="h-4 w-4" />
                      Try again
                    </button>
                  </div>
                ) : (
                  <>
                    <video
                      ref={videoRef}
                      autoPlay
                      playsInline
                      muted
                      className="h-full w-full object-cover"
                      style={{
                        transform: "scaleX(-1)",
                        filter: activeFilterDef.cssFilter,
                        WebkitFilter: activeFilterDef.cssFilter,
                      }}
                    />

                    {activeFilterDef.previewOverlay && (
                      <div
                        aria-hidden="true"
                        className="pointer-events-none absolute inset-0"
                        style={{ background: activeFilterDef.previewOverlay }}
                      />
                    )}

                    {cameraStatus !== "ready" && (
                      <div className="absolute inset-0 flex flex-col items-center justify-center bg-[#1c1917]/80 px-6 text-center text-white backdrop-blur-xs">
                        <Loader2 className="h-7 w-7 animate-spin text-white/90" />
                        <p className="mt-3 text-sm font-medium">
                          Starting your camera…
                        </p>
                      </div>
                    )}

                    {/* Top badges */}
                    {cameraStatus === "ready" && (
                      <div className="pointer-events-none absolute inset-x-3 top-3 flex items-center justify-between gap-2">
                        <span className="rounded-full bg-black/55 px-3 py-1 font-mono text-[11px] font-semibold text-white backdrop-blur-xs">
                          {slot === 1 ? "USER A · LEFT" : "USER B · RIGHT"}
                        </span>
                        <span
                          className={`rounded-full px-3 py-1 font-mono text-[11px] font-semibold text-white backdrop-blur-xs ${
                            isMyTurn ? "bg-[#c94a57]" : "bg-black/55"
                          }`}
                        >
                          {isMyTurn ? "YOUR TURN" : "WAITING"}
                        </span>
                      </div>
                    )}

                    {/* Countdown overlay */}
                    {countdownValue !== null && (
                      <div
                        aria-live="assertive"
                        className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center bg-black/25"
                      >
                        <span className="font-display text-8xl font-bold text-white drop-shadow-[0_6px_24px_rgba(0,0,0,0.65)] sm:text-9xl">
                          {countdownValue}
                        </span>
                        {captureStage && (
                          <span className="mt-3 rounded-full bg-black/55 px-3.5 py-1 text-xs font-semibold text-white">
                            {captureStage}
                          </span>
                        )}
                      </div>
                    )}

                    {/* Saving overlay after countdown hits 0 */}
                    {isCapturing && countdownValue === null && !isFlashing && (
                      <div className="absolute inset-0 flex flex-col items-center justify-center bg-[#1c1917]/75 px-6 text-center text-white backdrop-blur-xs">
                        <Loader2 className="h-7 w-7 animate-spin text-[#f2a3ac]" />
                        <p className="mt-3 text-sm font-semibold">
                          {captureStage ?? "Uploading securely…"}
                        </p>
                      </div>
                    )}

                    {/* Shutter flash */}
                    {isFlashing && (
                      <div
                        aria-hidden="true"
                        className="pointer-events-none absolute inset-0 bg-white"
                      />
                    )}
                  </>
                )}
              </div>

              {/* Primary Snap Button right below viewfinder for thumb reach */}
              <div className="mt-4">
                <button
                  type="button"
                  onClick={handleSnapTurn}
                  disabled={!isMyTurn || cameraStatus !== "ready" || isCapturing}
                  className="inline-flex min-h-[52px] w-full touch-manipulation items-center justify-center gap-2 rounded-2xl bg-[#c94a57] px-5 py-3.5 text-base font-semibold text-white shadow-sm transition hover:bg-[#b53e4b] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#c94a57] disabled:cursor-not-allowed disabled:bg-[#d5cbc0] disabled:text-[#7c736b] sm:text-sm"
                >
                  {isCapturing ? (
                    <>
                      <Loader2 className="h-4 w-4 animate-spin" />
                      {countdownValue !== null
                        ? `Snapping Pose ${session.currentPose} in ${countdownValue}…`
                        : "Saving pose…"}
                    </>
                  ) : isMyTurn ? (
                    <>
                      <Camera className="h-4 w-4" />
                      Snap Pose {session.currentPose} (3s countdown)
                    </>
                  ) : (
                    <>
                      <Lock className="h-4 w-4" />
                      Waiting for {slotDisplayName(partnerSlot)}…
                    </>
                  )}
                </button>
              </div>
            </div>

            {/* Right column: 4-Pose Turn Progress Board + Filter Picker */}
            <div className="flex flex-col justify-between gap-6">
              {/* 4-Pose Hidden-Until-Reveal Progress Board */}
              <div>
                <div className="flex items-center justify-between">
                  <h3 className="text-xs font-semibold uppercase tracking-[0.14em] text-[#6b625b]">
                    Strip progress (User A → User B)
                  </h3>
                  <span className="font-mono text-xs font-semibold text-[#1c1917]">
                    {session.takenCount}/{COUPLE_TOTAL_SHOTS} shots
                  </span>
                </div>

                <div className="mt-3 grid grid-cols-2 gap-2.5 sm:grid-cols-2">
                  {[1, 2, 3, 4].map((poseNum) => {
                    const renderHalf = (halfSlot: RoomSlot) => {
                      const isSelfHalf = halfSlot === slot;
                      const ownUrl = isSelfHalf
                        ? coupleState?.ownPhotoUrls[poseNum]
                        : undefined;
                      const partnerTaken =
                        !isSelfHalf && partnerTakenSet.has(poseNum);
                      const isActiveTurn =
                        !isCompleted &&
                        session.currentPose === poseNum &&
                        session.currentTurnSlot === halfSlot;

                      return (
                        <div
                          key={halfSlot}
                          className={`relative aspect-[3/4] overflow-hidden rounded-xl border transition ${
                            isActiveTurn
                              ? "border-2 border-[#c94a57] bg-[#fdf1f2]"
                              : ownUrl || partnerTaken
                                ? "border-[#dfd5c9] bg-[#faf6f0]"
                                : "border-dashed border-[#dfd5c9] bg-[#fcfaf7]"
                          }`}
                        >
                          {ownUrl ? (
                            // eslint-disable-next-line @next/next/no-img-element
                            <img
                              src={ownUrl}
                              alt={`Your Pose ${poseNum}`}
                              className="h-full w-full object-cover"
                            />
                          ) : partnerTaken ? (
                            <div className="flex h-full flex-col items-center justify-center bg-[#231f1e] p-2 text-center text-white">
                              <Lock className="h-4 w-4 text-[#f2a3ac]" />
                              <span className="mt-1 text-[10px] font-semibold leading-tight text-stone-200">
                                Hidden
                              </span>
                            </div>
                          ) : (
                            <div className="flex h-full flex-col items-center justify-center p-2 text-center">
                              <span
                                className={`font-mono text-[10px] font-semibold ${
                                  isActiveTurn
                                    ? "text-[#c94a57]"
                                    : "text-[#9a8f85]"
                                }`}
                              >
                                {halfSlot === 1 ? "A" : "B"}
                              </span>
                              {isActiveTurn && (
                                <span className="mt-0.5 text-[10px] font-medium text-[#c94a57]">
                                  Now
                                </span>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    };

                    return (
                      <div
                        key={poseNum}
                        className="rounded-2xl border border-[#ece3d9] bg-[#faf6f0] p-2.5"
                      >
                        <div className="mb-2 flex items-center justify-between text-[11px] font-semibold text-[#6b625b]">
                          <span>Pose {poseNum}</span>
                          <span className="font-mono text-[10px]">A · B</span>
                        </div>
                        <div className="grid grid-cols-2 gap-1.5">
                          {renderHalf(1)}
                          {renderHalf(2)}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>

              {/* Filter selector (persisted on server so refresh restores it) */}
              <div>
                <div className="flex items-center justify-between">
                  <h3 className="text-xs font-semibold uppercase tracking-[0.14em] text-[#6b625b]">
                    Strip filter
                  </h3>
                  <span className="text-xs text-[#8a7f76]">
                    Synced &amp; saved on refresh
                  </span>
                </div>

                <div className="mt-2.5 grid grid-cols-2 gap-2 sm:grid-cols-3">
                  {PHOTO_FILTERS.map((filter) => {
                    const active = activeFilter === filter.id;
                    return (
                      <button
                        key={filter.id}
                        type="button"
                        onClick={() => void handleSelectFilter(filter.id)}
                        disabled={isCapturing || isUpdatingFilter}
                        aria-pressed={active}
                        className={`flex min-h-[60px] touch-manipulation flex-col items-start justify-center rounded-2xl border p-2.5 text-left transition ${
                          active
                            ? "border-[#1c1917] bg-[#faf6f0] shadow-xs"
                            : "border-[#e8dfd5] bg-white hover:border-[#cbbdb0] hover:bg-[#fcfaf7]"
                        } disabled:cursor-not-allowed disabled:opacity-55`}
                      >
                        <div className="flex w-full items-center justify-between">
                          <span
                            aria-hidden="true"
                            className="h-4 w-4 rounded-full border border-black/10"
                            style={{ background: filter.swatch }}
                          />
                          {active && (
                            <Check className="h-3.5 w-3.5 text-[#1c1917]" />
                          )}
                        </div>
                        <span className="mt-1.5 text-xs font-semibold text-[#1c1917]">
                          {filter.label}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
