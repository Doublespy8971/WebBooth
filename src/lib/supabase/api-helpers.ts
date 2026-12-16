import "server-only";

import { NextResponse } from "next/server";
import {
  formatRoomStorageFolder,
  getRoomErrorCopy,
  isValidRoomCode,
  isValidUuid,
  normalizeRoomCode,
  ROOM_TTL_HOURS,
  type RoomErrorCode,
  type RoomErrorResponse,
  type RoomSlot,
} from "@/lib/rooms";
import {
  classifySupabaseError,
  type SupabaseLikeError,
} from "@/lib/supabase/diagnostics";
import {
  getSupabaseServerClient,
  SupabaseConfigError,
} from "@/lib/supabase/server";

export function roomErrorJson(
  code: RoomErrorCode,
  status: number,
  customMessage?: string,
): NextResponse<RoomErrorResponse> {
  const copy = getRoomErrorCopy(code);
  return NextResponse.json(
    {
      error: code,
      message: customMessage ?? copy.description,
    },
    { status },
  );
}

/**
 * Logs the real Supabase error server-side (without exposing secrets) and
 * returns a clear, actionable JSON error response.
 */
export function handleSupabaseRpcError(
  context: string,
  error: SupabaseLikeError,
): NextResponse<RoomErrorResponse> {
  const classified = classifySupabaseError(error);
  console.error(`[WebBooth ${context}] Supabase RPC error`, classified.logPayload);
  return roomErrorJson(
    classified.errorCode,
    classified.httpStatus,
    classified.userMessage,
  );
}

export function handleRouteError(err: unknown): NextResponse<RoomErrorResponse> {
  if (err instanceof SupabaseConfigError) {
    return roomErrorJson("CONFIG_ERROR", 500, err.message);
  }

  if (err instanceof Error) {
    const classified = classifySupabaseError({
      message: err.message,
      details:
        err.cause instanceof Error ? err.cause.message : null,
    });
    console.error("[WebBooth API unhandled error]", {
      name: err.name,
      ...classified.logPayload,
    });
    return roomErrorJson(
      classified.errorCode,
      classified.httpStatus,
      classified.userMessage,
    );
  }

  console.error("[WebBooth API unhandled non-Error]", {
    type: typeof err,
  });
  return roomErrorJson("SERVER_ERROR", 500);
}

interface VerifyParticipantRpcResult {
  status: "ok" | "invalid_format" | "invalid" | "expired" | "forbidden";
  room_id?: string;
  code?: string;
  slot?: RoomSlot;
  expires_at?: string;
}

export type VerifiedParticipantResult =
  | {
      ok: true;
      roomId: string;
      /** Human-readable UTC date-timestamp folder name used under `rooms/` in Supabase Storage. */
      storageFolder: string;
      code: string;
      slot: RoomSlot;
      expiresAt: string;
    }
  | {
      ok: false;
      response: NextResponse<RoomErrorResponse>;
    };

/**
 * Resolves the deterministic Supabase Storage folder name (`YYYY-MM-DD_HH-MM-SS_CODE`)
 * from a room's immutable `created_at` timestamp and 6-character code.
 */
export async function resolveRoomStorageFolderServer(
  roomId: string,
  fallbackCode?: string,
  fallbackExpiresAt?: string,
): Promise<string> {
  const supabase = getSupabaseServerClient();
  const { data } = await supabase
    .from("rooms")
    .select("created_at, code")
    .eq("id", roomId)
    .maybeSingle();

  if (data?.created_at && data?.code) {
    return formatRoomStorageFolder(data.created_at, data.code);
  }

  if (fallbackExpiresAt && fallbackCode) {
    const expiresMs = Date.parse(fallbackExpiresAt);
    if (!Number.isNaN(expiresMs)) {
      return formatRoomStorageFolder(
        new Date(expiresMs - ROOM_TTL_HOURS * 60 * 60 * 1000),
        fallbackCode,
      );
    }
  }

  return roomId;
}

/**
 * Validates room code + participant UUID and enforces room existence,
 * 24-hour expiration, and active room membership on the server.
 */
export async function verifyRoomParticipantServer(
  rawCode: unknown,
  rawParticipantId: unknown,
): Promise<VerifiedParticipantResult> {
  const code = normalizeRoomCode(typeof rawCode === "string" ? rawCode : "");
  const participantId =
    typeof rawParticipantId === "string" ? rawParticipantId.trim() : "";

  if (!isValidRoomCode(code) || !isValidUuid(participantId)) {
    return {
      ok: false,
      response: roomErrorJson("INVALID_FORMAT", 400),
    };
  }

  const supabase = getSupabaseServerClient();
  const { data, error } = await supabase.rpc("verify_room_participant", {
    p_code: code,
    p_participant_id: participantId,
  });

  if (error) {
    return {
      ok: false,
      response: handleSupabaseRpcError("verify_room_participant", error),
    };
  }

  const result = data as VerifyParticipantRpcResult | null;

  switch (result?.status) {
    case "invalid_format":
      return { ok: false, response: roomErrorJson("INVALID_FORMAT", 400) };
    case "invalid":
      return { ok: false, response: roomErrorJson("INVALID_CODE", 404) };
    case "expired":
      return { ok: false, response: roomErrorJson("ROOM_EXPIRED", 410) };
    case "forbidden":
      return { ok: false, response: roomErrorJson("FORBIDDEN", 403) };
    case "ok": {
      if (!result.room_id || !result.code || !result.slot || !result.expires_at) {
        return { ok: false, response: roomErrorJson("SERVER_ERROR", 500) };
      }
      const storageFolder = await resolveRoomStorageFolderServer(
        result.room_id,
        result.code,
        result.expires_at,
      );
      return {
        ok: true,
        roomId: result.room_id,
        storageFolder,
        code: result.code,
        slot: result.slot,
        expiresAt: result.expires_at,
      };
    }
    default:
      return { ok: false, response: roomErrorJson("SERVER_ERROR", 500) };
  }
}
