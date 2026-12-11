import { NextResponse } from "next/server";
import { buildCoupleFramePath, COUPLE_TOTAL_POSES } from "@/lib/couple";
import { isValidUuid } from "@/lib/rooms";
import {
  handleRouteError,
  roomErrorJson,
  verifyRoomParticipantServer,
} from "@/lib/supabase/api-helpers";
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
      sessionId?: unknown;
      poseIndex?: unknown;
    } | null;

    const sessionId =
      typeof body?.sessionId === "string" ? body.sessionId.trim() : "";
    const poseIndex =
      typeof body?.poseIndex === "number" ? body.poseIndex : NaN;

    if (
      !isValidUuid(sessionId) ||
      !Number.isInteger(poseIndex) ||
      poseIndex < 1 ||
      poseIndex > COUPLE_TOTAL_POSES
    ) {
      return roomErrorJson("INVALID_FORMAT", 400);
    }

    const verification = await verifyRoomParticipantServer(
      body?.code,
      body?.participantId,
    );
    if (!verification.ok) {
      return verification.response;
    }

    // Derive deterministic storage path strictly on the server (never trust client paths)
    const storagePath = buildCoupleFramePath(
      verification.roomId,
      sessionId,
      verification.slot,
      poseIndex,
    );

    const supabase = getSupabaseServerClient();
    const { data, error } = await supabase.rpc("record_couple_shot", {
      p_code: verification.code,
      p_participant_id: String(body?.participantId).trim(),
      p_session_id: sessionId,
      p_pose_index: poseIndex,
      p_storage_path: storagePath,
    });

    if (error) {
      console.error("[POST /api/rooms/couple/shot-complete] RPC error:", error);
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
