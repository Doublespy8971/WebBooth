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
import type { BroadcastHandler } from "@/hooks/useRoomPresence";
import {
  COUPLE_TOTAL_POSES,
  COUPLE_TOTAL_SHOTS,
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
  const [isUpdatingFilter, setIsUpdatingFilter] = useState(false);
  const [isResetting, setIsResetting] = useState(false);

  const [countdownValue, setCountdownValue] = useState<number | null>(null);
  const [isCapturing, setIsCapturing] = useState(false);
  const [isFlashing, setIsFlashing] = useState(false);
  const [captureStage, setCaptureStage] = useState<string | null>(null);

  const [isBuildingStrip, setIsBuildingStrip] = useState(false);
  const [stripPreviewUrl, setStripPreviewUrl] = useState<string | null>(null);
  const [stripBlob, setStripBlob] = useState<Blob | null>(null);
  const [signedDownloadUrl, setSignedDownloadUrl] = useState<string | null>(
    null,
  );
  const [stripFilename, setStripFilename] = useState(
    `webbooth-couple-${roomCode.toLowerCase()}.png`,
  );
  const [uploadedStripToStorage, setUploadedStripToStorage] = useState(false);
  const [canWebShareFile, setCanWebShareFile] = useState(false);

  const [boothError, setBoothError] = useState<string | null>(null);

  const rafRef = useRef<number | null>(null);
  const flashTimerRef = useRef<number | null>(null);
  const stripUrlRef = useRef<string | null>(null);
  const builtSessionIdRef = useRef<string | null>(null);
  const stripReadyResolverRef = useRef<(() => void) | null>(null);
  const mountedRef = useRef(true);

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

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearCountdown();
      revokeStripUrl();
      void onCameraReadyChange(false);
    };
  }, [clearCountdown, revokeStripUrl, onCameraReadyChange]);

  useEffect(() => {
    void onCameraReadyChange(cameraStatus === "ready");
  }, [cameraStatus, onCameraReadyChange]);

  // Fetch authoritative Couple session state from Postgres (also restores after page refresh)
  const fetchCoupleState = useCallback(async () => {
    try {
      const res = await fetch("/api/rooms/couple/state", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: roomCode, participantId }),
      });

      if (!res.ok) {
        const errBody = (await res.json().catch(() => null)) as {
          message?: string;
        } | null;
        throw new Error(
          errBody?.message ?? "Could not load Couple mode session.",
        );
      }

      const data = (await res.json()) as CoupleStateResponse;
      if (!mountedRef.current) return;

      setCoupleState(data);
      setBoothError(null);

      // If a fresh session was started (e.g. partner clicked Retake), clear old strip preview
      if (
        builtSessionIdRef.current &&
        builtSessionIdRef.current !== data.session.id
      ) {
        builtSessionIdRef.current = null;
        revokeStripUrl();
        setStripPreviewUrl(null);
        setStripBlob(null);
        setSignedDownloadUrl(null);
        setUploadedStripToStorage(false);
        setIsBuildingStrip(false);
      }
    } catch (err) {
      if (!mountedRef.current) return;
      setBoothError(
        err instanceof Error
          ? err.message
          : "Could not load Couple mode state.",
      );
    } finally {
      if (mountedRef.current) {
        setIsLoadingState(false);
      }
    }
  }, [roomCode, participantId, revokeStripUrl]);

  // Hydrate immediately on mount (restores state seamlessly after page refresh)
  useEffect(() => {
    void fetchCoupleState();
  }, [fetchCoupleState]);

  // Listen for partner turn updates, filter updates, resets, and strip readiness
  useEffect(() => {
    const unsubState = subscribeEvent("couple_state_changed", () => {
      void fetchCoupleState();
    });

    const unsubStripReady = subscribeEvent("couple_strip_ready", (payload) => {
      const sid = typeof payload.sessionId === "string" ? payload.sessionId : null;
      if (sid && builtSessionIdRef.current === sid) {
        stripReadyResolverRef.current?.();
      }
    });

    return () => {
      unsubState();
      unsubStripReady();
    };
  }, [subscribeEvent, fetchCoupleState]);

  // Once all 8 shots are taken and the server unlocks reveal URLs, build & reveal the side-by-side strip
  useEffect(() => {
    const session = coupleState?.session;
    const reveal = coupleState?.reveal;

    if (
      !session ||
      session.status !== "completed" ||
      !reveal ||
      builtSessionIdRef.current === session.id
    ) {
      return;
    }

    builtSessionIdRef.current = session.id;
    let cancelled = false;

    const buildAndPersistStrip = async () => {
      setIsBuildingStrip(true);
      setBoothError(null);

      try {
        const composedBlob = await composeVerticalStrip({
          slot1Urls: reveal.slot1Urls,
          slot2Urls: reveal.slot2Urls,
          roomCode,
          filterId: session.filter,
          modeLabel: "COUPLE",
        });

        if (cancelled || !mountedRef.current) return;

        revokeStripUrl();
        const objectUrl = URL.createObjectURL(composedBlob);
        stripUrlRef.current = objectUrl;
        setStripBlob(composedBlob);
        setStripPreviewUrl(objectUrl);

        const filename = `webbooth-couple-${roomCode.toLowerCase()}.png`;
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

        // Upload final combined strip to private Supabase Storage via server-issued Signed URL
        const uploadStrip = async () => {
          const signRes = await fetch("/api/rooms/couple/strip-url", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              code: roomCode,
              participantId,
              sessionId: session.id,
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

        if (slot === 1) {
          const ok = await uploadStrip();
          if (ok) {
            await sendEvent("couple_strip_ready", { sessionId: session.id });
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

        if (cancelled || !mountedRef.current) return;

        let dlRes = await fetch("/api/rooms/couple/strip-url", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            code: roomCode,
            participantId,
            sessionId: session.id,
            action: "download",
          }),
        });

        if (!dlRes.ok && slot === 2) {
          await uploadStrip();
          if (cancelled || !mountedRef.current) return;
          dlRes = await fetch("/api/rooms/couple/strip-url", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              code: roomCode,
              participantId,
              sessionId: session.id,
              action: "download",
            }),
          });
        }

        if (dlRes.ok && !cancelled && mountedRef.current) {
          const dlData = (await dlRes.json()) as CoupleStripDownloadResponse;
          setSignedDownloadUrl(dlData.downloadUrl);
          setStripFilename(dlData.filename);
          setUploadedStripToStorage(true);
        }
      } catch (err) {
        if (!cancelled && mountedRef.current) {
          builtSessionIdRef.current = null;
          setBoothError(
            err instanceof Error
              ? err.message
              : "Could not reveal the combined Couple strip.",
          );
        }
      } finally {
        if (!cancelled && mountedRef.current) {
          setIsBuildingStrip(false);
        }
      }
    };

    void buildAndPersistStrip();

    return () => {
      cancelled = true;
    };
  }, [coupleState, roomCode, participantId, slot, revokeStripUrl, sendEvent]);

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

      builtSessionIdRef.current = null;
      revokeStripUrl();
      setStripPreviewUrl(null);
      setStripBlob(null);
      setSignedDownloadUrl(null);
      setUploadedStripToStorage(false);
      setIsBuildingStrip(false);
      setCoupleState(fresh);

      await sendEvent("couple_state_changed", {
        sessionId: fresh.session.id,
        reset: true,
      });
    } catch (err) {
      if (mountedRef.current) {
        setBoothError(
          err instanceof Error ? err.message : "Could not reset Couple mode.",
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
        title: "WebBooth Couple Strip",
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
              className="font-display text-2xl leading-none text-[#1c1917] sm:text-3xl"
            >
              Couple Mode
            </h2>
            <p className="mt-1 text-xs text-[#6b625b]">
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
            <p className="font-semibold">Couple mode notice</p>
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

      {/* Initial loading state */}
      {isLoadingState && !session ? (
        <div className="flex flex-col items-center justify-center py-16 text-center">
          <Loader2 className="h-8 w-8 animate-spin text-[#c94a57]" />
          <p className="mt-3 text-sm font-medium text-[#1c1917]">
            Loading your Couple session…
          </p>
        </div>
      ) : isCompleted ? (
        /* REVEAL VIEW (ALL 8 SHOTS TAKEN) */
        <div className="mt-6">
          {isBuildingStrip || !stripPreviewUrl ? (
            <div className="flex flex-col items-center justify-center rounded-3xl border border-[#f0d5d9] bg-[#fdf4f5] px-6 py-16 text-center">
              <Loader2 className="h-9 w-9 animate-spin text-[#c94a57]" />
              <h3 className="font-display mt-4 text-3xl text-[#1c1917]">
                All 8 poses complete — revealing your strip!
              </h3>
              <p className="mt-2 max-w-md text-sm text-[#6b625b]">
                Unlocking both halves from private storage and combining them
                side by side…
              </p>
            </div>
          ) : (
            <div className="grid grid-cols-1 items-start gap-8 lg:grid-cols-[minmax(0,360px)_1fr]">
              {/* Combined Side-by-Side Couple Strip */}
              <div className="mx-auto w-full max-w-[340px] rounded-2xl border border-[#f0d5d9] bg-[#fdf4f5] p-3 shadow-md">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={stripPreviewUrl}
                  alt={`Revealed Couple photobooth strip for room ${roomCode}`}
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
                    Take another Couple strip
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
                    ? `Your turn — Pose ${session?.currentPose ?? 1} of ${COUPLE_TOTAL_POSES}`
                    : `${slotDisplayName(session?.currentTurnSlot ?? 1)}'s turn — Pose ${session?.currentPose ?? 1} of ${COUPLE_TOTAL_POSES}`}
                </p>
                <p className="text-xs text-[#6b625b]">
                  {isMyTurn
                    ? `You are ${slotDisplayName(slot)}. Strike your pose — your partner won't see it until all 8 shots are done.`
                    : `Waiting for your partner (${slotDisplayName(partnerSlot)}) to snap Pose ${session?.currentPose ?? 1}. Their photo stays hidden until 8/8.`}
                </p>
              </div>
            </div>

            <span className="inline-flex w-fit items-center gap-1.5 rounded-full bg-white px-3 py-1 text-xs font-semibold text-[#6b625b] shadow-2xs">
              <EyeOff className="h-3.5 w-3.5 text-[#c94a57]" />
              Partner&apos;s shots hidden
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
                        ? `Snapping Pose ${session?.currentPose ?? 1} in ${countdownValue}…`
                        : "Saving pose…"}
                    </>
                  ) : isMyTurn ? (
                    <>
                      <Camera className="h-4 w-4" />
                      Snap Pose {session?.currentPose ?? 1} (3s countdown)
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
                    {session?.takenCount ?? 0}/{COUPLE_TOTAL_SHOTS} shots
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
                        session?.currentPose === poseNum &&
                        session?.currentTurnSlot === halfSlot;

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
