import { NextResponse } from "next/server";
import {
  generateRoomCode,
  isValidUuid,
  mapRpcRoom,
  type RoomJoinResponse,
  type RoomSlot,
  type RpcRoomPayload,
} from "@/lib/rooms";
import { handleRouteError, roomErrorJson } from "@/lib/supabase/api-helpers";
import { getSupabaseServerClient } from "@/lib/supabase/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface CreateRoomRpcResult {
  status: "created" | "code_collision" | "invalid_format";
  slot?: RoomSlot;
  participant_count?: number;
  room?: RpcRoomPayload;
}

const MAX_CODE_GENERATION_ATTEMPTS = 5;

export async function POST(request: Request) {
  try {
    const body = (await request.json().catch(() => null)) as {
      participantId?: unknown;
    } | null;

    const participantId =
      typeof body?.participantId === "string" ? body.participantId.trim() : "";

    if (!isValidUuid(participantId)) {
      return roomErrorJson(
        "INVALID_FORMAT",
        400,
        "A valid session identifier is required to create a room.",
      );
    }

    const supabase = getSupabaseServerClient();

    for (let attempt = 0; attempt < MAX_CODE_GENERATION_ATTEMPTS; attempt++) {
      const code = generateRoomCode();
      const { data, error } = await supabase.rpc("create_photobooth_room", {
        p_code: code,
        p_participant_id: participantId,
      });

      if (error) {
        console.error("[POST /api/rooms] RPC error:", error);
        return roomErrorJson("SERVER_ERROR", 500);
      }

      const result = data as CreateRoomRpcResult | null;

      if (result?.status === "code_collision") {
        continue;
      }

      if (result?.status === "created" && result.room && result.slot) {
        const payload: RoomJoinResponse = {
          room: mapRpcRoom(result.room),
          slot: result.slot,
          participantCount: result.participant_count ?? 1,
        };
        return NextResponse.json(payload, { status: 201 });
      }

      return roomErrorJson("SERVER_ERROR", 500);
    }

    return roomErrorJson(
      "SERVER_ERROR",
      500,
      "Could not allocate a unique 6-character code. Please try again.",
    );
  } catch (err) {
    return handleRouteError(err);
  }
}
