import { NextResponse } from "next/server";
import { buildCoupleFramePath, COUPLE_TOTAL_POSES } from "@/lib/couple";
import {
  isValidRoomCode,
  isValidUuid,
  normalizeRoomCode,
  type RoomSlot,
} from "@/lib/rooms";
import { PHOTOBOOTH_STORAGE_BUCKET } from "@/lib/strip";
import {
  handleRouteError,
  handleSupabaseRpcError,
  roomErrorJson,
  verifyRoomParticipantServer,
} from "@/lib/supabase/api-helpers";
import {
  mapCoupleRpcError,
  type CoupleRpcEnvelope,
} from "@/lib/supabase/couple-helpers";
import { getSupabaseServerClient } from "@/lib/supabase/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface PrepareCoupleShotResult extends CoupleRpcEnvelope {
  slot?: RoomSlot;
  pose_index?: number;
  session_id?: string;
}

export async function POST(request: Request) {
  try {
    const body = (await request.json().catch(() => null)) as {
      code?: unknown;
      participantId?: unknown;
      sessionId?: unknown;
      poseIndex?: unknown;
    } | null;

    const code = normalizeRoomCode(
      typeof body?.code === "string" ? body.code : "",
    );
    const participantId =
      typeof body?.participantId === "string" ? body.participantId.trim() : "";
    const sessionId =
      typeof body?.sessionId === "string" ? body.sessionId.trim() : "";
    const poseIndex =
      typeof body?.poseIndex === "number" ? body.poseIndex : NaN;

    if (
      !isValidRoomCode(code) ||
      !isValidUuid(participantId) ||
      !isValidUuid(sessionId) ||
      !Number.isInteger(poseIndex) ||
      poseIndex < 1 ||
      poseIndex > COUPLE_TOTAL_POSES
    ) {
      return roomErrorJson("INVALID_FORMAT", 400);
    }

    const supabase = getSupabaseServerClient();
    const [verification, rpcRes] = await Promise.all([
      verifyRoomParticipantServer(code, participantId),
      supabase.rpc("prepare_couple_shot", {
        p_code: code,
        p_participant_id: participantId,
        p_session_id: sessionId,
        p_pose_index: poseIndex,
      }),
    ]);

    if (!verification.ok) {
      return verification.response;
    }

    const { data, error } = rpcRes;
    if (error) {
      return handleSupabaseRpcError("POST /api/rooms/couple/shot-upload-url", error);
    }

    const result = data as PrepareCoupleShotResult | null;
    const errResponse = mapCoupleRpcError(result);
    if (errResponse) {
      return errResponse;
    }

    if (!result?.room_id || !result.slot || !result.pose_index || !result.session_id) {
      return roomErrorJson("SERVER_ERROR", 500);
    }

    const path = buildCoupleFramePath(
      verification.storageFolder,
      result.session_id,
      result.slot,
      result.pose_index,
    );

    const { data: signed, error: storageError } = await supabase.storage
      .from(PHOTOBOOTH_STORAGE_BUCKET)
      .createSignedUploadUrl(path, { upsert: true });

    if (storageError || !signed) {
      console.error(
        "[POST /api/rooms/couple/shot-upload-url] Storage error:",
        storageError,
      );
      return roomErrorJson(
        "SERVER_ERROR",
        500,
        "Could not create signed upload URL for this pose.",
      );
    }

    return NextResponse.json(
      {
        bucket: PHOTOBOOTH_STORAGE_BUCKET,
        path: signed.path,
        token: signed.token,
        signedUrl: signed.signedUrl,
        slot: result.slot,
        poseIndex: result.pose_index,
      },
      { status: 200 },
    );
  } catch (err) {
    return handleRouteError(err);
  }
}
