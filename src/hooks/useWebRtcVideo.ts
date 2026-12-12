"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { BroadcastHandler, ChannelStatus } from "@/hooks/useRoomPresence";
import type { RoomSlot } from "@/lib/rooms";
import { computeCenterCrop } from "@/lib/strip";
import { buildIceServers, hasTurnConfigured } from "@/lib/webrtc";

export type WebRtcStatus =
  | "idle"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "failed";

interface UseWebRtcVideoParams {
  enabled: boolean;
  localStream: MediaStream | null;
  getLocalVideoElement: () => HTMLVideoElement | null;
  participantId: string;
  slot: RoomSlot;
  bothConnected: boolean;
  channelStatus: ChannelStatus;
  sendEvent: (event: string, payload: Record<string, unknown>) => Promise<void>;
  subscribeEvent: (event: string, handler: BroadcastHandler) => () => void;
}

export interface UseWebRtcVideoResult {
  remoteStream: MediaStream | null;
  /** True once the remote WebRTC <video> has actually decoded non-empty frames (videoWidth > 0). */
  remoteVideoReady: boolean;
  remoteVideoRef: (node: HTMLVideoElement | null) => void;
  getRemoteVideoElement: () => HTMLVideoElement | null;
  /** Automatic low-bandwidth JPEG preview relay over Realtime when P2P UDP is blocked (e.g. symmetric NAT without TURN). */
  fallbackFrameUrl: string | null;
  isRelayActive: boolean;
  rtcStatus: WebRtcStatus;
  rtcError: string | null;
  reconnect: () => void;
}

const CONNECT_TIMEOUT_MS = 14_000;
const RELAY_FALLBACK_DELAY_MS = 4_000;
const RELAY_FRAME_INTERVAL_MS = 350; // ~3 fps, ~5 KB/frame
const RELAY_WIDTH = 180;
const RELAY_HEIGHT = 240;
const DISCONNECT_GRACE_MS = 3_500;
const READY_NUDGE_INTERVAL_MS = 2_200;

function generateConnectionId(): string {
  if (
    typeof window !== "undefined" &&
    typeof window.crypto?.randomUUID === "function"
  ) {
    return window.crypto.randomUUID();
  }
  return `rtc-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function getClientIceServers(): {
  iceServers: RTCIceServer[];
  turnConfigured: boolean;
} {
  const env = {
    NEXT_PUBLIC_TURN_URL: process.env.NEXT_PUBLIC_TURN_URL,
    NEXT_PUBLIC_TURN_USERNAME: process.env.NEXT_PUBLIC_TURN_USERNAME,
    NEXT_PUBLIC_TURN_CREDENTIAL: process.env.NEXT_PUBLIC_TURN_CREDENTIAL,
  };
  return {
    iceServers: buildIceServers(env),
    turnConfigured: hasTurnConfigured(env),
  };
}

/**
 * Peer-to-peer WebRTC video-only hook using Supabase Realtime Broadcast for signaling,
 * with an automatic Realtime preview relay fallback when strict NATs/firewalls block P2P UDP.
 *
 * - Slot 1 = Offerer; Slot 2 = Answerer (calls setRemoteDescription BEFORE attaching local track
 *   to avoid mismatched transceivers across Chrome & Safari).
 * - Renegotiates automatically when a user grants camera permission after initial signaling.
 * - STUN is enabled by default with optional TURN via NEXT_PUBLIC_TURN_* env vars.
 */
export function useWebRtcVideo({
  enabled,
  localStream,
  getLocalVideoElement,
  participantId,
  slot,
  bothConnected,
  channelStatus,
  sendEvent,
  subscribeEvent,
}: UseWebRtcVideoParams): UseWebRtcVideoResult {
  const [remoteStream, setRemoteStream] = useState<MediaStream | null>(null);
  const [remoteVideoReady, setRemoteVideoReady] = useState(false);
  const [fallbackFrameUrl, setFallbackFrameUrl] = useState<string | null>(null);
  const [isRelayActive, setIsRelayActive] = useState(false);
  const [rtcStatus, setRtcStatus] = useState<WebRtcStatus>("idle");
  const [rtcError, setRtcError] = useState<string | null>(null);

  const pcRef = useRef<RTCPeerConnection | null>(null);
  const connectionIdRef = useRef<string | null>(null);
  const sentVideoTrackRef = useRef<boolean>(false);
  const pendingCandidatesRef = useRef<RTCIceCandidateInit[]>([]);
  const localStreamRef = useRef<MediaStream | null>(localStream);
  const remoteStreamRef = useRef<MediaStream | null>(null);
  const remoteVideoReadyRef = useRef<boolean>(false);
  const remoteVideoElRef = useRef<HTMLVideoElement | null>(null);
  const videoCleanupRef = useRef<(() => void) | null>(null);
  const connectTimerRef = useRef<number | null>(null);
  const disconnectTimerRef = useRef<number | null>(null);
  const relayCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const rtcStatusRef = useRef<WebRtcStatus>("idle");
  const mountedRef = useRef(true);

  useEffect(() => {
    rtcStatusRef.current = rtcStatus;
  }, [rtcStatus]);

  const clearTimers = useCallback(() => {
    if (connectTimerRef.current !== null) {
      window.clearTimeout(connectTimerRef.current);
      connectTimerRef.current = null;
    }
    if (disconnectTimerRef.current !== null) {
      window.clearTimeout(disconnectTimerRef.current);
      disconnectTimerRef.current = null;
    }
  }, []);

  const attachRemoteToVideo = useCallback(
    async (video: HTMLVideoElement, stream: MediaStream | null) => {
      if (videoCleanupRef.current) {
        videoCleanupRef.current();
        videoCleanupRef.current = null;
      }

      if (!stream) {
        video.srcObject = null;
        return;
      }

      const markReadyIfHasPixels = () => {
        if (
          mountedRef.current &&
          video.videoWidth > 0 &&
          video.videoHeight > 0 &&
          remoteStreamRef.current === stream
        ) {
          remoteVideoReadyRef.current = true;
          setRemoteVideoReady(true);
          setFallbackFrameUrl(null);
          setIsRelayActive(false);
        }
      };

      video.addEventListener("loadeddata", markReadyIfHasPixels);
      video.addEventListener("playing", markReadyIfHasPixels);
      video.addEventListener("resize", markReadyIfHasPixels);
      videoCleanupRef.current = () => {
        video.removeEventListener("loadeddata", markReadyIfHasPixels);
        video.removeEventListener("playing", markReadyIfHasPixels);
        video.removeEventListener("resize", markReadyIfHasPixels);
      };

      video.defaultMuted = true;
      video.muted = true;
      video.playsInline = true;
      video.autoplay = true;
      video.setAttribute("playsinline", "true");
      video.setAttribute("webkit-playsinline", "true");
      if (video.srcObject !== stream) {
        video.srcObject = stream;
      }
      try {
        await video.play();
      } catch {
        // Ignore transient autoplay errors during frame transitions
      }
      markReadyIfHasPixels();
    },
    [],
  );

  const remoteVideoRef = useCallback(
    (node: HTMLVideoElement | null) => {
      if (!node && videoCleanupRef.current) {
        videoCleanupRef.current();
        videoCleanupRef.current = null;
      }
      remoteVideoElRef.current = node;
      if (node && remoteStreamRef.current) {
        void attachRemoteToVideo(node, remoteStreamRef.current);
      }
    },
    [attachRemoteToVideo],
  );

  const getRemoteVideoElement = useCallback(() => remoteVideoElRef.current, []);

  const closePeerConnection = useCallback(() => {
    clearTimers();
    const pc = pcRef.current;
    pcRef.current = null;
    connectionIdRef.current = null;
    sentVideoTrackRef.current = false;
    pendingCandidatesRef.current = [];
    if (pc) {
      pc.onicecandidate = null;
      pc.ontrack = null;
      pc.oniceconnectionstatechange = null;
      pc.onconnectionstatechange = null;
      try {
        pc.close();
      } catch {
        // Ignore close errors
      }
    }
    remoteStreamRef.current = null;
    remoteVideoReadyRef.current = false;
    if (videoCleanupRef.current) {
      videoCleanupRef.current();
      videoCleanupRef.current = null;
    }
    if (mountedRef.current) {
      setRemoteStream(null);
      setRemoteVideoReady(false);
    }
  }, [clearTimers]);

  const failConnection = useCallback(
    (reason?: string) => {
      clearTimers();
      if (!mountedRef.current) return;
      const { turnConfigured } = getClientIceServers();
      setRtcStatus("failed");
      setRtcError(
        reason ??
          (turnConfigured
            ? "Direct P2P video couldn't connect — switched to live preview relay. Photos still capture locally at full quality."
            : "Direct P2P video is blocked on this network (a TURN server enables full 30fps P2P). Showing live preview relay — photos still capture locally at full quality."),
      );
    },
    [clearTimers],
  );

  const createPeerConnection = useCallback(
    (connId: string, attachLocalImmediately: boolean): RTCPeerConnection | null => {
      if (
        typeof window === "undefined" ||
        typeof RTCPeerConnection === "undefined"
      ) {
        failConnection("This browser does not support WebRTC live video.");
        return null;
      }

      closePeerConnection();

      const { iceServers } = getClientIceServers();
      const pc = new RTCPeerConnection({ iceServers });
      pcRef.current = pc;
      connectionIdRef.current = connId;
      pendingCandidatesRef.current = [];
      sentVideoTrackRef.current = false;

      // Offerer attaches local video (or sendrecv transceiver) before createOffer.
      // Answerer attaches local video AFTER setRemoteDescription(offer) so transceivers match 1:1.
      if (attachLocalImmediately) {
        const stream = localStreamRef.current;
        const videoTrack = stream?.getVideoTracks()[0];
        if (stream && videoTrack) {
          pc.addTrack(videoTrack, stream);
          sentVideoTrackRef.current = true;
        } else {
          pc.addTransceiver("video", { direction: "sendrecv" });
        }
      }

      pc.onicecandidate = (event) => {
        if (!event.candidate || pcRef.current !== pc) return;
        void sendEvent("rtc_ice_candidate", {
          fromParticipantId: participantId,
          connectionId: connId,
          candidate: event.candidate.toJSON(),
        });
      };

      pc.ontrack = (event) => {
        if (pcRef.current !== pc || !mountedRef.current) return;
        if (event.track.kind !== "video") return;

        const incomingStream =
          event.streams && event.streams[0]
            ? event.streams[0]
            : new MediaStream([event.track]);

        remoteStreamRef.current = incomingStream;
        setRemoteStream(incomingStream);
        if (remoteVideoElRef.current) {
          void attachRemoteToVideo(remoteVideoElRef.current, incomingStream);
        }
      };

      const handleStateChange = () => {
        if (pcRef.current !== pc || !mountedRef.current) return;
        const ice = pc.iceConnectionState;
        const conn = pc.connectionState;

        if (
          ice === "connected" ||
          ice === "completed" ||
          conn === "connected"
        ) {
          clearTimers();
          setRtcStatus("connected");
          setRtcError(null);
          return;
        }

        if (ice === "disconnected" || conn === "disconnected") {
          setRtcStatus("reconnecting");
          if (disconnectTimerRef.current === null) {
            disconnectTimerRef.current = window.setTimeout(() => {
              disconnectTimerRef.current = null;
              if (
                pcRef.current === pc &&
                (pc.iceConnectionState === "disconnected" ||
                  pc.connectionState === "disconnected")
              ) {
                void sendEvent("rtc_restart", {
                  fromParticipantId: participantId,
                });
              }
            }, DISCONNECT_GRACE_MS);
          }
          return;
        }

        if (ice === "failed" || conn === "failed") {
          failConnection();
        }
      };

      pc.oniceconnectionstatechange = handleStateChange;
      pc.onconnectionstatechange = handleStateChange;

      connectTimerRef.current = window.setTimeout(() => {
        if (
          pcRef.current === pc &&
          pc.iceConnectionState !== "connected" &&
          pc.iceConnectionState !== "completed" &&
          pc.connectionState !== "connected"
        ) {
          failConnection();
        }
      }, CONNECT_TIMEOUT_MS);

      return pc;
    },
    [
      closePeerConnection,
      failConnection,
      sendEvent,
      participantId,
      attachRemoteToVideo,
      clearTimers,
    ],
  );

  const flushPendingCandidates = useCallback(async (pc: RTCPeerConnection) => {
    const queued = pendingCandidatesRef.current.splice(0);
    for (const candidate of queued) {
      try {
        await pc.addIceCandidate(new RTCIceCandidate(candidate));
      } catch {
        // Ignore stale candidates after negotiation reset
      }
    }
  }, []);

  // Slot 1 initiates a clean P2P offer
  const initiateOffer = useCallback(async () => {
    if (!enabled || !bothConnected || slot !== 1) return;

    const connId = generateConnectionId();
    setRtcStatus("connecting");
    setRtcError(null);

    const pc = createPeerConnection(connId, true);
    if (!pc) return;

    try {
      const offer = await pc.createOffer({
        offerToReceiveVideo: true,
        offerToReceiveAudio: false,
      });
      if (pcRef.current !== pc) return;
      await pc.setLocalDescription(offer);
      if (pcRef.current !== pc) return;

      await sendEvent("rtc_offer", {
        fromParticipantId: participantId,
        connectionId: connId,
        sdp: offer,
      });
    } catch (err) {
      console.error("[DuoBooth WebRTC] Offer error:", err);
      if (pcRef.current === pc) {
        failConnection(
          "Could not start direct P2P video. Using live preview relay — tap Reconnect video to retry.",
        );
      }
    }
  }, [
    enabled,
    bothConnected,
    slot,
    createPeerConnection,
    sendEvent,
    participantId,
    failConnection,
  ]);

  // Keep localStream ref synced. If the camera was granted AFTER initial signaling,
  // attach it via replaceTrack AND trigger a clean renegotiation so both peers definitely sendrecv!
  useEffect(() => {
    localStreamRef.current = localStream;
    const pc = pcRef.current;
    const videoTrack = localStream?.getVideoTracks()[0];

    if (!pc || !videoTrack) {
      return;
    }

    const videoTransceiver = pc
      .getTransceivers()
      .find(
        (t) =>
          t.sender.track?.kind === "video" ||
          t.receiver.track?.kind === "video",
      );

    if (videoTransceiver) {
      if (videoTransceiver.direction !== "sendrecv") {
        videoTransceiver.direction = "sendrecv";
      }
      void videoTransceiver.sender
        .replaceTrack(videoTrack)
        .then(() => {
          const hadSentBefore = sentVideoTrackRef.current;
          sentVideoTrackRef.current = true;
          // If this peer originally negotiated without a track, renegotiate cleanly so
          // the remote browser's ontrack fires reliably (especially on Safari/iOS).
          if (!hadSentBefore && enabled && bothConnected) {
            void sendEvent("rtc_restart", { fromParticipantId: participantId });
          }
        })
        .catch(() => {
          void sendEvent("rtc_restart", { fromParticipantId: participantId });
        });
    } else if (enabled && bothConnected) {
      void sendEvent("rtc_restart", { fromParticipantId: participantId });
    }
  }, [localStream, enabled, bothConnected, sendEvent, participantId]);

  // Subscribe to WebRTC signaling messages on Supabase Realtime Broadcast
  useEffect(() => {
    if (!enabled || !bothConnected) {
      closePeerConnection();
      setRtcStatus("idle");
      setRtcError(null);
      setFallbackFrameUrl(null);
      setIsRelayActive(false);
      return;
    }

    const unsubReady = subscribeEvent("rtc_ready", (payload) => {
      const fromId =
        typeof payload.fromParticipantId === "string"
          ? payload.fromParticipantId
          : null;
      if (!fromId || fromId === participantId) return;

      if (slot === 1) {
        void initiateOffer();
      }
    });

    const unsubRestart = subscribeEvent("rtc_restart", () => {
      if (slot === 1) {
        void initiateOffer();
      } else {
        setRtcStatus("reconnecting");
        setRtcError(null);
      }
    });

    const unsubOffer = subscribeEvent("rtc_offer", async (payload) => {
      const fromId =
        typeof payload.fromParticipantId === "string"
          ? payload.fromParticipantId
          : null;
      const connId =
        typeof payload.connectionId === "string" ? payload.connectionId : null;
      const sdp = payload.sdp as RTCSessionDescriptionInit | undefined;

      if (
        !fromId ||
        fromId === participantId ||
        !connId ||
        !sdp ||
        slot !== 2
      ) {
        return;
      }

      setRtcStatus("connecting");
      setRtcError(null);

      // Answerer: create PC WITHOUT pre-adding transceivers, apply remote offer FIRST,
      // then attach local video track onto the exact offered video transceiver.
      const pc = createPeerConnection(connId, false);
      if (!pc) return;

      try {
        await pc.setRemoteDescription(new RTCSessionDescription(sdp));
        if (pcRef.current !== pc) return;

        const stream = localStreamRef.current;
        const videoTrack = stream?.getVideoTracks()[0];
        const offeredVideoTransceiver = pc
          .getTransceivers()
          .find((t) => t.receiver.track?.kind === "video");

        if (offeredVideoTransceiver) {
          offeredVideoTransceiver.direction = "sendrecv";
          if (videoTrack) {
            await offeredVideoTransceiver.sender.replaceTrack(videoTrack);
            sentVideoTrackRef.current = true;
          }
        } else if (stream && videoTrack) {
          pc.addTrack(videoTrack, stream);
          sentVideoTrackRef.current = true;
        }

        await flushPendingCandidates(pc);

        const answer = await pc.createAnswer();
        if (pcRef.current !== pc) return;
        await pc.setLocalDescription(answer);
        if (pcRef.current !== pc) return;

        await sendEvent("rtc_answer", {
          fromParticipantId: participantId,
          connectionId: connId,
          sdp: answer,
        });
      } catch (err) {
        console.error("[DuoBooth WebRTC] Answer error:", err);
        if (pcRef.current === pc) {
          failConnection(
            "Could not answer direct P2P video. Using live preview relay — tap Reconnect video to retry.",
          );
        }
      }
    });

    const unsubAnswer = subscribeEvent("rtc_answer", async (payload) => {
      const fromId =
        typeof payload.fromParticipantId === "string"
          ? payload.fromParticipantId
          : null;
      const connId =
        typeof payload.connectionId === "string" ? payload.connectionId : null;
      const sdp = payload.sdp as RTCSessionDescriptionInit | undefined;

      if (
        !fromId ||
        fromId === participantId ||
        !connId ||
        !sdp ||
        slot !== 1
      ) {
        return;
      }

      const pc = pcRef.current;
      if (!pc || connectionIdRef.current !== connId) return;

      try {
        await pc.setRemoteDescription(new RTCSessionDescription(sdp));
        if (pcRef.current !== pc) return;
        await flushPendingCandidates(pc);
      } catch (err) {
        console.error("[DuoBooth WebRTC] Set answer error:", err);
      }
    });

    const unsubCandidate = subscribeEvent(
      "rtc_ice_candidate",
      async (payload) => {
        const fromId =
          typeof payload.fromParticipantId === "string"
            ? payload.fromParticipantId
            : null;
        const connId =
          typeof payload.connectionId === "string" ? payload.connectionId : null;
        const candidate = payload.candidate as RTCIceCandidateInit | undefined;

        if (!fromId || fromId === participantId || !connId || !candidate) {
          return;
        }

        const pc = pcRef.current;
        if (!pc || connectionIdRef.current !== connId) {
          return;
        }

        if (!pc.remoteDescription) {
          pendingCandidatesRef.current.push(candidate);
          return;
        }

        try {
          await pc.addIceCandidate(new RTCIceCandidate(candidate));
        } catch {
          // Ignore stale ICE candidates
        }
      },
    );

    // Receive live preview fallback frames whenever P2P isn't connected
    const unsubPreviewFrame = subscribeEvent("rtc_preview_frame", (payload) => {
      const fromId =
        typeof payload.fromParticipantId === "string"
          ? payload.fromParticipantId
          : null;
      const dataUrl =
        typeof payload.dataUrl === "string" ? payload.dataUrl : null;
      if (!fromId || fromId === participantId || !dataUrl) return;
      if (!dataUrl.startsWith("data:image/jpeg;base64,")) return;

      // Ignore relay frames once direct WebRTC P2P is connected and actually painting video frames
      if (rtcStatusRef.current === "connected" && remoteVideoReadyRef.current) {
        return;
      }
      setFallbackFrameUrl(dataUrl);
      setIsRelayActive(true);
    });

    // Announce readiness immediately so either mount order connects cleanly
    setRtcStatus("connecting");
    setRtcError(null);
    void sendEvent("rtc_ready", {
      fromParticipantId: participantId,
      fromSlot: slot,
    });

    let nudgeCount = 0;
    const nudgeInterval: number | null =
      slot === 2
        ? window.setInterval(() => {
            if (
              rtcStatusRef.current === "connected" ||
              rtcStatusRef.current === "failed" ||
              pcRef.current !== null ||
              nudgeCount >= 5
            ) {
              if (nudgeInterval !== null) {
                window.clearInterval(nudgeInterval);
              }
              return;
            }
            nudgeCount += 1;
            void sendEvent("rtc_ready", {
              fromParticipantId: participantId,
              fromSlot: slot,
            });
          }, READY_NUDGE_INTERVAL_MS)
        : null;

    return () => {
      if (nudgeInterval !== null) {
        window.clearInterval(nudgeInterval);
      }
      unsubReady();
      unsubRestart();
      unsubOffer();
      unsubAnswer();
      unsubCandidate();
      unsubPreviewFrame();
      closePeerConnection();
    };
  }, [
    enabled,
    bothConnected,
    participantId,
    slot,
    subscribeEvent,
    sendEvent,
    initiateOffer,
    createPeerConnection,
    flushPendingCandidates,
    failConnection,
    closePeerConnection,
  ]);

  // Automatic Realtime preview relay sender: only runs if WebRTC P2P hasn't delivered
  // live video frames after RELAY_FALLBACK_DELAY_MS (or failed/reconnecting), stopping immediately once P2P plays.
  const shouldSendRelay =
    enabled &&
    bothConnected &&
    channelStatus === "connected" &&
    Boolean(localStream) &&
    !(rtcStatus === "connected" && remoteVideoReady);

  useEffect(() => {
    if (!shouldSendRelay) return;

    let intervalId: number | null = null;
    const delayMs =
      rtcStatus === "failed" || rtcStatus === "reconnecting"
        ? 200
        : RELAY_FALLBACK_DELAY_MS;

    const startTimer = window.setTimeout(() => {
      intervalId = window.setInterval(() => {
        if (rtcStatusRef.current === "connected" && remoteVideoReadyRef.current) {
          return;
        }
        const video = getLocalVideoElement();
        if (!video || !video.videoWidth || !video.videoHeight) return;

        let canvas = relayCanvasRef.current;
        if (!canvas) {
          canvas = document.createElement("canvas");
          canvas.width = RELAY_WIDTH;
          canvas.height = RELAY_HEIGHT;
          relayCanvasRef.current = canvas;
        }
        const ctx = canvas.getContext("2d");
        if (!ctx) return;

        const { sx, sy, sw, sh } = computeCenterCrop(
          video.videoWidth,
          video.videoHeight,
          RELAY_WIDTH,
          RELAY_HEIGHT,
        );

        ctx.save();
        ctx.translate(RELAY_WIDTH, 0);
        ctx.scale(-1, 1);
        ctx.drawImage(
          video,
          sx,
          sy,
          sw,
          sh,
          0,
          0,
          RELAY_WIDTH,
          RELAY_HEIGHT,
        );
        ctx.restore();

        const dataUrl = canvas.toDataURL("image/jpeg", 0.5);
        void sendEvent("rtc_preview_frame", {
          fromParticipantId: participantId,
          dataUrl,
        });
      }, RELAY_FRAME_INTERVAL_MS);
    }, delayMs);

    return () => {
      window.clearTimeout(startTimer);
      if (intervalId !== null) {
        window.clearInterval(intervalId);
      }
    };
  }, [
    shouldSendRelay,
    rtcStatus,
    getLocalVideoElement,
    sendEvent,
    participantId,
  ]);

  // Trigger clean renegotiation if Realtime reconnects while video is degraded/failed
  useEffect(() => {
    if (
      enabled &&
      bothConnected &&
      channelStatus === "connected" &&
      (rtcStatusRef.current === "reconnecting" ||
        rtcStatusRef.current === "failed")
    ) {
      void sendEvent("rtc_restart", { fromParticipantId: participantId });
    }
  }, [enabled, bothConnected, channelStatus, sendEvent, participantId]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      closePeerConnection();
    };
  }, [closePeerConnection]);

  const reconnect = useCallback(() => {
    if (!enabled || !bothConnected) return;
    setRtcError(null);
    setRtcStatus("reconnecting");
    void sendEvent("rtc_restart", { fromParticipantId: participantId });
  }, [enabled, bothConnected, sendEvent, participantId]);

  return {
    remoteStream,
    remoteVideoReady,
    remoteVideoRef,
    getRemoteVideoElement,
    fallbackFrameUrl,
    isRelayActive,
    rtcStatus,
    rtcError,
    reconnect,
  };
}
