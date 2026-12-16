import { NextResponse } from "next/server";
import { buildCoupleStripPath, hasAllEightCoupleShots } from "@/lib/couple";
import { isValidRoomCode, isValidUuid, normalizeRoomCode } from "@/lib/rooms";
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

const SIGNED_STRIP_TTL_SECONDS = 3600;

export async function POST(request: Request) {
  try {
    const body = (await request.json().catch(() => null)) as {
      code?: unknown;
      participantId?: unknown;
      sessionId?: unknown;
      action?: unknown;
    } | null;

    const code = normalizeRoomCode(
      typeof body?.code === "string" ? body.code : "",
    );
    const participantId =
      typeof body?.participantId === "string" ? body.participantId.trim() : "";
    const sessionId =
      typeof body?.sessionId === "string" ? body.sessionId.trim() : "";
    const action = body?.action;

    if (
      !isValidRoomCode(code) ||
      !isValidUuid(participantId) ||
      !isValidUuid(sessionId) ||
      (action !== "upload" && action !== "download")
    ) {
      return roomErrorJson("INVALID_FORMAT", 400);
    }

    const supabase = getSupabaseServerClient();
    const [verification, rpcRes] = await Promise.all([
      verifyRoomParticipantServer(code, participantId),
      supabase.rpc("get_or_create_couple_session", {
        p_code: code,
        p_participant_id: participantId,
      }),
    ]);

    if (!verification.ok) {
      return verification.response;
    }

    const { data, error } = rpcRes;
    if (error) {
      return handleSupabaseRpcError("POST /api/rooms/couple/strip-url", error);
    }

    const result = data as CoupleRpcEnvelope | null;
    const errResponse = mapCoupleRpcError(result);
    if (errResponse) {
      return errResponse;
    }

    if (!result?.room_id || !result.session || result.session.id !== sessionId) {
      return NextResponse.json(
        {
          error: "SESSION_MISMATCH",
          message: "Take Turns session has changed. Refreshing state…",
        },
        { status: 409 },
      );
    }

    // Strict server gate: strip upload/download is ONLY permitted once all 8 shots exist!
    const shots = Array.isArray(result.shots) ? result.shots : [];
    if (!hasAllEightCoupleShots(shots)) {
      return NextResponse.json(
        {
          error: "COUPLE_INCOMPLETE",
          message:
            "All 8 poses must be taken before the combined strip can be accessed.",
        },
        { status: 409 },
      );
    }

    const path = buildCoupleStripPath(verification.storageFolder, sessionId);

    if (action === "upload") {
      const { data: signed, error: storageError } = await supabase.storage
        .from(PHOTOBOOTH_STORAGE_BUCKET)
        .createSignedUploadUrl(path, { upsert: true });

      if (storageError || !signed) {
        console.error(
          "[POST /api/rooms/couple/strip-url] Upload sign error:",
          storageError,
        );
        return roomErrorJson("SERVER_ERROR", 500);
      }

      return NextResponse.json(
        {
          bucket: PHOTOBOOTH_STORAGE_BUCKET,
          path: signed.path,
          token: signed.token,
          signedUrl: signed.signedUrl,
        },
        { status: 200 },
      );
    }

    const filename = `duobooth-take-turns-${code.toLowerCase()}.png`;
    const { data: dlData, error: dlError } = await supabase.storage
      .from(PHOTOBOOTH_STORAGE_BUCKET)
      .createSignedUrl(path, SIGNED_STRIP_TTL_SECONDS, {
        download: filename,
      });

    if (dlError || !dlData?.signedUrl) {
      console.error(
        "[POST /api/rooms/couple/strip-url] Download sign error:",
        dlError,
      );
      return roomErrorJson("SERVER_ERROR", 500);
    }

    return NextResponse.json(
      {
        path,
        filename,
        downloadUrl: dlData.signedUrl,
      },
      { status: 200 },
    );
  } catch (err) {
    return handleRouteError(err);
  }
}
