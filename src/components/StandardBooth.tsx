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
  Music2,
  RefreshCw,
  RotateCcw,
  Share,
  Sparkles,
  Timer,
  Video,
  VideoOff,
  X,
} from "lucide-react";
import { useCamera } from "@/hooks/useCamera";
import type {
  BroadcastHandler,
  ChannelStatus,
} from "@/hooks/useRoomPresence";
import { useWebRtcVideo } from "@/hooks/useWebRtcVideo";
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
  computePoseIntervalMs,
  DEFAULT_STANDARD_TIMER_SECONDS,
  formatStripFilterLabel,
  isStandardTimerSeconds,
  resolveStandardTimerSeconds,
  STANDARD_TIMER_OPTIONS,
  STANDARD_TOTAL_POSES,
  type StandardTimerSeconds,
} from "@/lib/strip";
import { getSupabaseBrowserClient } from "@/lib/supabase/client";

type BoothPhase = "ready" | "shooting" | "assembling" | "result";

interface StandardBoothProps {
  roomCode: string;
  participantId: string;
  slot: RoomSlot;
  bothConnected: boolean;
  channelStatus: ChannelStatus;
  partnerCameraReady: boolean;
  songTitle: string | null;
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
  if (
    typeof window !== "undefined" &&
    typeof window.crypto?.randomUUID === "function"
  ) {
    return window.crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join(
    "",
  );
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** SVG rough torn paper edge used on top and bottom of the white vertical strip. */
function RoughPaperEdge({ flip = false }: { flip?: boolean }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 360 14"
      preserveAspectRatio="none"
      className={`block h-3.5 w-full text-white ${flip ? "rotate-180" : ""}`}
    >
      <path
        fill="currentColor"
        d="M0,14 L0,6 L14,9 L28,4 L44,8 L59,3 L75,9 L91,5 L108,10 L124,4 L141,8 L157,3 L174,9 L191,5 L208,10 L225,4 L242,8 L259,3 L276,9 L293,5 L310,9 L327,4 L344,8 L360,5 L360,14 Z"
      />
    </svg>
  );
}

export function StandardBooth({
  roomCode,
  participantId,
  slot,
  bothConnected,
  channelStatus,
  partnerCameraReady,
  songTitle,
  onCameraReadyChange,
  sendEvent,
  subscribeEvent,
  onBackToModes,
}: StandardBoothProps) {
  const {
    videoRef,
    getVideoElement,
    stream: localStream,
    status: cameraStatus,
    error: cameraError,
    startCamera,
  } = useCamera(true);

  const [phase, setPhase] = useState<BoothPhase>("ready");
  // Each user controls ONLY their own filter; `friendFilter` tracks the partner's
  // filter solely to style the friend's preview half without altering local state.
  const [selectedFilter, setSelectedFilter] = useState<PhotoFilterId>("none");
  const [friendFilter, setFriendFilter] = useState<PhotoFilterId>("none");
  const [selectedTimer, setSelectedTimer] = useState<StandardTimerSeconds>(
    DEFAULT_STANDARD_TIMER_SECONDS,
  );
  const [currentPose, setCurrentPose] = useState<number>(0);
  const [countdownValue, setCountdownValue] = useState<number | null>(null);
  const [isFlashing, setIsFlashing] = useState(false);

  // Frozen preview frames per pose (0..3) so captured frames freeze in place right inside the strip
  const [myFrozenFrames, setMyFrozenFrames] = useState<(string | null)[]>(() =>
    Array(STANDARD_TOTAL_POSES).fill(null),
  );
  const [friendFrozenFrames, setFriendFrozenFrames] = useState<
    (string | null)[]
  >(() => Array(STANDARD_TOTAL_POSES).fill(null));
  const [capturedPoseCount, setCapturedPoseCount] = useState(0);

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
    `duobooth-together-${roomCode.toLowerCase()}.png`,
  );
  const [uploadedToStorage, setUploadedToStorage] = useState(false);
  const [canWebShareFile, setCanWebShareFile] = useState(false);

  const [boothError, setBoothError] = useState<string | null>(null);

  // Live WebRTC peer-to-peer video (video only, STUN + optional TURN, with automatic Realtime relay fallback)
  const {
    remoteVideoReady,
    remoteVideoRef,
    getRemoteVideoElement,
    fallbackFrameUrl,
    isRelayActive,
    rtcStatus,
    rtcError,
    reconnect: reconnectVideo,
  } = useWebRtcVideo({
    enabled: phase !== "result",
    localStream,
    getLocalVideoElement: getVideoElement,
    participantId,
    slot,
    bothConnected,
    channelStatus,
    sendEvent,
    subscribeEvent,
  });

  const fallbackFrameRef = useRef<string | null>(null);
  useEffect(() => {
    fallbackFrameRef.current = fallbackFrameUrl;
  }, [fallbackFrameUrl]);

  // Refs to coordinate async shoot timers without stale closures
  const activeSessionRef = useRef<string | null>(null);
  const activeFilterRef = useRef<PhotoFilterId>("none");
  const friendFilterRef = useRef<PhotoFilterId>("none");
  const activeTimerRef = useRef<StandardTimerSeconds>(
    DEFAULT_STANDARD_TIMER_SECONDS,
  );
  const phaseRef = useRef<BoothPhase>("ready");
  const timersRef = useRef<number[]>([]);
  const rafRef = useRef<number | null>(null);
  const uploadPromisesRef = useRef<Promise<void>[]>([]);
  const uploadedKeysRef = useRef<Set<string>>(new Set());
  const assemblingStartedRef = useRef<boolean>(false);
  const stripReadyResolverRef = useRef<(() => void) | null>(null);
  const frozenObjectUrlsRef = useRef<string[]>([]);
  const stripUrlRef = useRef<string | null>(null);

  useEffect(() => {
    phaseRef.current = phase;
  }, [phase]);

  // Report local camera readiness through Supabase Realtime Presence
  // (also re-syncs whenever Realtime reconnects or partner rejoins after a refresh)
  useEffect(() => {
    void onCameraReadyChange(cameraStatus === "ready");
  }, [cameraStatus, channelStatus, bothConnected, onCameraReadyChange]);

  // Share our own active filter with the partner so they see our preview half styled accurately
  // (never overwrites the partner's own filter choice).
  useEffect(() => {
    if (!bothConnected || channelStatus !== "connected") return;
    void sendEvent("standard_filter", {
      fromParticipantId: participantId,
      filter: activeFilterRef.current,
    });
  }, [bothConnected, channelStatus, participantId, sendEvent]);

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

  const revokeFrozenUrls = useCallback(() => {
    for (const url of frozenObjectUrlsRef.current) {
      URL.revokeObjectURL(url);
    }
    frozenObjectUrlsRef.current = [];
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
      revokeFrozenUrls();
      revokeStripUrl();
    };
  }, [clearScheduledWork, revokeFrozenUrls, revokeStripUrl]);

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

  // Assemble both full-quality local captures into the vertical strip PNG & upload to private Storage
  const assembleAndUploadStrip = useCallback(
    async (
      sessionId: string,
      myFilterId: PhotoFilterId,
      partnerFilterId: PhotoFilterId,
    ) => {
      if (assemblingStartedRef.current) return;
      assemblingStartedRef.current = true;

      setPhase("assembling");
      setAssemblingStatus("Waiting for all 8 full-quality frames…");
      setBoothError(null);

      try {
        await Promise.all(uploadPromisesRef.current);
        if (activeSessionRef.current !== sessionId) return;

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
            setAssemblingStatus("Waiting for your friend's photos…");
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
            "Timed out waiting for your friend's photos to finish uploading. Try retaking the strip.",
          );
        }

        if (activeSessionRef.current !== sessionId) return;
        setAssemblingStatus("Combining both halves into your photo strip…");

        const slot1Filter = slot === 1 ? myFilterId : partnerFilterId;
        const slot2Filter = slot === 2 ? myFilterId : partnerFilterId;
        const composedBlob = await composeVerticalStrip({
          slot1Urls: sessionUrls.slot1Urls,
          slot2Urls: sessionUrls.slot2Urls,
          roomCode,
          filterId: myFilterId,
          filterLabel: formatStripFilterLabel(slot1Filter, slot2Filter),
          modeLabel: "TOGETHER",
        });

        if (activeSessionRef.current !== sessionId) return;

        // Show local composed strip immediately
        revokeStripUrl();
        const objectUrl = URL.createObjectURL(composedBlob);
        stripUrlRef.current = objectUrl;
        setStripBlob(composedBlob);
        setStripPreviewUrl(objectUrl);

        const filename = `duobooth-together-${roomCode.toLowerCase()}.png`;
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

        // Transition immediately to result view so download is instant
        setPhase("result");

        // Persist combined strip to private Supabase Storage in background
        void (async () => {
          try {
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

            if (activeSessionRef.current === sessionId) {
              setUploadedToStorage(true);
              if (dlRes.ok) {
                const dlData = (await dlRes.json()) as DownloadUrlResponse;
                setSignedDownloadUrl(dlData.downloadUrl);
                setStripFilename(dlData.filename);
              }
            }
          } catch (bgErr) {
            console.warn("[DuoBooth] Background strip sync error:", bgErr);
          }
        })();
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
    [
      roomCode,
      participantId,
      slot,
      revokeStripUrl,
      uploadBlobViaSignedUrl,
      sendEvent,
    ],
  );

  // Capture local full-quality pose (plus instant remote preview freeze) and upload local pose
  const captureAndUploadPose = useCallback(
    async (sessionId: string, poseIndex: number) => {
      const videoEl = getVideoElement();
      if (!videoEl) {
        throw new Error("Camera preview is not active.");
      }

      const myFilterId = activeFilterRef.current;
      const partnerFilterId = friendFilterRef.current;

      // Trigger shutter flash
      setIsFlashing(true);
      scheduleTimeout(() => setIsFlashing(false), 220);

      // Capture full-quality local frame (with OUR filter) + optional instant preview freeze of friend's video (with FRIEND'S filter)
      const remoteVideoEl = getRemoteVideoElement();
      const [localBlob, remotePreviewBlob] = await Promise.all([
        captureFilteredFrameBlob(videoEl, myFilterId, true),
        remoteVideoEl && remoteVideoEl.videoWidth > 0 && remoteVideoEl.videoHeight > 0
          ? captureFilteredFrameBlob(remoteVideoEl, partnerFilterId, true).catch(
              () => null,
            )
          : Promise.resolve(null),
      ]);

      if (activeSessionRef.current !== sessionId) return;

      // Freeze captured frames right in place inside the vertical strip
      const myThumbUrl = URL.createObjectURL(localBlob);
      frozenObjectUrlsRef.current.push(myThumbUrl);
      setMyFrozenFrames((prev) => {
        const next = [...prev];
        next[poseIndex - 1] = myThumbUrl;
        return next;
      });

      if (remotePreviewBlob) {
        const friendThumbUrl = URL.createObjectURL(remotePreviewBlob);
        frozenObjectUrlsRef.current.push(friendThumbUrl);
        setFriendFrozenFrames((prev) => {
          const next = [...prev];
          next[poseIndex - 1] = friendThumbUrl;
          return next;
        });
      } else if (fallbackFrameRef.current) {
        const relaySnap = fallbackFrameRef.current;
        setFriendFrozenFrames((prev) => {
          const next = [...prev];
          next[poseIndex - 1] = relaySnap;
          return next;
        });
      }

      setCapturedPoseCount(poseIndex);

      // Upload full-quality local photo via Signed Upload URL in parallel
      const uploadTask = (async () => {
        await uploadBlobViaSignedUrl(localBlob, sessionId, "frame", poseIndex);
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

      if (poseIndex === STANDARD_TOTAL_POSES) {
        scheduleTimeout(() => {
          if (activeSessionRef.current === sessionId) {
            void assembleAndUploadStrip(sessionId, myFilterId, partnerFilterId);
          }
        }, 450);
      }
    },
    [
      getVideoElement,
      getRemoteVideoElement,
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

    revokeFrozenUrls();
    revokeStripUrl();

    setPhase("ready");
    setCurrentPose(0);
    setCountdownValue(null);
    setIsFlashing(false);
    setMyFrozenFrames(Array(STANDARD_TOTAL_POSES).fill(null));
    setFriendFrozenFrames(Array(STANDARD_TOTAL_POSES).fill(null));
    setCapturedPoseCount(0);
    setLocalUploadedCount(0);
    setPartnerUploadedCount(0);
    setStripPreviewUrl(null);
    setStripBlob(null);
    setSignedDownloadUrl(null);
    setUploadedToStorage(false);
    setBoothError(null);
  }, [clearScheduledWork, revokeFrozenUrls, revokeStripUrl]);

  // Subscribe to Realtime broadcast events for friend filter preview, synced countdown, uploads, and retake
  useEffect(() => {
    const unsubFilter = subscribeEvent("standard_filter", (payload) => {
      const fromId =
        typeof payload.fromParticipantId === "string"
          ? payload.fromParticipantId
          : null;
      // Never let another user's filter selection overwrite our own filter state!
      if (!fromId || fromId === participantId) return;
      if (isPhotoFilterId(payload.filter)) {
        setFriendFilter(payload.filter);
        friendFilterRef.current = payload.filter;
      }
    });

    const unsubTimer = subscribeEvent("standard_timer", (payload) => {
      if (phaseRef.current !== "ready") return;
      if (isStandardTimerSeconds(payload.countdownSeconds)) {
        setSelectedTimer(payload.countdownSeconds);
        activeTimerRef.current = payload.countdownSeconds;
      }
    });

    const unsubShootStart = subscribeEvent("standard_shoot_start", (payload) => {
      const sessionId =
        typeof payload.sessionId === "string" ? payload.sessionId : null;
      const countdownSeconds = resolveStandardTimerSeconds(
        payload.countdownSeconds,
        activeTimerRef.current,
      );
      const initiatorId =
        typeof payload.initiatorId === "string" ? payload.initiatorId : null;

      if (!sessionId) return;

      // Keep each user's own filter untouched; only sync friend's preview filter if included
      if (
        initiatorId &&
        initiatorId !== participantId &&
        isPhotoFilterId(payload.filter)
      ) {
        setFriendFilter(payload.filter);
        friendFilterRef.current = payload.filter;
      }

      clearScheduledWork();
      revokeFrozenUrls();
      revokeStripUrl();

      activeSessionRef.current = sessionId;
      activeTimerRef.current = countdownSeconds;
      uploadPromisesRef.current = [];
      uploadedKeysRef.current.clear();
      assemblingStartedRef.current = false;

      setSelectedTimer(countdownSeconds);
      setPhase("shooting");
      setCurrentPose(1);
      setCountdownValue(countdownSeconds);
      setMyFrozenFrames(Array(STANDARD_TOTAL_POSES).fill(null));
      setFriendFrozenFrames(Array(STANDARD_TOTAL_POSES).fill(null));
      setCapturedPoseCount(0);
      setLocalUploadedCount(0);
      setPartnerUploadedCount(0);
      setStripPreviewUrl(null);
      setStripBlob(null);
      setSignedDownloadUrl(null);
      setUploadedToStorage(false);
      setBoothError(null);

      if (initiatorId === participantId) {
        const poseIntervalMs = computePoseIntervalMs(countdownSeconds);

        for (let poseIndex = 1; poseIndex <= STANDARD_TOTAL_POSES; poseIndex++) {
          const delay = 250 + (poseIndex - 1) * poseIntervalMs;
          scheduleTimeout(() => {
            if (activeSessionRef.current !== sessionId) return;
            void sendEvent("standard_pose_countdown", {
              sessionId,
              poseIndex,
              countdownSeconds,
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
        const countdownSeconds = resolveStandardTimerSeconds(
          payload.countdownSeconds,
          activeTimerRef.current,
        );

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
              void captureAndUploadPose(sessionId, poseIndex).catch((err) => {
                const message =
                  err instanceof Error
                    ? err.message
                    : "Could not capture frame.";
                setBoothError(message);
                resetToReady();
              });
            }
            return;
          }

          setCountdownValue(Math.ceil(remainingMs / 1000));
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
        const uploadedSlot =
          payload.slot === 1 || payload.slot === 2 ? payload.slot : null;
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
      unsubTimer();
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
    revokeFrozenUrls,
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
    // Tell the partner what filter OUR camera is using so our half in their preview matches,
    // without ever modifying their own filter state.
    void sendEvent("standard_filter", {
      fromParticipantId: participantId,
      filter: filterId,
    });
  };

  const handleSelectTimer = (seconds: StandardTimerSeconds) => {
    if (phase !== "ready") return;
    setSelectedTimer(seconds);
    activeTimerRef.current = seconds;
    void sendEvent("standard_timer", { countdownSeconds: seconds });
  };

  const isFriendCameraReady =
    partnerCameraReady || remoteVideoReady || Boolean(fallbackFrameUrl);

  const handleStartShoot = () => {
    if (!bothConnected || cameraStatus !== "ready" || !isFriendCameraReady) {
      return;
    }
    setBoothError(null);
    const sessionId = generateSessionUuid();
    void sendEvent("standard_shoot_start", {
      sessionId,
      filter: selectedFilter,
      countdownSeconds: selectedTimer,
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
        title: "Duo Booth Photo Strip",
        files: [file],
      });
    } catch {
      // User dismissed share sheet
    }
  };

  const activeFilterDef = getPhotoFilter(selectedFilter);
  const friendFilterDef = getPhotoFilter(friendFilter);
  const canStartShoot =
    phase === "ready" &&
    bothConnected &&
    cameraStatus === "ready" &&
    isFriendCameraReady;

  // Frame index currently showing live video (0..3), or -1 when all 4 are frozen/done
  const activeFrameIndex =
    phase === "ready"
      ? 0
      : phase === "shooting"
        ? Math.max(0, Math.min(STANDARD_TOTAL_POSES - 1, currentPose - 1))
        : -1;

  const counterPoseDisplay =
    phase === "shooting"
      ? Math.max(1, currentPose)
      : phase === "result" || phase === "assembling"
        ? STANDARD_TOTAL_POSES
        : 1;

  const renderHalfContent = (frameIdx: number, halfSlot: RoomSlot) => {
    const isMyHalf = halfSlot === slot;
    const frozenUrl = isMyHalf
      ? myFrozenFrames[frameIdx]
      : friendFrozenFrames[frameIdx];

    // 1. Captured frame freezes in place!
    if (frameIdx < capturedPoseCount) {
      if (frozenUrl) {
        return (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={frozenUrl}
            alt={isMyHalf ? `Your pose ${frameIdx + 1}` : `Friend pose ${frameIdx + 1}`}
            className="h-full w-full object-cover"
          />
        );
      }
      return (
        <div className="flex h-full flex-col items-center justify-center bg-[#f6e3ea] p-2 text-center text-[#7a5d68]">
          <Check className="h-5 w-5 text-[#d94c70]" />
          <span className="mt-1 text-xs">Captured</span>
        </div>
      );
    }

    // 2. Current active frame displays LIVE VIDEO for BOTH halves with synced filter!
    if (frameIdx === activeFrameIndex) {
      if (isMyHalf) {
        if (cameraStatus === "error" && cameraError) {
          return (
            <div className="flex h-full flex-col items-center justify-center bg-[#23191e] p-3 text-center text-white">
              <CameraOff className="h-5 w-5 text-rose-300" />
              <p className="mt-1.5 text-xs font-semibold leading-tight">
                {cameraError.title}
              </p>
              <button
                type="button"
                onClick={() => void startCamera()}
                className="mt-2 inline-flex min-h-[36px] touch-manipulation items-center gap-1 rounded-lg bg-white px-2.5 py-1 text-xs font-semibold text-[#23191e]"
              >
                <RefreshCw className="h-3 w-3" />
                Retry
              </button>
            </div>
          );
        }

        return (
          <div className="relative h-full w-full bg-[#23191e]">
            <video
              ref={videoRef}
              autoPlay
              playsInline
              muted
              data-testid="local-live-video"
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
              <div className="absolute inset-0 flex flex-col items-center justify-center bg-[#23191e]/80 p-2 text-center text-white">
                <Loader2 className="h-5 w-5 animate-spin" />
                <span className="mt-1 text-xs">Starting camera…</span>
              </div>
            )}
            <span className="pointer-events-none absolute bottom-1.5 left-1.5 rounded-full bg-black/55 px-2 py-0.5 text-[11px] text-white backdrop-blur-xs">
              You
            </span>
          </div>
        );
      }

      // Friend's live WebRTC video half (or automatic Realtime relay preview if P2P UDP is blocked)
      const showRelayImg = !remoteVideoReady && Boolean(fallbackFrameUrl);

      return (
        <div className="relative h-full w-full bg-[#2b1f25]">
          <video
            ref={remoteVideoRef}
            autoPlay
            playsInline
            muted
            data-testid="remote-live-video"
            className={`h-full w-full object-cover transition-opacity duration-200 ${
              remoteVideoReady ? "opacity-100" : "opacity-0"
            }`}
            style={{
              transform: "scaleX(-1)",
              filter: friendFilterDef.cssFilter,
              WebkitFilter: friendFilterDef.cssFilter,
            }}
          />

          {showRelayImg && fallbackFrameUrl && (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={fallbackFrameUrl}
              alt="Friend live camera preview"
              data-testid="remote-relay-preview"
              className="absolute inset-0 h-full w-full object-cover"
              style={{
                filter: friendFilterDef.cssFilter,
                WebkitFilter: friendFilterDef.cssFilter,
              }}
            />
          )}

          {(remoteVideoReady || showRelayImg) && friendFilterDef.previewOverlay && (
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-0"
              style={{ background: friendFilterDef.previewOverlay }}
            />
          )}

          {!remoteVideoReady && !showRelayImg && (
            <div className="absolute inset-0 flex flex-col items-center justify-center p-2.5 text-center text-white">
              {rtcStatus === "failed" ? (
                <>
                  <VideoOff className="h-5 w-5 text-rose-300" />
                  <span className="mt-1 text-xs leading-tight text-rose-100">
                    Live video blocked
                  </span>
                  <button
                    type="button"
                    onClick={reconnectVideo}
                    className="mt-2 inline-flex min-h-[36px] touch-manipulation items-center gap-1 rounded-lg bg-white px-2.5 py-1 text-xs text-[#23191e]"
                  >
                    <RefreshCw className="h-3 w-3" />
                    Reconnect
                  </button>
                </>
              ) : (
                <>
                  <Loader2 className="h-5 w-5 animate-spin text-pink-200" />
                  <span className="mt-1 text-xs leading-tight text-pink-100">
                    {rtcStatus === "reconnecting"
                      ? "Reconnecting video…"
                      : "Connecting live video…"}
                  </span>
                </>
              )}
            </div>
          )}

          <span className="pointer-events-none absolute right-1.5 bottom-1.5 rounded-full bg-black/55 px-2 py-0.5 text-[11px] text-white backdrop-blur-xs">
            Friend
          </span>
        </div>
      );
    }

    // 3. Upcoming frames waiting cleanly
    return (
      <div className="flex h-full flex-col items-center justify-center bg-[#fdf4f7] text-[#c7a5b2]">
        <span className="font-display text-lg">
          {halfSlot === slot ? "You" : "Friend"}
        </span>
      </div>
    );
  };

  return (
    <section
      aria-labelledby="together-booth-heading"
      className="rounded-3xl border border-[#eed2dc] bg-[#fce8ef] p-4 shadow-[0_18px_48px_-22px_rgba(128,45,76,0.2)] sm:p-6 lg:p-8"
    >
      {/* Top utility bar */}
      <div className="flex flex-wrap items-center justify-between gap-2.5 pb-4">
        <button
          type="button"
          onClick={onBackToModes}
          disabled={phase === "shooting" || phase === "assembling"}
          className="inline-flex min-h-[44px] touch-manipulation items-center gap-1.5 rounded-2xl border border-[#e9c8d4] bg-white px-3.5 py-2 text-sm text-[#23191e] shadow-2xs transition hover:bg-[#fff6f9] disabled:opacity-40 sm:min-h-[38px]"
        >
          <ArrowLeft className="h-4 w-4" />
          Change mode
        </button>

        <div className="flex flex-wrap items-center gap-2">
          <span
            className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs ${
              rtcStatus === "connected" && remoteVideoReady
                ? "bg-emerald-50 text-emerald-800 ring-1 ring-emerald-200"
                : isRelayActive && fallbackFrameUrl
                  ? "bg-amber-50 text-amber-900 ring-1 ring-amber-200"
                  : rtcStatus === "failed"
                    ? "bg-rose-50 text-rose-800 ring-1 ring-rose-200"
                    : "bg-white/90 text-[#6e5a63] ring-1 ring-[#eed2dc]"
            }`}
          >
            {rtcStatus === "connected" && remoteVideoReady ? (
              <Video className="h-3.5 w-3.5 text-emerald-600" />
            ) : isRelayActive && fallbackFrameUrl ? (
              <Video className="h-3.5 w-3.5 text-amber-600" />
            ) : rtcStatus === "failed" ? (
              <VideoOff className="h-3.5 w-3.5 text-rose-600" />
            ) : (
              <Loader2 className="h-3.5 w-3.5 animate-spin text-[#d94c70]" />
            )}
            {rtcStatus === "connected" && remoteVideoReady
              ? "Live video P2P"
              : isRelayActive && fallbackFrameUrl
                ? "Live preview (relay)"
                : rtcStatus === "failed"
                  ? "Live video failed"
                  : rtcStatus === "reconnecting"
                    ? "Reconnecting video…"
                    : "Connecting video…"}
          </span>

          <span className="inline-flex items-center gap-1.5 rounded-full bg-white px-3 py-1 text-xs text-[#23191e] ring-1 ring-[#eed2dc]">
            <Timer className="h-3.5 w-3.5 text-[#d94c70]" />
            {selectedTimer}s
          </span>

          <span className="inline-flex items-center gap-1.5 rounded-full bg-white px-3 py-1 text-xs text-[#23191e] ring-1 ring-[#eed2dc]">
            <Sparkles className="h-3.5 w-3.5 text-[#d94c70]" />
            {activeFilterDef.label}
          </span>
        </div>
      </div>

      {/* Camera permission denial full guidance */}
      {cameraStatus === "error" && cameraError && (
        <div
          role="alert"
          className="mb-4 flex items-start gap-3 rounded-2xl border border-rose-200 bg-white px-4 py-3 text-sm text-rose-900"
        >
          <CameraOff className="mt-0.5 h-5 w-5 shrink-0 text-rose-600" />
          <div className="flex-1">
            <p className="font-semibold">{cameraError.title}</p>
            <p className="mt-0.5 text-xs text-rose-800">
              {cameraError.description}
            </p>
          </div>
          <button
            type="button"
            onClick={() => void startCamera()}
            className="inline-flex min-h-[44px] shrink-0 touch-manipulation items-center gap-1.5 rounded-xl bg-[#23191e] px-3.5 py-2 text-xs text-white"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Try again
          </button>
        </div>
      )}

      {/* WebRTC failure banner (clear message + Reconnect button; local capture still works!) */}
      {rtcStatus === "failed" && rtcError && phase !== "result" && (
        <div
          role="alert"
          className="mb-4 flex flex-col gap-2 rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-950 sm:flex-row sm:items-center sm:justify-between"
        >
          <div className="flex items-start gap-2.5">
            <VideoOff className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" />
            <p className="text-xs leading-relaxed sm:text-sm">{rtcError}</p>
          </div>
          <button
            type="button"
            onClick={reconnectVideo}
            className="inline-flex min-h-[44px] shrink-0 touch-manipulation items-center justify-center gap-1.5 rounded-xl bg-amber-900 px-3.5 py-2 text-xs text-white transition hover:bg-amber-800"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Reconnect video
          </button>
        </div>
      )}

      {/* Booth error banner */}
      {boothError && (
        <div
          role="alert"
          className="mb-4 flex items-start gap-2.5 rounded-2xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-900"
        >
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-600" />
          <div className="flex-1">
            <p className="font-semibold">Booth notice</p>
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

      {/* 3-Column Editorial Layout: Left ("4 POSES / 2 PEOPLE"), Center (Vertical Strip), Right (Song + 4 Progress Bars) */}
      {/* On mobile, Left moves cleanly ABOVE the strip and Right moves cleanly BELOW the strip! */}
      <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,370px)_minmax(0,1fr)] lg:gap-8">
        {/* LEFT COLUMN (Mobile: above strip) */}
        <div className="flex flex-col items-center text-center lg:sticky lg:top-6 lg:items-start lg:pt-8 lg:text-left">
          <span className="inline-flex items-center gap-1.5 rounded-full bg-white px-3.5 py-1 text-xs text-[#d94c70] shadow-2xs ring-1 ring-[#f2cad7]">
            Together Mode
          </span>

          <h2
            id="together-booth-heading"
            className="font-display mt-3 text-5xl leading-[0.95] tracking-tight text-[#23191e] sm:text-6xl"
          >
            <span className="block">4 POSES</span>
            <span className="block text-[#d94c70]">2 PEOPLE</span>
          </h2>

          <p className="mt-3 max-w-[240px] text-base leading-snug text-[#6e5a63]">
            {phase === "result"
              ? "Your full-quality strip is ready to save or retake!"
              : "See each other live inside the strip — every shot freezes in place."}
          </p>

          {/* Readiness badges */}
          <div className="mt-4 flex flex-wrap justify-center gap-2 lg:justify-start">
            <span
              className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs ${
                cameraStatus === "ready"
                  ? "bg-emerald-50 text-emerald-800 ring-1 ring-emerald-200"
                  : "bg-white text-[#6e5a63] ring-1 ring-[#eed2dc]"
              }`}
            >
              <Camera className="h-3.5 w-3.5" />
              You: {cameraStatus === "ready" ? "Ready" : "Starting…"}
            </span>
            <span
              className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs ${
                isFriendCameraReady
                  ? "bg-emerald-50 text-emerald-800 ring-1 ring-emerald-200"
                  : "bg-white text-[#6e5a63] ring-1 ring-[#eed2dc]"
              }`}
            >
              <Camera className="h-3.5 w-3.5" />
              Friend: {isFriendCameraReady ? "Ready" : "Waiting…"}
            </span>
          </div>
        </div>

        {/* CENTER COLUMN: Centered White Vertical Photo Strip with Rough Paper Edge */}
        <div className="mx-auto w-full max-w-[356px]">
          <div className="rough-paper-strip">
            <RoughPaperEdge />

            <div className="bg-white px-3.5 py-2 sm:px-4">
              {phase === "result" && stripPreviewUrl ? (
                <div className="space-y-2">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={stripPreviewUrl}
                    alt={`Combined vertical photobooth strip for room ${roomCode}`}
                    className="w-full rounded-sm"
                  />
                </div>
              ) : (
                <>
                  {/* Strip top header */}
                  <div className="mb-2 flex items-center justify-between text-xs text-[#8a6d78]">
                    <span>DUO BOOTH · TOGETHER</span>
                    <span className="font-mono text-[11px]">
                      {counterPoseDisplay}/{STANDARD_TOTAL_POSES}
                    </span>
                  </div>

                  {/* 4 Stacked Split Frames */}
                  <div className="relative space-y-2.5">
                    {[0, 1, 2, 3].map((frameIdx) => {
                      const isCurrentFrame = frameIdx === activeFrameIndex;
                      const isFrozen = frameIdx < capturedPoseCount;

                      return (
                        <div
                          key={frameIdx}
                          className={`relative isolate overflow-hidden border-2 bg-[#23191e] transition-all ${
                            isCurrentFrame
                              ? "border-[#d94c70] shadow-[0_6px_18px_-8px_rgba(217,76,112,0.5)]"
                              : isFrozen
                                ? "border-[#23191e]"
                                : "border-[#f0d8e1]"
                          }`}
                        >
                          {/* Split Frame: Left (Slot 1) | Right (Slot 2), combined 3:2 aspect so each half is 3:4 portrait */}
                          <div className="grid aspect-[3/2] w-full grid-cols-2 gap-[2px] bg-white">
                            <div className="relative h-full w-full overflow-hidden">
                              {renderHalfContent(frameIdx, 1)}
                            </div>
                            <div className="relative h-full w-full overflow-hidden">
                              {renderHalfContent(frameIdx, 2)}
                            </div>
                          </div>

                          {/* 1/4 Counter Badge on active or captured frame */}
                          <span
                            className={`pointer-events-none absolute top-2 left-2 rounded-full px-2.5 py-0.5 text-xs font-semibold backdrop-blur-xs ${
                              isCurrentFrame
                                ? "bg-[#d94c70] text-white"
                                : "bg-black/50 text-white"
                            }`}
                          >
                            {frameIdx + 1}/{STANDARD_TOTAL_POSES}
                          </span>

                          {/* Synced Countdown Overlay right over the current active frame */}
                          {isCurrentFrame &&
                            phase === "shooting" &&
                            countdownValue !== null && (
                              <div
                                aria-live="assertive"
                                className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center bg-black/20"
                              >
                                <span
                                  data-testid="together-countdown"
                                  className="font-display text-7xl text-white drop-shadow-[0_4px_18px_rgba(0,0,0,0.75)] sm:text-8xl"
                                >
                                  {countdownValue}
                                </span>
                              </div>
                            )}

                          {/* Shutter Flash Overlay on current frame */}
                          {isCurrentFrame && isFlashing && (
                            <div
                              aria-hidden="true"
                              className="pointer-events-none absolute inset-0 bg-white"
                            />
                          )}
                        </div>
                      );
                    })}

                    {/* Assembling overlay across the strip once all 4 poses are frozen */}
                    {phase === "assembling" && (
                      <div className="absolute inset-0 flex flex-col items-center justify-center rounded-lg bg-[#23191e]/80 px-5 text-center text-white backdrop-blur-xs">
                        <Loader2 className="h-8 w-8 animate-spin text-pink-300" />
                        <p className="font-display mt-3 text-2xl">
                          Developing your strip…
                        </p>
                        <p className="mt-1 text-sm text-pink-100">
                          {assemblingStatus}
                        </p>
                        <p className="mt-1 font-mono text-xs text-pink-200/80">
                          You {localUploadedCount}/{STANDARD_TOTAL_POSES} · Friend{" "}
                          {partnerUploadedCount}/{STANDARD_TOTAL_POSES}
                        </p>
                      </div>
                    )}
                  </div>

                  {/* Strip handwritten footer */}
                  <div className="pt-3 pb-1 text-center">
                    <p className="font-display text-2xl text-[#23191e]">
                      Duo Booth
                    </p>
                    <p className="text-xs text-[#8a6d78]">
                      Room {roomCode} · {activeFilterDef.label}
                    </p>
                  </div>
                </>
              )}
            </div>

            <RoughPaperEdge flip />
          </div>
        </div>

        {/* RIGHT COLUMN (Mobile: below strip) — Song Title, 4 Progress Bars, Filters & Controls */}
        <div className="flex flex-col gap-5 lg:sticky lg:top-6 lg:pt-8">
          {/* Song Title + 4 Progress Bars Card */}
          <div className="rounded-2xl border border-[#eed2dc] bg-white/95 p-4 shadow-xs">
            <div className="flex items-center gap-2.5">
              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[#fce8ef] text-[#d94c70]">
                <Music2 className="h-4 w-4" />
              </span>
              <div className="min-w-0 flex-1">
                <p className="text-xs uppercase tracking-wider text-[#8a6d78]">
                  Now playing
                </p>
                <p
                  data-testid="together-song-title"
                  className="font-display truncate text-xl leading-tight text-[#23191e]"
                >
                  {songTitle || "No song selected"}
                </p>
              </div>
            </div>

            {/* 4 Pose Progress Bars */}
            <div className="mt-4 space-y-2" aria-label="4 pose progress">
              <div className="flex items-center justify-between text-xs text-[#6e5a63]">
                <span>Pose progress</span>
                <span className="font-mono font-semibold text-[#23191e]">
                  {phase === "result"
                    ? `${STANDARD_TOTAL_POSES}/${STANDARD_TOTAL_POSES}`
                    : `${capturedPoseCount}/${STANDARD_TOTAL_POSES}`}
                </span>
              </div>

              <div className="grid grid-cols-4 gap-2">
                {[0, 1, 2, 3].map((idx) => {
                  const done =
                    phase === "result" || idx < capturedPoseCount;
                  const active =
                    phase === "shooting" && idx === currentPose - 1;
                  return (
                    <div key={idx} className="space-y-1">
                      <div className="h-2.5 w-full overflow-hidden rounded-full bg-[#f7dce6]">
                        <div
                          className={`h-full rounded-full transition-all duration-300 ${
                            done
                              ? "w-full bg-[#d94c70]"
                              : active
                                ? "w-2/3 animate-pulse bg-[#e87996]"
                                : "w-0"
                          }`}
                        />
                      </div>
                      <span className="block text-center text-[11px] text-[#8a6d78]">
                        {idx + 1}/4
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>

          {/* Primary Actions (Shoot OR Download / Retake) */}
          {phase === "result" && stripPreviewUrl ? (
            <div className="space-y-2.5 rounded-2xl border border-[#eed2dc] bg-white/95 p-4 shadow-xs">
              <button
                type="button"
                onClick={handleDownloadPng}
                className="inline-flex min-h-[50px] w-full touch-manipulation items-center justify-center gap-2 rounded-2xl bg-[#23191e] px-5 py-3 text-base text-white shadow-sm transition hover:bg-[#3a2a32]"
              >
                <Download className="h-4 w-4" />
                Download PNG
              </button>

              {canWebShareFile && (
                <button
                  type="button"
                  onClick={handleShareStrip}
                  className="inline-flex min-h-[50px] w-full touch-manipulation items-center justify-center gap-2 rounded-2xl bg-[#d94c70] px-5 py-3 text-base text-white shadow-sm transition hover:bg-[#c23f61]"
                >
                  <Share className="h-4 w-4" />
                  Save / Share Photo
                </button>
              )}

              <button
                type="button"
                onClick={handleRetake}
                className="inline-flex min-h-[48px] w-full touch-manipulation items-center justify-center gap-2 rounded-2xl border border-[#e7c9d4] bg-[#fff8fa] px-5 py-3 text-base text-[#23191e] transition hover:bg-[#fceef3]"
              >
                <RotateCcw className="h-4 w-4" />
                Retake 4 poses
              </button>

              {uploadedToStorage && (
                <p className="flex items-center justify-center gap-1.5 pt-1 text-xs text-[#7a5d68]">
                  <Lock className="h-3.5 w-3.5 text-emerald-700" />
                  Saved privately via signed URLs
                </p>
              )}
            </div>
          ) : (
            <>
              {/* Synced Countdown Timer Selector (3s default, 5s, 10s) */}
              <div className="rounded-2xl border border-[#eed2dc] bg-white/95 p-4 shadow-xs">
                <div className="flex items-center justify-between">
                  <h3 className="font-display flex items-center gap-1.5 text-lg text-[#23191e]">
                    <Timer className="h-4 w-4 text-[#d94c70]" />
                    Timer
                  </h3>
                  <span className="text-xs text-[#8a6d78]">
                    Per pose · Synced
                  </span>
                </div>

                <div
                  role="group"
                  aria-label="Countdown timer"
                  className="mt-2.5 grid grid-cols-3 gap-2"
                >
                  {STANDARD_TIMER_OPTIONS.map((seconds) => {
                    const active = selectedTimer === seconds;
                    return (
                      <button
                        key={seconds}
                        type="button"
                        onClick={() => handleSelectTimer(seconds)}
                        disabled={phase !== "ready"}
                        aria-pressed={active}
                        data-testid={`timer-option-${seconds}s`}
                        className={`flex min-h-[46px] touch-manipulation items-center justify-center rounded-xl border px-3 py-2 text-base font-semibold transition ${
                          active
                            ? "border-[#d94c70] bg-[#fceef3] text-[#d94c70] shadow-2xs"
                            : "border-[#eed2dc] bg-white text-[#23191e] hover:border-[#dbaec0]"
                        } disabled:cursor-not-allowed disabled:opacity-55`}
                      >
                        {seconds}s
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="space-y-2">
                {phase === "shooting" ? (
                  <button
                    type="button"
                    onClick={handleCancelShoot}
                    className="inline-flex min-h-[52px] w-full touch-manipulation items-center justify-center gap-2 rounded-2xl border border-[#e7c9d4] bg-white px-5 py-3 text-base text-[#23191e] transition hover:border-rose-300 hover:bg-rose-50 hover:text-rose-800"
                  >
                    <X className="h-4 w-4" />
                    Cancel shoot
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={handleStartShoot}
                    disabled={!canStartShoot}
                    className="inline-flex min-h-[54px] w-full touch-manipulation items-center justify-center gap-2 rounded-2xl bg-[#d94c70] px-5 py-3.5 text-lg text-white shadow-sm transition hover:bg-[#c23f61] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#d94c70] disabled:cursor-not-allowed disabled:bg-[#dfc2cd] disabled:text-[#7c6670]"
                  >
                    {phase === "assembling" ? (
                      <>
                        <Loader2 className="h-5 w-5 animate-spin" />
                        Building your strip…
                      </>
                    ) : (
                      <>
                        <Camera className="h-5 w-5" />
                        Start 4-pose shoot ({selectedTimer}s)
                      </>
                    )}
                  </button>
                )}

                {phase === "ready" && !canStartShoot && (
                  <p className="text-center text-xs text-[#7a5d68]">
                    {cameraStatus !== "ready"
                      ? "Enable your camera to unlock the synced shoot."
                      : !isFriendCameraReady
                        ? "Waiting for your friend to enable their camera…"
                        : "Waiting for both of you to be connected…"}
                  </p>
                )}
              </div>

              {/* Per-User Camera Filters (only affects YOUR camera!) */}
              <div className="rounded-2xl border border-[#eed2dc] bg-white/95 p-4 shadow-xs">
                <div className="flex items-center justify-between">
                  <h3 className="font-display text-lg text-[#23191e]">
                    Your filter
                  </h3>
                  <span className="text-xs text-[#8a6d78]">
                    Your camera only
                  </span>
                </div>

                <div className="mt-2.5 grid grid-cols-3 gap-2">
                  {PHOTO_FILTERS.map((filter) => {
                    const active = selectedFilter === filter.id;
                    return (
                      <button
                        key={filter.id}
                        type="button"
                        onClick={() => handleSelectFilter(filter.id)}
                        disabled={phase !== "ready"}
                        aria-pressed={active}
                        data-testid={`filter-option-${filter.id}`}
                        className={`flex min-h-[54px] touch-manipulation flex-col items-center justify-center rounded-xl border p-2 text-center transition ${
                          active
                            ? "border-[#d94c70] bg-[#fceef3] shadow-2xs"
                            : "border-[#eed2dc] bg-white hover:border-[#dbaec0]"
                        } disabled:cursor-not-allowed disabled:opacity-55`}
                      >
                        <span
                          aria-hidden="true"
                          className="h-4 w-4 rounded-full border border-black/10"
                          style={{ background: filter.swatch }}
                        />
                        <span className="mt-1 text-xs text-[#23191e]">
                          {filter.label}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            </>
          )}
        </div>
      </div>
    </section>
  );
}
