"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  ArrowLeft,
  Camera,
  CameraOff,
  Check,
  Download,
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
  getPhotoFilter,
  isPhotoFilterId,
  PHOTO_FILTERS,
  type PhotoFilterId,
} from "@/lib/filters";
import type { RoomSlot } from "@/lib/rooms";
import {
  captureFilteredFrameBlob,
  composeVerticalStrip,
  STANDARD_TOTAL_POSES,
} from "@/lib/strip";
import { getSupabaseBrowserClient } from "@/lib/supabase/client";

type BoothPhase = "ready" | "shooting" | "assembling" | "result";

interface StandardBoothProps {
  roomCode: string;
  participantId: string;
  slot: RoomSlot;
  bothConnected: boolean;
  partnerCameraReady: boolean;
  onCameraReadyChange: (ready: boolean) => Promise<void>;
  sendEvent: (event: string, payload: Record<string, unknown>) => Promise<void>;
  subscribeEvent: (event: string, handler: BroadcastHandler) => () => void;
  onBackToModes: () => void;
}

interface UploadUrlResponse {
  bucket: string;
  path: string;
  token: string;
  signedUrl: string;
  slot: RoomSlot;
}

interface SessionUrlsResponse {
  slot1Urls: string[];
  slot2Urls: string[];
}

interface DownloadUrlResponse {
  path: string;
  filename: string;
  viewUrl: string;
  downloadUrl: string;
}

function generateSessionUuid(): string {
  if (typeof window !== "undefined" && typeof window.crypto?.randomUUID === "function") {
    return window.crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function StandardBooth({
  roomCode,
  participantId,
  slot,
  bothConnected,
  partnerCameraReady,
  onCameraReadyChange,
  sendEvent,
  subscribeEvent,
  onBackToModes,
}: StandardBoothProps) {
  const {
    videoRef,
    getVideoElement,
    status: cameraStatus,
    error: cameraError,
    startCamera,
  } = useCamera(true);

  const [phase, setPhase] = useState<BoothPhase>("ready");
  const [selectedFilter, setSelectedFilter] = useState<PhotoFilterId>("none");
  const [currentPose, setCurrentPose] = useState<number>(0);
  const [countdownValue, setCountdownValue] = useState<number | null>(null);
  const [isFlashing, setIsFlashing] = useState(false);
  const [poseMessage, setPoseMessage] = useState<string | null>(null);

  const [localThumbnails, setLocalThumbnails] = useState<(string | null)[]>(
    () => Array(STANDARD_TOTAL_POSES).fill(null),
  );
  const [localUploadedCount, setLocalUploadedCount] = useState(0);
  const [partnerUploadedCount, setPartnerUploadedCount] = useState(0);

  const [assemblingStatus, setAssemblingStatus] = useState<string>(
    "Syncing both halves…",
  );
  const [stripPreviewUrl, setStripPreviewUrl] = useState<string | null>(null);
  const [stripBlob, setStripBlob] = useState<Blob | null>(null);
  const [signedDownloadUrl, setSignedDownloadUrl] = useState<string | null>(
    null,
  );
  const [stripFilename, setStripFilename] = useState<string>(
    `webbooth-${roomCode.toLowerCase()}.png`,
  );
  const [uploadedToStorage, setUploadedToStorage] = useState(false);
  const [canWebShareFile, setCanWebShareFile] = useState(false);

  const [boothError, setBoothError] = useState<string | null>(null);

  // Refs to coordinate async shoot timers without stale closures
  const activeSessionRef = useRef<string | null>(null);
  const activeFilterRef = useRef<PhotoFilterId>("none");
  const phaseRef = useRef<BoothPhase>("ready");
  const timersRef = useRef<number[]>([]);
  const rafRef = useRef<number | null>(null);
  const uploadPromisesRef = useRef<Promise<void>[]>([]);
  const uploadedKeysRef = useRef<Set<string>>(new Set());
  const assemblingStartedRef = useRef<boolean>(false);
  const stripReadyResolverRef = useRef<(() => void) | null>(null);
  const localThumbUrlsRef = useRef<string[]>([]);
  const stripUrlRef = useRef<string | null>(null);

  useEffect(() => {
    phaseRef.current = phase;
  }, [phase]);

  // Report local camera readiness through Supabase Realtime Presence
  useEffect(() => {
    void onCameraReadyChange(cameraStatus === "ready");
  }, [cameraStatus, onCameraReadyChange]);

  useEffect(() => {
    return () => {
      void onCameraReadyChange(false);
    };
  }, [onCameraReadyChange]);

  const clearScheduledWork = useCallback(() => {
    for (const id of timersRef.current) {
      window.clearTimeout(id);
    }
    timersRef.current = [];
    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
  }, []);

  const revokeThumbnails = useCallback(() => {
    for (const url of localThumbUrlsRef.current) {
      URL.revokeObjectURL(url);
    }
    localThumbUrlsRef.current = [];
  }, []);

  const revokeStripUrl = useCallback(() => {
    if (stripUrlRef.current) {
      URL.revokeObjectURL(stripUrlRef.current);
      stripUrlRef.current = null;
    }
  }, []);

  const scheduleTimeout = useCallback((fn: () => void, ms: number) => {
    const id = window.setTimeout(() => {
      timersRef.current = timersRef.current.filter((t) => t !== id);
      fn();
    }, ms);
    timersRef.current.push(id);
    return id;
  }, []);

  // Cleanup all timers and object URLs on unmount
  useEffect(() => {
    return () => {
      clearScheduledWork();
      revokeThumbnails();
      revokeStripUrl();
    };
  }, [clearScheduledWork, revokeThumbnails, revokeStripUrl]);

  // Upload a single Blob to private Supabase Storage via server-issued Signed Upload URL
  const uploadBlobViaSignedUrl = useCallback(
    async (
      blob: Blob,
      sessionId: string,
      kind: "frame" | "strip",
      poseIndex?: number,
    ): Promise<UploadUrlResponse> => {
      const res = await fetch("/api/rooms/storage/upload-url", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          code: roomCode,
          participantId,
          sessionId,
          kind,
          poseIndex,
        }),
      });

      if (!res.ok) {
        const errBody = (await res.json().catch(() => null)) as {
          message?: string;
        } | null;
        throw new Error(
          errBody?.message ?? "Failed to request a signed upload URL.",
        );
      }

      const signed = (await res.json()) as UploadUrlResponse;
      const supabase = getSupabaseBrowserClient();
      const { error } = await supabase.storage
        .from(signed.bucket)
        .uploadToSignedUrl(signed.path, signed.token, blob, {
          contentType: "image/png",
        });

      if (error) {
        throw new Error(`Private storage upload failed: ${error.message}`);
      }

      return signed;
    },
    [roomCode, participantId],
  );

  // Assemble both halves into the vertical strip PNG & upload strip to private Storage via Signed URL
  const assembleAndUploadStrip = useCallback(
    async (sessionId: string, filterId: PhotoFilterId) => {
      if (assemblingStartedRef.current) return;
      assemblingStartedRef.current = true;

      setPhase("assembling");
      setAssemblingStatus("Waiting for all 8 frames to finish uploading…");
      setBoothError(null);

      try {
        // Wait for our own 4 frame uploads to settle first
        await Promise.all(uploadPromisesRef.current);
        if (activeSessionRef.current !== sessionId) return;

        // Poll signed session URLs until all 8 frames (4 from each slot) are in private Storage
        let sessionUrls: SessionUrlsResponse | null = null;
        const maxAttempts = 25;

        for (let attempt = 0; attempt < maxAttempts; attempt++) {
          if (activeSessionRef.current !== sessionId) return;

          const res = await fetch("/api/rooms/storage/session-urls", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              code: roomCode,
              participantId,
              sessionId,
            }),
          });

          if (res.ok) {
            sessionUrls = (await res.json()) as SessionUrlsResponse;
            break;
          }

          if (res.status === 409) {
            setAssemblingStatus("Waiting for your partner's frames…");
            await new Promise((r) => setTimeout(r, 800));
            continue;
          }

          const errBody = (await res.json().catch(() => null)) as {
            message?: string;
          } | null;
          throw new Error(
            errBody?.message ?? "Could not fetch captured frames from storage.",
          );
        }

        if (!sessionUrls) {
          throw new Error(
            "Timed out waiting for your partner's photos to finish uploading. Try retaking the strip.",
          );
        }

        if (activeSessionRef.current !== sessionId) return;
        setAssemblingStatus("Combining both halves into your vertical strip…");

        const composedBlob = await composeVerticalStrip({
          slot1Urls: sessionUrls.slot1Urls,
          slot2Urls: sessionUrls.slot2Urls,
          roomCode,
          filterId,
        });

        if (activeSessionRef.current !== sessionId) return;

        // Show local composed strip immediately
        revokeStripUrl();
        const objectUrl = URL.createObjectURL(composedBlob);
        stripUrlRef.current = objectUrl;
        setStripBlob(composedBlob);
        setStripPreviewUrl(objectUrl);

        // Check Web Share API file support (great for iPhone Safari "Save Image")
        const filename = `webbooth-${roomCode.toLowerCase()}.png`;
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

        // Upload final combined strip PNG to private Supabase Storage via Signed Upload URL.
        // Slot 1 uploads primary to avoid concurrent upserts to the same key;
        // Slot 2 waits briefly for Slot 1's broadcast and falls back to uploading if needed.
        setAssemblingStatus("Saving strip to private storage…");
        if (slot === 1) {
          await uploadBlobViaSignedUrl(composedBlob, sessionId, "strip");
          await sendEvent("standard_strip_ready", { sessionId });
        } else {
          await new Promise<void>((resolve) => {
            const timeout = window.setTimeout(() => {
              stripReadyResolverRef.current = null;
              resolve();
            }, 3500);
            stripReadyResolverRef.current = () => {
              window.clearTimeout(timeout);
              stripReadyResolverRef.current = null;
              resolve();
            };
          });
        }
        if (activeSessionRef.current !== sessionId) return;

        // Request server-signed download URL for the saved strip (Slot 2 uploads as fallback if not yet present)
        let dlRes = await fetch("/api/rooms/storage/download-url", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            code: roomCode,
            participantId,
            sessionId,
          }),
        });

        if (!dlRes.ok && slot === 2) {
          await uploadBlobViaSignedUrl(composedBlob, sessionId, "strip");
          if (activeSessionRef.current !== sessionId) return;
          dlRes = await fetch("/api/rooms/storage/download-url", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              code: roomCode,
              participantId,
              sessionId,
            }),
          });
        }

        setUploadedToStorage(true);

        if (dlRes.ok) {
          const dlData = (await dlRes.json()) as DownloadUrlResponse;
          if (activeSessionRef.current === sessionId) {
            setSignedDownloadUrl(dlData.downloadUrl);
            setStripFilename(dlData.filename);
          }
        }

        if (activeSessionRef.current === sessionId) {
          setPhase("result");
        }
      } catch (err) {
        if (activeSessionRef.current !== sessionId) return;
        const message =
          err instanceof Error
            ? err.message
            : "Could not assemble the photobooth strip.";
        setBoothError(message);
        setPhase("ready");
      }
    },
    [roomCode, participantId, slot, revokeStripUrl, uploadBlobViaSignedUrl, sendEvent],
  );

  // Capture a single pose and upload it immediately to private Storage via signed URL
  const captureAndUploadPose = useCallback(
    async (sessionId: string, poseIndex: number, filterId: PhotoFilterId) => {
      const videoEl = getVideoElement();
      if (!videoEl) {
        throw new Error("Camera preview is not active.");
      }

      // Trigger shutter flash
      setIsFlashing(true);
      scheduleTimeout(() => setIsFlashing(false), 220);

      const blob = await captureFilteredFrameBlob(videoEl, filterId, true);
      if (activeSessionRef.current !== sessionId) return;

      // Update local filmstrip thumbnail immediately
      const thumbUrl = URL.createObjectURL(blob);
      localThumbUrlsRef.current.push(thumbUrl);
      setLocalThumbnails((prev) => {
        const next = [...prev];
        next[poseIndex - 1] = thumbUrl;
        return next;
      });

      setPoseMessage(
        poseIndex < STANDARD_TOTAL_POSES
          ? `Pose ${poseIndex}/${STANDARD_TOTAL_POSES} captured — next pose coming up!`
          : `All ${STANDARD_TOTAL_POSES} poses captured!`,
      );

      // Upload captured pose half via Signed Upload URL in parallel
      const uploadTask = (async () => {
        await uploadBlobViaSignedUrl(blob, sessionId, "frame", poseIndex);
        if (activeSessionRef.current !== sessionId) return;

        uploadedKeysRef.current.add(`${slot}-${poseIndex}`);
        setLocalUploadedCount((c) => Math.min(STANDARD_TOTAL_POSES, c + 1));

        await sendEvent("standard_frame_uploaded", {
          sessionId,
          slot,
          poseIndex,
        });
      })();

      uploadPromisesRef.current.push(uploadTask);

      // After Pose 4 is snapped, begin assembly right away (waits for uploads + partner)
      if (poseIndex === STANDARD_TOTAL_POSES) {
        scheduleTimeout(() => {
          if (activeSessionRef.current === sessionId) {
            void assembleAndUploadStrip(sessionId, filterId);
          }
        }, 450);
      }
    },
    [
      getVideoElement,
      scheduleTimeout,
      uploadBlobViaSignedUrl,
      slot,
      sendEvent,
      assembleAndUploadStrip,
    ],
  );

  const resetToReady = useCallback(() => {
    clearScheduledWork();
    activeSessionRef.current = null;
    uploadPromisesRef.current = [];
    uploadedKeysRef.current.clear();
    assemblingStartedRef.current = false;

    revokeThumbnails();
    revokeStripUrl();

    setPhase("ready");
    setCurrentPose(0);
    setCountdownValue(null);
    setIsFlashing(false);
    setPoseMessage(null);
    setLocalThumbnails(Array(STANDARD_TOTAL_POSES).fill(null));
    setLocalUploadedCount(0);
    setPartnerUploadedCount(0);
    setStripPreviewUrl(null);
    setStripBlob(null);
    setSignedDownloadUrl(null);
    setUploadedToStorage(false);
    setBoothError(null);
  }, [clearScheduledWork, revokeThumbnails, revokeStripUrl]);

  // Subscribe to Realtime broadcast events for synced filter, countdown, uploads, and retake
  useEffect(() => {
    const unsubFilter = subscribeEvent("standard_filter", (payload) => {
      if (phaseRef.current !== "ready") return;
      if (isPhotoFilterId(payload.filter)) {
        setSelectedFilter(payload.filter);
        activeFilterRef.current = payload.filter;
      }
    });

    const unsubShootStart = subscribeEvent("standard_shoot_start", (payload) => {
      const sessionId =
        typeof payload.sessionId === "string" ? payload.sessionId : null;
      const filter: PhotoFilterId = isPhotoFilterId(payload.filter)
        ? payload.filter
        : "none";
      const initiatorId =
        typeof payload.initiatorId === "string" ? payload.initiatorId : null;

      if (!sessionId) return;

      clearScheduledWork();
      revokeThumbnails();
      revokeStripUrl();

      activeSessionRef.current = sessionId;
      activeFilterRef.current = filter;
      uploadPromisesRef.current = [];
      uploadedKeysRef.current.clear();
      assemblingStartedRef.current = false;

      setSelectedFilter(filter);
      setPhase("shooting");
      setCurrentPose(1);
      setCountdownValue(3);
      setPoseMessage("Get ready for pose 1!");
      setLocalThumbnails(Array(STANDARD_TOTAL_POSES).fill(null));
      setLocalUploadedCount(0);
      setPartnerUploadedCount(0);
      setStripPreviewUrl(null);
      setStripBlob(null);
      setSignedDownloadUrl(null);
      setUploadedToStorage(false);
      setBoothError(null);

      // The initiator broadcasts each pose's countdown trigger (`self: true`)
      // so both devices stay locked in step on every pose with zero cumulative drift.
      if (initiatorId === participantId) {
        const COUNTDOWN_SECONDS = 3;
        const POSE_INTERVAL_MS = COUNTDOWN_SECONDS * 1000 + 1150;

        for (let poseIndex = 1; poseIndex <= STANDARD_TOTAL_POSES; poseIndex++) {
          const delay = 250 + (poseIndex - 1) * POSE_INTERVAL_MS;
          scheduleTimeout(() => {
            if (activeSessionRef.current !== sessionId) return;
            void sendEvent("standard_pose_countdown", {
              sessionId,
              poseIndex,
              filter,
              countdownSeconds: COUNTDOWN_SECONDS,
            });
          }, delay);
        }
      }
    });

    const unsubPoseCountdown = subscribeEvent(
      "standard_pose_countdown",
      (payload) => {
        const sessionId =
          typeof payload.sessionId === "string" ? payload.sessionId : null;
        const poseIndex =
          typeof payload.poseIndex === "number" ? payload.poseIndex : 0;
        const countdownSeconds =
          typeof payload.countdownSeconds === "number"
            ? payload.countdownSeconds
            : 3;
        const filter: PhotoFilterId = isPhotoFilterId(payload.filter)
          ? payload.filter
          : activeFilterRef.current;

        if (
          !sessionId ||
          activeSessionRef.current !== sessionId ||
          poseIndex < 1 ||
          poseIndex > STANDARD_TOTAL_POSES
        ) {
          return;
        }

        if (rafRef.current !== null) {
          window.cancelAnimationFrame(rafRef.current);
          rafRef.current = null;
        }

        setCurrentPose(poseIndex);
        setPoseMessage(`Pose ${poseIndex} of ${STANDARD_TOTAL_POSES}`);

        const totalMs = countdownSeconds * 1000;
        const startPerf = performance.now();
        let captured = false;

        const tick = () => {
          if (activeSessionRef.current !== sessionId) return;
          const elapsed = performance.now() - startPerf;
          const remainingMs = totalMs - elapsed;

          if (remainingMs <= 0) {
            if (!captured) {
              captured = true;
              setCountdownValue(null);
              void captureAndUploadPose(sessionId, poseIndex, filter).catch(
                (err) => {
                  const message =
                    err instanceof Error
                      ? err.message
                      : "Could not capture frame.";
                  setBoothError(message);
                  resetToReady();
                },
              );
            }
            return;
          }

          const displaySec = Math.ceil(remainingMs / 1000);
          setCountdownValue(displaySec);
          rafRef.current = window.requestAnimationFrame(tick);
        };

        setCountdownValue(countdownSeconds);
        rafRef.current = window.requestAnimationFrame(tick);
      },
    );

    const unsubFrameUploaded = subscribeEvent(
      "standard_frame_uploaded",
      (payload) => {
        const sessionId =
          typeof payload.sessionId === "string" ? payload.sessionId : null;
        const uploadedSlot = payload.slot === 1 || payload.slot === 2 ? payload.slot : null;
        const poseIndex =
          typeof payload.poseIndex === "number" ? payload.poseIndex : 0;

        if (
          !sessionId ||
          activeSessionRef.current !== sessionId ||
          !uploadedSlot ||
          poseIndex < 1
        ) {
          return;
        }

        const key = `${uploadedSlot}-${poseIndex}`;
        if (!uploadedKeysRef.current.has(key)) {
          uploadedKeysRef.current.add(key);
          if (uploadedSlot !== slot) {
            setPartnerUploadedCount((c) => Math.min(STANDARD_TOTAL_POSES, c + 1));
          }
        }
      },
    );

    const unsubStripReady = subscribeEvent("standard_strip_ready", (payload) => {
      const sessionId =
        typeof payload.sessionId === "string" ? payload.sessionId : null;
      if (sessionId && activeSessionRef.current === sessionId) {
        stripReadyResolverRef.current?.();
      }
    });

    const unsubRetake = subscribeEvent("standard_retake", () => {
      resetToReady();
    });

    const unsubCancel = subscribeEvent("standard_shoot_cancel", () => {
      resetToReady();
    });

    return () => {
      unsubFilter();
      unsubShootStart();
      unsubPoseCountdown();
      unsubFrameUploaded();
      unsubStripReady();
      unsubRetake();
      unsubCancel();
    };
  }, [
    subscribeEvent,
    clearScheduledWork,
    revokeThumbnails,
    revokeStripUrl,
    participantId,
    scheduleTimeout,
    sendEvent,
    captureAndUploadPose,
    resetToReady,
    slot,
  ]);

  const handleSelectFilter = (filterId: PhotoFilterId) => {
    if (phase !== "ready") return;
    setSelectedFilter(filterId);
    activeFilterRef.current = filterId;
    void sendEvent("standard_filter", { filter: filterId });
  };

  const handleStartShoot = () => {
    if (!bothConnected || cameraStatus !== "ready" || !partnerCameraReady) {
      return;
    }
    setBoothError(null);
    const sessionId = generateSessionUuid();
    void sendEvent("standard_shoot_start", {
      sessionId,
      filter: selectedFilter,
      initiatorId: participantId,
    });
  };

  const handleCancelShoot = () => {
    void sendEvent("standard_shoot_cancel", { triggeredBy: participantId });
  };

  const handleRetake = () => {
    void sendEvent("standard_retake", { triggeredBy: participantId });
  };

  const handleDownloadPng = () => {
    if (!stripPreviewUrl && !signedDownloadUrl) return;
    // Prefer the direct blob URL for instant offline-safe download; fall back to signed download URL.
    const href = stripPreviewUrl ?? signedDownloadUrl ?? "";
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
        title: "WebBooth Photobooth Strip",
        files: [file],
      });
    } catch {
      // User dismissed share sheet
    }
  };

  const activeFilterDef = getPhotoFilter(selectedFilter);
  const canStartShoot =
    phase === "ready" &&
    bothConnected &&
    cameraStatus === "ready" &&
    partnerCameraReady;

  return (
    <section
      aria-labelledby="standard-booth-heading"
      className="rounded-3xl border border-[#e8dfd5] bg-white p-4 shadow-[0_18px_48px_-22px_rgba(28,25,23,0.18)] sm:p-8"
    >
      {/* Top Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#f0e9e0] pb-4">
        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            onClick={onBackToModes}
            disabled={phase === "shooting" || phase === "assembling"}
            className="inline-flex min-h-[44px] touch-manipulation items-center gap-1.5 rounded-xl border border-[#e8dfd5] bg-[#faf6f0] px-3.5 py-2 text-xs font-semibold text-[#1c1917] transition hover:border-[#d4c7b9] hover:bg-[#f2ebe2] disabled:opacity-40 sm:min-h-[38px]"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            Change mode
          </button>

          <div>
            <h2
              id="standard-booth-heading"
              className="font-display text-2xl leading-none text-[#1c1917] sm:text-3xl"
            >
              Standard Mode
            </h2>
            <p className="mt-1 text-xs text-[#6b625b]">
              4 synced poses · Split-frame vertical strip
            </p>
          </div>
        </div>

        <span className="inline-flex items-center gap-1.5 rounded-full bg-[#faf6f0] px-3 py-1.5 text-xs font-semibold text-[#1c1917]">
          <Sparkles className="h-3.5 w-3.5 text-[#c94a57]" />
          Filter: {activeFilterDef.label}
        </span>
      </div>

      {/* Global error banner */}
      {boothError && (
        <div
          role="alert"
          className="mt-4 flex items-start gap-2.5 rounded-2xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-900"
        >
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-600" />
          <div className="flex-1">
            <p className="font-semibold">Booth issue</p>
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

      {/* RESULT PHASE */}
      {phase === "result" && stripPreviewUrl ? (
        <div className="mt-6 grid grid-cols-1 items-start gap-8 lg:grid-cols-[minmax(0,360px)_1fr]">
          {/* Rendered Vertical Strip */}
          <div className="mx-auto w-full max-w-[340px] rounded-2xl border border-[#e5dbd0] bg-[#f4eee6] p-3 shadow-md">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={stripPreviewUrl}
              alt={`Combined vertical photobooth strip for room ${roomCode}`}
              className="w-full rounded-xl shadow-sm"
            />
          </div>

          {/* Actions & Metadata */}
          <div className="space-y-6">
            <div>
              <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-50 px-3 py-1 text-xs font-semibold text-emerald-800">
                <Check className="h-3.5 w-3.5" />
                Strip ready · 4 split frames
              </span>
              <h3 className="font-display mt-3 text-3xl text-[#1c1917] sm:text-4xl">
                Your photobooth strip is ready!
              </h3>
              <p className="mt-2 text-sm leading-relaxed text-[#6b625b]">
                Each of the 4 poses combines Guest 1 on the left and Guest 2 on
                the right with the{" "}
                <span className="font-semibold text-[#1c1917]">
                  {activeFilterDef.label}
                </span>{" "}
                filter baked into the saved PNG.
              </p>
            </div>

            {uploadedToStorage && (
              <div className="flex items-center gap-2.5 rounded-2xl border border-[#ece3d9] bg-[#faf6f0] px-4 py-3 text-xs text-[#6b625b]">
                <Lock className="h-4 w-4 shrink-0 text-emerald-700" />
                <span>
                  Uploaded securely to private Supabase Storage via signed URLs.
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
                onClick={handleRetake}
                className="inline-flex min-h-[50px] w-full touch-manipulation items-center justify-center gap-2 rounded-2xl border border-[#e2d7ca] bg-white px-5 py-3.5 text-base font-semibold text-[#1c1917] transition hover:border-[#cbbdb0] hover:bg-[#faf6f0] sm:w-auto sm:text-sm"
              >
                <RotateCcw className="h-4 w-4" />
                Retake 4 poses
              </button>
            </div>

            <p className="text-xs leading-relaxed text-[#8a7f76]">
              On iPhone, you can also press and hold the strip image to Save to
              Photos. Clicking Retake brings both of you back to the camera
              preview together.
            </p>
          </div>
        </div>
      ) : (
        /* LIVE CAMERA / SHOOTING / ASSEMBLING PHASES */
        <div className="mt-6 grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,420px)_1fr]">
          {/* Left column: Mirrored 3:4 Portrait Camera Viewfinder */}
          <div className="mx-auto w-full max-w-[420px]">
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
                  {/* Live mirrored <video> with iPhone Safari playsInline + muted + CSS filter */}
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

                  {/* Filter atmospheric tint / vignette overlay (matches canvas output on iOS Safari) */}
                  {activeFilterDef.previewOverlay && (
                    <div
                      aria-hidden="true"
                      className="pointer-events-none absolute inset-0"
                      style={{ background: activeFilterDef.previewOverlay }}
                    />
                  )}

                  {/* Requesting camera overlay */}
                  {cameraStatus !== "ready" && (
                    <div className="absolute inset-0 flex flex-col items-center justify-center bg-[#1c1917]/80 px-6 text-center text-white backdrop-blur-xs">
                      <Loader2 className="h-7 w-7 animate-spin text-white/90" />
                      <p className="mt-3 text-sm font-medium">
                        Starting your camera…
                      </p>
                      <p className="mt-1 text-xs text-stone-300">
                        Approve the browser camera prompt to enter the booth.
                      </p>
                    </div>
                  )}

                  {/* Slot pill & mirror framing hint */}
                  {cameraStatus === "ready" && (
                    <div className="pointer-events-none absolute inset-x-3 top-3 flex items-center justify-between">
                      <span className="rounded-full bg-black/50 px-3 py-1 font-mono text-[11px] font-semibold text-white backdrop-blur-xs">
                        {slot === 1 ? "LEFT HALF · YOU" : "RIGHT HALF · YOU"}
                      </span>
                      {phase === "shooting" && currentPose > 0 && (
                        <span className="rounded-full bg-[#c94a57] px-3 py-1 font-mono text-[11px] font-semibold text-white shadow-sm">
                          POSE {currentPose}/{STANDARD_TOTAL_POSES}
                        </span>
                      )}
                    </div>
                  )}

                  {/* Synced Countdown Overlay */}
                  {phase === "shooting" && countdownValue !== null && (
                    <div
                      aria-live="assertive"
                      className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center bg-black/20"
                    >
                      <span className="font-display text-8xl font-bold text-white drop-shadow-[0_6px_24px_rgba(0,0,0,0.65)] sm:text-9xl">
                        {countdownValue}
                      </span>
                      {poseMessage && (
                        <span className="mt-3 rounded-full bg-black/55 px-3.5 py-1 text-xs font-semibold text-white backdrop-blur-xs">
                          {poseMessage}
                        </span>
                      )}
                    </div>
                  )}

                  {/* Shutter Flash Overlay */}
                  {isFlashing && (
                    <div
                      aria-hidden="true"
                      className="pointer-events-none absolute inset-0 bg-white transition-opacity duration-200"
                    />
                  )}

                  {/* Assembling Overlay */}
                  {phase === "assembling" && (
                    <div className="absolute inset-0 flex flex-col items-center justify-center bg-[#1c1917]/80 px-6 text-center text-white backdrop-blur-xs">
                      <Loader2 className="h-8 w-8 animate-spin text-[#f2a3ac]" />
                      <p className="mt-3 text-sm font-semibold">
                        {assemblingStatus}
                      </p>
                      <p className="mt-1 font-mono text-xs text-stone-300">
                        You {localUploadedCount}/{STANDARD_TOTAL_POSES} · Partner{" "}
                        {partnerUploadedCount}/{STANDARD_TOTAL_POSES}
                      </p>
                    </div>
                  )}
                </>
              )}
            </div>

            {/* 4-Pose Progress Strip */}
            <div className="mt-3 grid grid-cols-4 gap-2">
              {localThumbnails.map((thumb, idx) => (
                <div
                  key={idx}
                  className={`relative aspect-[3/4] overflow-hidden rounded-xl border ${
                    thumb
                      ? "border-[#1c1917]/30 bg-[#1c1917]"
                      : currentPose === idx + 1 && phase === "shooting"
                        ? "border-[#c94a57] bg-[#fdf1f2]"
                        : "border-dashed border-[#dfd5c9] bg-[#faf6f0]"
                  }`}
                >
                  {thumb ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img
                      src={thumb}
                      alt={`Your pose ${idx + 1}`}
                      className="h-full w-full object-cover"
                    />
                  ) : (
                    <div className="flex h-full items-center justify-center font-mono text-xs font-semibold text-[#9a8f85]">
                      0{idx + 1}
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>

          {/* Right column: Readiness, Filters, and Shoot Trigger */}
          <div className="flex flex-col justify-between gap-6">
            <div className="space-y-6">
              {/* Camera Readiness Status */}
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div
                  className={`flex items-center justify-between rounded-2xl border px-4 py-3 ${
                    cameraStatus === "ready"
                      ? "border-emerald-200 bg-emerald-50/60"
                      : cameraStatus === "error"
                        ? "border-rose-200 bg-rose-50/70"
                        : "border-[#e8dfd5] bg-[#faf6f0]"
                  }`}
                >
                  <div className="flex items-center gap-2.5">
                    <Camera
                      className={`h-4 w-4 ${
                        cameraStatus === "ready"
                          ? "text-emerald-700"
                          : cameraStatus === "error"
                            ? "text-rose-600"
                            : "text-[#6b625b]"
                      }`}
                    />
                    <div>
                      <p className="text-xs font-semibold text-[#1c1917]">
                        Your camera
                      </p>
                      <p className="text-[11px] text-[#6b625b]">
                        {cameraStatus === "ready"
                          ? "Ready to snap"
                          : cameraStatus === "error"
                            ? "Permission needed"
                            : "Starting…"}
                      </p>
                    </div>
                  </div>
                  {cameraStatus === "ready" && (
                    <Check className="h-4 w-4 text-emerald-700" />
                  )}
                </div>

                <div
                  className={`flex items-center justify-between rounded-2xl border px-4 py-3 ${
                    partnerCameraReady
                      ? "border-emerald-200 bg-emerald-50/60"
                      : "border-dashed border-[#dfd5c9] bg-[#fcfaf7]"
                  }`}
                >
                  <div className="flex items-center gap-2.5">
                    <Camera
                      className={`h-4 w-4 ${
                        partnerCameraReady
                          ? "text-emerald-700"
                          : "text-[#9a8f85]"
                      }`}
                    />
                    <div>
                      <p className="text-xs font-semibold text-[#1c1917]">
                        Partner&apos;s camera
                      </p>
                      <p className="text-[11px] text-[#6b625b]">
                        {partnerCameraReady
                          ? "Ready to snap"
                          : "Waiting for camera…"}
                      </p>
                    </div>
                  </div>
                  {partnerCameraReady ? (
                    <Check className="h-4 w-4 text-emerald-700" />
                  ) : (
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-[#9a8f85]" />
                  )}
                </div>
              </div>

              {/* Filter Picker */}
              <div>
                <div className="flex items-center justify-between">
                  <h3 className="text-xs font-semibold uppercase tracking-[0.14em] text-[#6b625b]">
                    Choose a filter
                  </h3>
                  <span className="text-xs text-[#8a7f76]">
                    Synced for both · Applied to preview &amp; PNG
                  </span>
                </div>

                <div className="mt-3 grid grid-cols-2 gap-2.5 sm:grid-cols-3">
                  {PHOTO_FILTERS.map((filter) => {
                    const active = selectedFilter === filter.id;
                    return (
                      <button
                        key={filter.id}
                        type="button"
                        onClick={() => handleSelectFilter(filter.id)}
                        disabled={phase !== "ready"}
                        aria-pressed={active}
                        className={`flex min-h-[72px] touch-manipulation flex-col items-start rounded-2xl border p-3 text-left transition ${
                          active
                            ? "border-[#1c1917] bg-[#faf6f0] shadow-xs"
                            : "border-[#e8dfd5] bg-white hover:border-[#cbbdb0] hover:bg-[#fcfaf7]"
                        } disabled:cursor-not-allowed disabled:opacity-55`}
                      >
                        <div className="flex w-full items-center justify-between">
                          <span
                            aria-hidden="true"
                            className="h-5 w-5 rounded-full border border-black/10"
                            style={{ background: filter.swatch }}
                          />
                          {active && (
                            <Check className="h-3.5 w-3.5 text-[#1c1917]" />
                          )}
                        </div>
                        <span className="mt-2 text-sm font-semibold text-[#1c1917]">
                          {filter.label}
                        </span>
                        <span className="text-[11px] leading-tight text-[#6b625b]">
                          {filter.description}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* How it works card */}
              <div className="rounded-2xl border border-[#ece3d9] bg-[#faf6f0] p-4 text-xs leading-relaxed text-[#6b625b]">
                <p className="font-semibold text-[#1c1917]">
                  How Standard mode works
                </p>
                <p className="mt-1">
                  Tap <strong className="text-[#1c1917]">Start 4-pose shoot</strong>{" "}
                  and both of you get a synced 3-2-1 countdown for 4 poses taken
                  at the exact same moment. Your halves combine into a vertical
                  4-frame strip saved privately via signed URLs.
                </p>
              </div>
            </div>

            {/* Primary Capture Action */}
            <div className="space-y-2.5">
              {phase === "shooting" ? (
                <button
                  type="button"
                  onClick={handleCancelShoot}
                  className="inline-flex min-h-[52px] w-full touch-manipulation items-center justify-center gap-2 rounded-2xl border border-[#e2d7ca] bg-white px-5 py-3.5 text-base font-semibold text-[#1c1917] transition hover:border-rose-300 hover:bg-rose-50 hover:text-rose-800 sm:text-sm"
                >
                  <X className="h-4 w-4" />
                  Cancel shoot
                </button>
              ) : (
                <button
                  type="button"
                  onClick={handleStartShoot}
                  disabled={!canStartShoot}
                  className="inline-flex min-h-[52px] w-full touch-manipulation items-center justify-center gap-2 rounded-2xl bg-[#c94a57] px-5 py-3.5 text-base font-semibold text-white shadow-sm transition hover:bg-[#b53e4b] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#c94a57] disabled:cursor-not-allowed disabled:bg-[#d5cbc0] disabled:text-[#7c736b] sm:text-sm"
                >
                  {phase === "assembling" ? (
                    <>
                      <Loader2 className="h-4 w-4 animate-spin" />
                      Building your strip…
                    </>
                  ) : (
                    <>
                      <Camera className="h-4 w-4" />
                      Start 4-pose shoot
                    </>
                  )}
                </button>
              )}

              {phase === "ready" && !canStartShoot && (
                <p className="text-center text-xs text-[#8a7f76]">
                  {cameraStatus !== "ready"
                    ? "Enable your camera above to unlock the synced shoot."
                    : !partnerCameraReady
                      ? "Waiting for your partner to enable their camera…"
                      : "Waiting for both of you to be connected…"}
                </p>
              )}
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
