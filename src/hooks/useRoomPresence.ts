"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { RealtimeChannel } from "@supabase/supabase-js";
import {
  getRoomChannelName,
  type RoomMode,
  type RoomSlot,
} from "@/lib/rooms";
import {
  getSupabaseBrowserClient,
  isSupabaseBrowserConfigured,
} from "@/lib/supabase/client";

export type ChannelStatus =
  | "idle"
  | "connecting"
  | "connected"
  | "disconnected"
  | "error";

export type PartnerStatus = "waiting" | "connected" | "disconnected";

export interface PresentParticipant {
  participantId: string;
  slot: RoomSlot;
  joinedAt: string;
  cameraReady: boolean;
  musicReadyKey: string | null;
}

export interface PresenceEventNotice {
  type: "partner_joined" | "partner_left" | "self_disconnected" | "self_connected";
  message: string;
  timestamp: number;
}

export type BroadcastHandler = (payload: Record<string, unknown>) => void;

interface UseRoomPresenceParams {
  roomCode: string | null;
  participantId: string | null;
  slot: RoomSlot | null;
  initialMode: RoomMode | null;
}

export interface UseRoomPresenceResult {
  channelStatus: ChannelStatus;
  partnerStatus: PartnerStatus;
  partnerCameraReady: boolean;
  partnerMusicReadyKey: string | null;
  participants: PresentParticipant[];
  presentCount: number;
  bothConnected: boolean;
  selectedMode: RoomMode | null;
  lastNotice: PresenceEventNotice | null;
  broadcastMode: (mode: RoomMode | null) => Promise<void>;
  setCameraReady: (ready: boolean) => Promise<void>;
  setMusicReadyKey: (readyKey: string | null) => Promise<void>;
  sendEvent: (event: string, payload: Record<string, unknown>) => Promise<void>;
  subscribeEvent: (event: string, handler: BroadcastHandler) => () => void;
  disconnect: () => Promise<void>;
}

function parsePresenceEntries(
  state: Record<string, Array<Record<string, unknown>>>,
): PresentParticipant[] {
  const byId = new Map<string, PresentParticipant>();

  for (const [key, metas] of Object.entries(state)) {
    if (!Array.isArray(metas) || metas.length === 0) continue;
    const latestMeta = metas[metas.length - 1];
    const participantId =
      typeof latestMeta?.participantId === "string"
        ? latestMeta.participantId
        : key;
    const rawSlot = latestMeta?.slot;
    const slot: RoomSlot = rawSlot === 2 ? 2 : 1;
    const joinedAt =
      typeof latestMeta?.joinedAt === "string"
        ? latestMeta.joinedAt
        : new Date().toISOString();
    // During quick refreshes, Presence may briefly hold both old and new metas;
    // treat camera as ready if any active meta for this participant reports ready.
    const cameraReady = metas.some((m) => Boolean(m?.cameraReady));
    let musicReadyKey: string | null = null;
    for (let i = metas.length - 1; i >= 0; i--) {
      const candidate = metas[i]?.musicReadyKey;
      if (typeof candidate === "string" && candidate.length > 0) {
        musicReadyKey = candidate;
        break;
      }
    }

    if (!byId.has(participantId)) {
      byId.set(participantId, {
        participantId,
        slot,
        joinedAt,
        cameraReady,
        musicReadyKey,
      });
    }
  }

  return Array.from(byId.values()).sort((a, b) => a.slot - b.slot);
}

const ROOM_BROADCAST_EVENTS = [
  "standard_filter",
  "standard_timer",
  "standard_shoot_start",
  "standard_pose_countdown",
  "standard_frame_uploaded",
  "standard_strip_ready",
  "standard_retake",
  "standard_shoot_cancel",
  "couple_state_changed",
  "couple_strip_ready",
  "music_updated",
  "music_play_sync",
  "music_pause_sync",
  "music_embed_error",
  "rtc_ready",
  "rtc_offer",
  "rtc_answer",
  "rtc_ice_candidate",
  "rtc_restart",
  "rtc_preview_frame",
] as const;

export function useRoomPresence({
  roomCode,
  participantId,
  slot,
  initialMode,
}: UseRoomPresenceParams): UseRoomPresenceResult {
  const [channelStatus, setChannelStatus] = useState<ChannelStatus>("idle");
  const [participants, setParticipants] = useState<PresentParticipant[]>([]);
  const [partnerEverJoined, setPartnerEverJoined] = useState(false);
  const [selectedMode, setSelectedMode] = useState<RoomMode | null>(initialMode);
  const [lastNotice, setLastNotice] = useState<PresenceEventNotice | null>(null);

  const channelRef = useRef<RealtimeChannel | null>(null);
  const partnerConnectedRef = useRef(false);
  const joinedAtRef = useRef<string>(new Date().toISOString());
  const cameraReadyRef = useRef<boolean>(false);
  const musicReadyKeyRef = useRef<string | null>(null);
  const lastTrackedSnapshotRef = useRef<string | null>(null);
  const trackTimerRef = useRef<number | null>(null);
  const listenersRef = useRef<Map<string, Set<BroadcastHandler>>>(new Map());

  const clearTrackTimer = useCallback(() => {
    if (trackTimerRef.current !== null) {
      window.clearTimeout(trackTimerRef.current);
      trackTimerRef.current = null;
    }
  }, []);

  // Sync initialMode when entering a room that already has a saved mode
  useEffect(() => {
    setSelectedMode(initialMode);
  }, [initialMode, roomCode]);

  const disconnect = useCallback(async () => {
    clearTrackTimer();
    lastTrackedSnapshotRef.current = null;
    const channel = channelRef.current;
    channelRef.current = null;
    if (!channel) return;

    try {
      await channel.untrack();
    } catch {
      // Ignore untrack failures if already disconnected
    }

    try {
      const supabase = getSupabaseBrowserClient();
      await supabase.removeChannel(channel);
    } catch {
      // Ignore cleanup errors
    }
  }, [clearTrackTimer]);

  useEffect(() => {
    if (!roomCode || !participantId || !slot) {
      setChannelStatus("idle");
      setParticipants([]);
      setPartnerEverJoined(false);
      setLastNotice(null);
      partnerConnectedRef.current = false;
      cameraReadyRef.current = false;
      musicReadyKeyRef.current = null;
      return;
    }

    if (!isSupabaseBrowserConfigured()) {
      setChannelStatus("error");
      return;
    }

    let cancelled = false;
    const supabase = getSupabaseBrowserClient();
    const channelName = getRoomChannelName(roomCode);
    joinedAtRef.current = new Date().toISOString();

    setChannelStatus("connecting");
    setParticipants([]);
    setPartnerEverJoined(false);
    setLastNotice(null);
    partnerConnectedRef.current = false;

    // `broadcast.self: true` delivers synced events (like shoot countdown triggers)
    // through the Realtime server to BOTH clients at the same moment.
    const channel = supabase.channel(channelName, {
      config: {
        presence: { key: participantId },
        broadcast: { self: true },
      },
    });
    channelRef.current = channel;

    const syncPresence = () => {
      if (cancelled) return;
      const state = channel.presenceState<Record<string, unknown>>();
      const list = parsePresenceEntries(state);
      setParticipants(list);

      const partnerNowPresent = list.some(
        (entry) => entry.participantId !== participantId,
      );

      if (partnerNowPresent && !partnerConnectedRef.current) {
        partnerConnectedRef.current = true;
        setPartnerEverJoined(true);
        setLastNotice({
          type: "partner_joined",
          message: "Your friend connected to the booth!",
          timestamp: Date.now(),
        });
      } else if (!partnerNowPresent && partnerConnectedRef.current) {
        partnerConnectedRef.current = false;
        setLastNotice({
          type: "partner_left",
          message: "Your friend disconnected from the booth.",
          timestamp: Date.now(),
        });
      }
    };

    channel
      .on("presence", { event: "sync" }, syncPresence)
      .on("presence", { event: "join" }, syncPresence)
      .on("presence", { event: "leave" }, syncPresence)
      .on("broadcast", { event: "mode_selected" }, ({ payload }) => {
        if (cancelled) return;
        const mode = (payload as { mode?: unknown } | null)?.mode;
        if (mode === "standard" || mode === "couple" || mode === null) {
          setSelectedMode(mode);
        }
      });

    for (const eventName of ROOM_BROADCAST_EVENTS) {
      channel.on("broadcast", { event: eventName }, ({ payload }) => {
        if (cancelled) return;
        const handlers = listenersRef.current.get(eventName);
        if (!handlers) return;
        const safePayload =
          payload && typeof payload === "object"
            ? (payload as Record<string, unknown>)
            : {};
        for (const handler of handlers) {
          handler(safePayload);
        }
      });
    }

    channel.subscribe(async (status) => {
      if (cancelled) return;

      if (status === "SUBSCRIBED") {
        setChannelStatus("connected");
        clearTrackTimer();
        const snapshot = `${cameraReadyRef.current}|${musicReadyKeyRef.current ?? ""}`;
        lastTrackedSnapshotRef.current = snapshot;
        try {
          await channel.track({
            participantId,
            slot,
            joinedAt: joinedAtRef.current,
            cameraReady: cameraReadyRef.current,
            musicReadyKey: musicReadyKeyRef.current,
          });
        } catch (err) {
          lastTrackedSnapshotRef.current = null;
          console.error("[WebBooth] Presence track error:", err);
        }
      } else if (status === "CLOSED" || status === "TIMED_OUT") {
        setChannelStatus("disconnected");
        setLastNotice({
          type: "self_disconnected",
          message: "Connection interrupted. Attempting to reconnect…",
          timestamp: Date.now(),
        });
      } else if (status === "CHANNEL_ERROR") {
        setChannelStatus("error");
        setLastNotice({
          type: "self_disconnected",
          message:
            "Realtime connection error. Check your network or Supabase Realtime settings.",
          timestamp: Date.now(),
        });
      }
    });

    const handlePageHide = () => {
      void channel.untrack();
    };
    window.addEventListener("pagehide", handlePageHide);

    return () => {
      cancelled = true;
      clearTrackTimer();
      lastTrackedSnapshotRef.current = null;
      window.removeEventListener("pagehide", handlePageHide);
      if (channelRef.current === channel) {
        channelRef.current = null;
      }
      void channel.untrack().finally(() => {
        void supabase.removeChannel(channel);
      });
    };
  }, [roomCode, participantId, slot, clearTrackTimer]);

  const broadcastMode = useCallback(async (mode: RoomMode | null) => {
    setSelectedMode(mode);
    const channel = channelRef.current;
    if (!channel) return;
    try {
      await channel.send({
        type: "broadcast",
        event: "mode_selected",
        payload: { mode },
      });
    } catch {
      // Server persistence already stores the mode as source of truth
    }
  }, []);

  // Coalesce & deduplicate presence track updates so rapid mode switches never hit
  // Supabase Realtime's per-client presence rate limit.
  const schedulePresenceTrack = useCallback(() => {
    const channel = channelRef.current;
    if (!channel || !participantId || !slot) return;

    const desiredSnapshot = `${cameraReadyRef.current}|${musicReadyKeyRef.current ?? ""}`;
    if (lastTrackedSnapshotRef.current === desiredSnapshot) {
      clearTrackTimer();
      return;
    }

    if (trackTimerRef.current !== null) {
      return;
    }

    trackTimerRef.current = window.setTimeout(async () => {
      trackTimerRef.current = null;
      const activeChannel = channelRef.current;
      if (!activeChannel || !participantId || !slot) return;

      const snapshot = `${cameraReadyRef.current}|${musicReadyKeyRef.current ?? ""}`;
      if (lastTrackedSnapshotRef.current === snapshot) return;

      lastTrackedSnapshotRef.current = snapshot;
      try {
        await activeChannel.track({
          participantId,
          slot,
          joinedAt: joinedAtRef.current,
          cameraReady: cameraReadyRef.current,
          musicReadyKey: musicReadyKeyRef.current,
        });
      } catch {
        lastTrackedSnapshotRef.current = null;
        // Presence will re-track on next subscribe if disconnected
      }
    }, 250);
  }, [participantId, slot, clearTrackTimer]);

  const setCameraReady = useCallback(
    async (ready: boolean) => {
      cameraReadyRef.current = ready;
      schedulePresenceTrack();
    },
    [schedulePresenceTrack],
  );

  const setMusicReadyKey = useCallback(
    async (readyKey: string | null) => {
      musicReadyKeyRef.current = readyKey;
      schedulePresenceTrack();
    },
    [schedulePresenceTrack],
  );

  const sendEvent = useCallback(
    async (event: string, payload: Record<string, unknown>) => {
      const channel = channelRef.current;
      if (!channel) return;
      try {
        await channel.send({
          type: "broadcast",
          event,
          payload,
        });
      } catch (err) {
        console.error(`[WebBooth] Broadcast "${event}" error:`, err);
      }
    },
    [],
  );

  const subscribeEvent = useCallback(
    (event: string, handler: BroadcastHandler) => {
      let set = listenersRef.current.get(event);
      if (!set) {
        set = new Set();
        listenersRef.current.set(event, set);
      }
      set.add(handler);
      return () => {
        set?.delete(handler);
      };
    },
    [],
  );

  const partnerEntry = participantId
    ? participants.find((p) => p.participantId !== participantId)
    : undefined;
  const partnerPresent = Boolean(partnerEntry);
  const partnerCameraReady = Boolean(partnerEntry?.cameraReady);
  const partnerMusicReadyKey = partnerEntry?.musicReadyKey ?? null;

  const partnerStatus: PartnerStatus = partnerPresent
    ? "connected"
    : partnerEverJoined
      ? "disconnected"
      : "waiting";

  const presentCount = Math.min(2, participants.length);
  const bothConnected = channelStatus === "connected" && partnerPresent;

  return {
    channelStatus,
    partnerStatus,
    partnerCameraReady,
    partnerMusicReadyKey,
    participants,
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
  };
}
