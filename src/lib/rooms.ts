import type { MusicSource, RoomMusicSelection } from "./music.ts";

// Unambiguous 32-character alphabet (omits 0/O and 1/I/L for easy verbal sharing)
export const ROOM_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export const ROOM_CODE_LENGTH = 6;
export const MAX_ROOM_PARTICIPANTS = 2;
export const ROOM_TTL_HOURS = 24;

export type RoomMode = "standard" | "couple";

export type RoomSlot = 1 | 2;

export type RoomErrorCode =
  | "INVALID_FORMAT"
  | "INVALID_CODE"
  | "ROOM_EXPIRED"
  | "ROOM_FULL"
  | "FORBIDDEN"
  | "CONFIG_ERROR"
  | "SERVER_ERROR";

export interface RoomData {
  id: string;
  code: string;
  selectedMode: RoomMode | null;
  music: RoomMusicSelection | null;
  createdAt: string;
  expiresAt: string;
}

export interface RoomJoinResponse {
  room: RoomData;
  slot: RoomSlot;
  participantCount: number;
  rejoined?: boolean;
}

export interface RoomErrorResponse {
  error: RoomErrorCode;
  message: string;
}

const ROOM_CODE_REGEX = /^[A-Z0-9]{6}$/;
const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Strips whitespace/non-alphanumeric characters and converts to uppercase.
 */
export function normalizeRoomCode(raw: string): string {
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

/**
 * Validates that a normalized code is strictly 6 uppercase alphanumeric characters.
 */
export function isValidRoomCode(code: string): boolean {
  return ROOM_CODE_REGEX.test(code);
}

/**
 * Validates a standard RFC 4122 UUID string.
 */
export function isValidUuid(value: string): boolean {
  return UUID_REGEX.test(value);
}

/**
 * Generates a cryptographically random 6-character code using the 32-char alphabet.
 * Because 32 is a power of two (2^5), masking with & 31 has zero modulo bias.
 */
export function generateRoomCode(): string {
  const bytes = new Uint8Array(ROOM_CODE_LENGTH);
  globalThis.crypto.getRandomValues(bytes);

  let code = "";
  for (let i = 0; i < ROOM_CODE_LENGTH; i++) {
    code += ROOM_CODE_ALPHABET[bytes[i] & 31];
  }
  return code;
}

/**
 * Builds the deterministic Supabase Realtime channel name for a room.
 */
export function getRoomChannelName(code: string): string {
  return `photobooth-room:${normalizeRoomCode(code)}`;
}

/**
 * Formats a deterministic, sortable UTC Supabase Storage folder name for a room:
 * `YYYY-MM-DD_HH-MM-SS_CODE` (e.g. `2026-12-16_16-05-28_AB12CD`).
 */
export function formatRoomStorageFolder(
  createdAt: string | Date,
  roomCode: string,
): string {
  const date = createdAt instanceof Date ? createdAt : new Date(createdAt);
  const safeDate = Number.isNaN(date.getTime()) ? new Date(0) : date;
  const pad = (value: number) => String(value).padStart(2, "0");

  const yyyy = safeDate.getUTCFullYear();
  const mm = pad(safeDate.getUTCMonth() + 1);
  const dd = pad(safeDate.getUTCDate());
  const hh = pad(safeDate.getUTCHours());
  const min = pad(safeDate.getUTCMinutes());
  const ss = pad(safeDate.getUTCSeconds());
  const normalizedCode = normalizeRoomCode(roomCode);

  return `${yyyy}-${mm}-${dd}_${hh}-${min}-${ss}_${normalizedCode}`;
}

/**
 * Formats remaining room lifetime for display.
 */
export function formatRemainingTime(
  expiresAtIso: string,
  nowMs: number = Date.now(),
): { expired: boolean; label: string; remainingMs: number } {
  const expiresMs = Date.parse(expiresAtIso);
  if (Number.isNaN(expiresMs)) {
    return { expired: true, label: "Expired", remainingMs: 0 };
  }

  const remainingMs = expiresMs - nowMs;
  if (remainingMs <= 0) {
    return { expired: true, label: "Expired", remainingMs: 0 };
  }

  const totalMinutes = Math.floor(remainingMs / 60_000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;

  if (hours > 0) {
    return {
      expired: false,
      label: `${hours}h ${minutes}m left`,
      remainingMs,
    };
  }

  if (minutes > 0) {
    return {
      expired: false,
      label: `${minutes}m left`,
      remainingMs,
    };
  }

  const seconds = Math.max(1, Math.ceil(remainingMs / 1000));
  return {
    expired: false,
    label: `${seconds}s left`,
    remainingMs,
  };
}

/**
 * Maps API error codes to clear, user-friendly copy.
 */
export function getRoomErrorCopy(code: RoomErrorCode): {
  title: string;
  description: string;
} {
  switch (code) {
    case "INVALID_FORMAT":
      return {
        title: "Code must be 6 characters",
        description:
          "Enter all 6 letters and numbers from your friend's booth code.",
      };
    case "INVALID_CODE":
      return {
        title: "Invalid room code",
        description:
          "We couldn't find a booth with that code. Double-check the 6 characters and try again.",
      };
    case "ROOM_EXPIRED":
      return {
        title: "Room has expired",
        description:
          "Booth codes expire after 24 hours. Ask your friend to generate a fresh code.",
      };
    case "ROOM_FULL":
      return {
        title: "Room is full",
        description:
          "This booth already has 2 people inside. Each room is strictly limited to 2 users.",
      };
    case "FORBIDDEN":
      return {
        title: "Not a room member",
        description:
          "Your session isn't registered in this room. Try joining again with the code.",
      };
    case "CONFIG_ERROR":
      return {
        title: "Supabase not configured",
        description:
          "Add your Supabase URL, publishable key, and secret key to .env.local (see .env.example).",
      };
    case "SERVER_ERROR":
    default:
      return {
        title: "Something went wrong",
        description:
          "We couldn't reach the booth server right now. Please try again in a moment.",
      };
  }
}

export interface RpcRoomPayload {
  id: string;
  code: string;
  selected_mode: RoomMode | null;
  music_source?: MusicSource | null;
  music_track_id?: string | null;
  music_title?: string | null;
  music_start_seconds?: number | null;
  created_at: string;
  expires_at: string;
}

export function mapRpcRoom(raw: RpcRoomPayload): RoomData {
  const music: RoomMusicSelection | null =
    (raw.music_source === "youtube" || raw.music_source === "preloaded") &&
    typeof raw.music_track_id === "string" &&
    raw.music_track_id.length > 0
      ? {
          source: raw.music_source,
          trackId: raw.music_track_id,
          title: raw.music_title ?? "",
          startSeconds:
            typeof raw.music_start_seconds === "number" &&
            raw.music_start_seconds >= 0
              ? Math.floor(raw.music_start_seconds)
              : 0,
        }
      : null;

  return {
    id: raw.id,
    code: raw.code,
    selectedMode: raw.selected_mode,
    music,
    createdAt: raw.created_at,
    expiresAt: raw.expires_at,
  };
}
