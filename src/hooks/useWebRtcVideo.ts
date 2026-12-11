"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { BroadcastHandler, ChannelStatus } from "@/hooks/useRoomPresence";
import type { RoomSlot } from "@/lib/rooms";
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
  participantId: string;
  slot: RoomSlot;
  bothConnected: boolean;
  channelStatus: ChannelStatus;
  sendEvent: (event: string, payload: Record<string, unknown>) => Promise<void>;
  subscribeEvent: (event: string, handler: BroadcastHandler) => () => void;
}

export interface UseWebRtcVideoResult {
  remoteStream: MediaStream | null;
  remoteVideoRef: (node: HTMLVideoElement | null) => void;
  getRemoteVideoElement: () => HTMLVideoElement | null;
  rtcStatus: WebRtcStatus;
  rtcError: string | null;
  reconnect: () => void;
}

const CONNECT_TIMEOUT_MS = 16_000;
const DISCONNECT_GRACE_MS = 3_500;
const READY_NUDGE_INTERVAL_MS = 2_500;

function generateConnectionId(): string {
  if (typeof window !== "undefined" && typeof window.crypto?.randomUUID === "function") {
    return window.crypto.randomUUID();
  }
  return `rtc-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function getClientIceServers(): { iceServers: RTCIceServer[]; turnConfigured: boolean } {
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
 * Peer-to-peer WebRTC video-only hook using Supabase Realtime Broadcast for signaling.
 *
 * - Slot 1 acts as deterministic offerer; Slot 2 acts as answerer (zero glare).
 * - STUN is enabled by default with optional TURN via NEXT_PUBLIC_TURN_* env vars.
 * - Handles page refreshes, track swaps, ICE candidate buffering, automatic reconnect,
 *   and surfaces a clear error message + manual reconnect if P2P cannot be established.
 */
export function useWebRtcVideo({
  enabled,
  localStream,
  participantId,
  slot,
  bothConnected,
  channelStatus,
  sendEvent,
  subscribeEvent,
}: UseWebRtcVideoParams): UseWebRtcVideoResult {
  const [remoteStream, setRemoteStream] = useState<MediaStream | null>(null);
  const [rtcStatus, setRtcStatus] = useState<WebRtcStatus>("idle");
  const [rtcError, setRtcError] = useState<string | null>(null);

  const pcRef = useRef<RTCPeerConnection | null>(null);
  const connectionIdRef = useRef<string | null>(null);
  const pendingCandidatesRef = useRef<RTCIceCandidateInit[]>([]);
  const localStreamRef = useRef<MediaStream | null>(localStream);
  const remoteStreamRef = useRef<MediaStream | null>(null);
  const remoteVideoElRef = useRef<HTMLVideoElement | null>(null);
  const connectTimerRef = useRef<number | null>(null);
  const disconnectTimerRef = useRef<number | null>(null);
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
      if (!stream) {
        video.srcObject = null;
        return;
      }
      if (video.srcObject !== stream) {
        video.srcObject = stream;
      }
      video.muted = true;
      video.playsInline = true;
      video.setAttribute("playsinline", "true");
      video.setAttribute("webkit-playsinline", "true");
      try {
        await video.play();
      } catch {
        // Ignore transient autoplay promises on video element swap
      }
    },
    [],
  );

  const remoteVideoRef = useCallback(
    (node: HTMLVideoElement | null) => {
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
    if (mountedRef.current) {
      setRemoteStream(null);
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
            ? "Could not establish live video with your friend. Tap Reconnect video to retry — photos still capture locally at full quality."
            : "Live video could not connect directly on this network (a TURN server may be needed). Tap Reconnect video to retry — your photos still capture locally at full quality."),
      );
    },
    [clearTimers],
  );

  const createPeerConnection = useCallback(
    (connId: string): RTCPeerConnection | null => {
      if (typeof window === "undefined" || typeof RTCPeerConnection === "undefined") {
        failConnection("This browser does not support WebRTC live video.");
        return null;
      }

      closePeerConnection();

      const { iceServers } = getClientIceServers();
      const pc = new RTCPeerConnection({ iceServers });
      pcRef.current = pc;
      connectionIdRef.current = connId;
      pendingCandidatesRef.current = [];

      // Attach video-only track (or sendrecv video transceiver if camera isn't ready yet)
      const stream = localStreamRef.current;
      const videoTrack = stream?.getVideoTracks()[0];
      if (stream && videoTrack) {
        pc.addTrack(videoTrack, stream);
      } else {
        pc.addTransceiver("video", { direction: "sendrecv" });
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

      // Guard against hanging in "connecting" forever behind symmetric NATs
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

    const pc = createPeerConnection(connId);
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
        failConnection("Could not start live video call. Tap Reconnect video to retry.");
      }
    }
  }, [enabled, bothConnected, slot, createPeerConnection, sendEvent, participantId, failConnection]);

  // Keep localStream ref synced and hot-swap the outgoing video track if camera finishes after P2P setup
  useEffect(() => {
    localStreamRef.current = localStream;
    const pc = pcRef.current;
    const videoTrack = localStream?.getVideoTracks()[0];

    if (!pc || !videoTrack) {
      return;
    }

    const videoSender = pc
      .getSenders()
      .find((sender) => sender.track?.kind === "video" || !sender.track);

    if (videoSender) {
      void videoSender.replaceTrack(videoTrack).catch(() => {
        // Fall back to fresh negotiation if replaceTrack fails
        void sendEvent("rtc_restart", { fromParticipantId: participantId });
      });
    }
  }, [localStream, sendEvent, participantId]);

  // Subscribe to WebRTC signaling messages on Supabase Realtime Broadcast
  useEffect(() => {
    if (!enabled || !bothConnected) {
      closePeerConnection();
      setRtcStatus("idle");
      setRtcError(null);
      return;
    }

    const unsubReady = subscribeEvent("rtc_ready", (payload) => {
      const fromId =
        typeof payload.fromParticipantId === "string"
          ? payload.fromParticipantId
          : null;
      if (!fromId || fromId === participantId) return;

      // Slot 1 responds to Slot 2's readiness by creating a fresh offer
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

      if (!fromId || fromId === participantId || !connId || !sdp || slot !== 2) {
        return;
      }

      setRtcStatus("connecting");
      setRtcError(null);

      const pc = createPeerConnection(connId);
      if (!pc) return;

      try {
        await pc.setRemoteDescription(new RTCSessionDescription(sdp));
        if (pcRef.current !== pc) return;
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
          failConnection("Could not answer live video connection. Tap Reconnect video to retry.");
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

    // Announce readiness immediately so either mount order (Host first or Guest first) connects
    setRtcStatus("connecting");
    setRtcError(null);
    void sendEvent("rtc_ready", {
      fromParticipantId: participantId,
      fromSlot: slot,
    });

    // If Slot 2 hasn't received an offer yet (e.g. Slot 1 was still mounting/refreshing), nudge gently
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

  // Trigger clean renegotiation if Realtime reconnects while video is degraded/failed
  useEffect(() => {
    if (
      enabled &&
      bothConnected &&
      channelStatus === "connected" &&
      (rtcStatusRef.current === "reconnecting" || rtcStatusRef.current === "failed")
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
    remoteVideoRef,
    getRemoteVideoElement,
    rtcStatus,
    rtcError,
    reconnect,
  };
}
