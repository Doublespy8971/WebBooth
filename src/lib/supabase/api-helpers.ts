import "server-only";

import { NextResponse } from "next/server";
import {
  getRoomErrorCopy,
  isValidRoomCode,
  isValidUuid,
  normalizeRoomCode,
  type RoomErrorCode,
  type RoomErrorResponse,
  type RoomSlot,
} from "@/lib/rooms";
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

export function handleRouteError(err: unknown): NextResponse<RoomErrorResponse> {
  if (err instanceof SupabaseConfigError) {
    return roomErrorJson("CONFIG_ERROR", 500, err.message);
  }
  console.error("[WebBooth API error]", err);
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
      code: string;
      slot: RoomSlot;
      expiresAt: string;
    }
  | {
      ok: false;
      response: NextResponse<RoomErrorResponse>;
    };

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
    console.error("[verify_room_participant] RPC error:", error);
    return {
      ok: false,
      response: roomErrorJson("SERVER_ERROR", 500),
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
    case "ok":
      if (!result.room_id || !result.code || !result.slot || !result.expires_at) {
        return { ok: false, response: roomErrorJson("SERVER_ERROR", 500) };
      }
      return {
        ok: true,
        roomId: result.room_id,
        code: result.code,
        slot: result.slot,
        expiresAt: result.expires_at,
      };
    default:
      return { ok: false, response: roomErrorJson("SERVER_ERROR", 500) };
  }
}
