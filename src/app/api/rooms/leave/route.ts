import { NextResponse } from "next/server";
import { isValidRoomCode, isValidUuid, normalizeRoomCode } from "@/lib/rooms";
import {
  handleRouteError,
  handleSupabaseRpcError,
  roomErrorJson,
} from "@/lib/supabase/api-helpers";
import { getSupabaseServerClient } from "@/lib/supabase/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface LeaveRoomRpcResult {
  status: "left" | "not_found";
  remaining_count?: number;
}

export async function POST(request: Request) {
  try {
    const body = (await request.json().catch(() => null)) as {
      code?: unknown;
      participantId?: unknown;
    } | null;

    const code = normalizeRoomCode(
      typeof body?.code === "string" ? body.code : "",
    );
    const participantId =
      typeof body?.participantId === "string" ? body.participantId.trim() : "";

    if (!isValidRoomCode(code) || !isValidUuid(participantId)) {
      return roomErrorJson("INVALID_FORMAT", 400);
    }

    const supabase = getSupabaseServerClient();
    const { data, error } = await supabase.rpc("leave_photobooth_room", {
      p_code: code,
      p_participant_id: participantId,
    });

    if (error) {
      return handleSupabaseRpcError("POST /api/rooms/leave", error);
    }

    const result = data as LeaveRoomRpcResult | null;
    return NextResponse.json(
      {
        ok: true,
        remainingCount: result?.remaining_count ?? 0,
      },
      { status: 200 },
    );
  } catch (err) {
    return handleRouteError(err);
  }
}
