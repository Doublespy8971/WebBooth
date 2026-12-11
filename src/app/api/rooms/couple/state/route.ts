import { NextResponse } from "next/server";
import { isValidRoomCode, isValidUuid, normalizeRoomCode } from "@/lib/rooms";
import { handleRouteError, roomErrorJson } from "@/lib/supabase/api-helpers";
import {
  buildSanitizedCoupleState,
  mapCoupleRpcError,
  type CoupleRpcEnvelope,
} from "@/lib/supabase/couple-helpers";
import { getSupabaseServerClient } from "@/lib/supabase/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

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
    const { data, error } = await supabase.rpc("get_or_create_couple_session", {
      p_code: code,
      p_participant_id: participantId,
    });

    if (error) {
      console.error("[POST /api/rooms/couple/state] RPC error:", error);
      return roomErrorJson("SERVER_ERROR", 500);
    }

    const result = data as CoupleRpcEnvelope | null;
    const errResponse = mapCoupleRpcError(result);
    if (errResponse) {
      return errResponse;
    }

    const payload = await buildSanitizedCoupleState(result!);
    return NextResponse.json(payload, { status: 200 });
  } catch (err) {
    return handleRouteError(err);
  }
}
