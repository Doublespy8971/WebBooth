import { NextResponse } from "next/server";
import {
  isValidRoomCode,
  isValidUuid,
  mapRpcRoom,
  normalizeRoomCode,
  type RoomMode,
  type RpcRoomPayload,
} from "@/lib/rooms";
import { handleRouteError, roomErrorJson } from "@/lib/supabase/api-helpers";
import { getSupabaseServerClient } from "@/lib/supabase/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface SetModeRpcResult {
  status: "updated" | "invalid_mode" | "invalid" | "expired" | "forbidden";
  selected_mode?: RoomMode | null;
  room?: RpcRoomPayload;
}

function isValidModeInput(value: unknown): value is RoomMode | null {
  return value === "standard" || value === "couple" || value === null;
}

export async function PATCH(request: Request) {
  try {
    const body = (await request.json().catch(() => null)) as {
      code?: unknown;
      participantId?: unknown;
      mode?: unknown;
    } | null;

    const code = normalizeRoomCode(
      typeof body?.code === "string" ? body.code : "",
    );
    const participantId =
      typeof body?.participantId === "string" ? body.participantId.trim() : "";

    if (
      !isValidRoomCode(code) ||
      !isValidUuid(participantId) ||
      !isValidModeInput(body?.mode)
    ) {
      return roomErrorJson(
        "INVALID_FORMAT",
        400,
        "Provide a valid room code, session ID, and mode (standard, couple, or null).",
      );
    }

    const supabase = getSupabaseServerClient();
    const { data, error } = await supabase.rpc("set_photobooth_mode", {
      p_code: code,
      p_participant_id: participantId,
      p_mode: body.mode,
    });

    if (error) {
      console.error("[PATCH /api/rooms/mode] RPC error:", error);
      return roomErrorJson("SERVER_ERROR", 500);
    }

    const result = data as SetModeRpcResult | null;

    switch (result?.status) {
      case "invalid_mode":
        return roomErrorJson("INVALID_FORMAT", 400);
      case "invalid":
        return roomErrorJson("INVALID_CODE", 404);
      case "expired":
        return roomErrorJson("ROOM_EXPIRED", 410);
      case "forbidden":
        return roomErrorJson("FORBIDDEN", 403);
      case "updated":
        if (!result.room) {
          return roomErrorJson("SERVER_ERROR", 500);
        }
        return NextResponse.json(
          {
            room: mapRpcRoom(result.room),
            selectedMode: result.selected_mode ?? null,
          },
          { status: 200 },
        );
      default:
        return roomErrorJson("SERVER_ERROR", 500);
    }
  } catch (err) {
    return handleRouteError(err);
  }
}
