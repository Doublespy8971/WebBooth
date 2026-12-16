import { NextResponse } from "next/server";
import { isValidUuid } from "@/lib/rooms";
import {
  buildFrameStoragePath,
  buildStripStoragePath,
  PHOTOBOOTH_STORAGE_BUCKET,
  STANDARD_TOTAL_POSES,
} from "@/lib/strip";
import {
  handleRouteError,
  roomErrorJson,
  verifyRoomParticipantServer,
} from "@/lib/supabase/api-helpers";
import { getSupabaseServerClient } from "@/lib/supabase/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  try {
    const body = (await request.json().catch(() => null)) as {
      code?: unknown;
      participantId?: unknown;
      sessionId?: unknown;
      kind?: unknown;
      poseIndex?: unknown;
    } | null;

    const sessionId =
      typeof body?.sessionId === "string" ? body.sessionId.trim() : "";
    const kind = body?.kind;

    if (!isValidUuid(sessionId) || (kind !== "frame" && kind !== "strip")) {
      return roomErrorJson(
        "INVALID_FORMAT",
        400,
        "A valid shoot session ID and upload kind (frame or strip) are required.",
      );
    }

    const verification = await verifyRoomParticipantServer(
      body?.code,
      body?.participantId,
    );
    if (!verification.ok) {
      return verification.response;
    }

    let path: string;
    if (kind === "frame") {
      const poseIndex =
        typeof body?.poseIndex === "number" ? body.poseIndex : NaN;
      if (
        !Number.isInteger(poseIndex) ||
        poseIndex < 1 ||
        poseIndex > STANDARD_TOTAL_POSES
      ) {
        return roomErrorJson(
          "INVALID_FORMAT",
          400,
          `poseIndex must be an integer between 1 and ${STANDARD_TOTAL_POSES}.`,
        );
      }
      path = buildFrameStoragePath(
        verification.storageFolder,
        sessionId,
        verification.slot,
        poseIndex,
      );
    } else {
      path = buildStripStoragePath(verification.storageFolder, sessionId);
    }

    const supabase = getSupabaseServerClient();
    const { data, error } = await supabase.storage
      .from(PHOTOBOOTH_STORAGE_BUCKET)
      .createSignedUploadUrl(path, { upsert: true });

    if (error || !data) {
      console.error("[POST /api/rooms/storage/upload-url] Storage error:", error);
      return roomErrorJson(
        "SERVER_ERROR",
        500,
        "Could not create signed upload URL. Verify the private 'photobooth-private' Storage bucket exists.",
      );
    }

    return NextResponse.json(
      {
        bucket: PHOTOBOOTH_STORAGE_BUCKET,
        path: data.path,
        token: data.token,
        signedUrl: data.signedUrl,
        slot: verification.slot,
      },
      { status: 200 },
    );
  } catch (err) {
    return handleRouteError(err);
  }
}
