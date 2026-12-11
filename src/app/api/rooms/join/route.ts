import { NextResponse } from "next/server";
import {
  isValidRoomCode,
  isValidUuid,
  mapRpcRoom,
  normalizeRoomCode,
  type RoomJoinResponse,
  type RoomSlot,
  type RpcRoomPayload,
} from "@/lib/rooms";
import { handleRouteError, roomErrorJson } from "@/lib/supabase/api-helpers";
import { getSupabaseServerClient } from "@/lib/supabase/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface JoinRoomRpcResult {
  status: "joined" | "invalid_format" | "invalid" | "expired" | "full";
  rejoined?: boolean;
  slot?: RoomSlot;
  participant_count?: number;
  room?: RpcRoomPayload;
}

export async function POST(request: Request) {
  try {
    const body = (await request.json().catch(() => null)) as {
      code?: unknown;
      participantId?: unknown;
    } | null;

    const rawCode = typeof body?.code === "string" ? body.code : "";
    const code = normalizeRoomCode(rawCode);

    if (!isValidRoomCode(code)) {
      return roomErrorJson("INVALID_FORMAT", 400);
    }

    const participantId =
      typeof body?.participantId === "string" ? body.participantId.trim() : "";

    if (!isValidUuid(participantId)) {
      return roomErrorJson(
        "INVALID_FORMAT",
        400,
        "A valid session identifier is required to join a room.",
      );
    }

    const supabase = getSupabaseServerClient();
    const { data, error } = await supabase.rpc("join_photobooth_room", {
      p_code: code,
      p_participant_id: participantId,
    });

    if (error) {
      console.error("[POST /api/rooms/join] RPC error:", error);
      return roomErrorJson("SERVER_ERROR", 500);
    }

    const result = data as JoinRoomRpcResult | null;

    switch (result?.status) {
      case "invalid_format":
        return roomErrorJson("INVALID_FORMAT", 400);
      case "invalid":
        return roomErrorJson("INVALID_CODE", 404);
      case "expired":
        return roomErrorJson("ROOM_EXPIRED", 410);
      case "full":
        return roomErrorJson("ROOM_FULL", 409);
      case "joined": {
        if (!result.room || !result.slot) {
          return roomErrorJson("SERVER_ERROR", 500);
        }
        const payload: RoomJoinResponse = {
          room: mapRpcRoom(result.room),
          slot: result.slot,
          participantCount: result.participant_count ?? 1,
          rejoined: Boolean(result.rejoined),
        };
        return NextResponse.json(payload, { status: 200 });
      }
      default:
        return roomErrorJson("SERVER_ERROR", 500);
    }
  } catch (err) {
    return handleRouteError(err);
  }
}
