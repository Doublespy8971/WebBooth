import { NextResponse } from "next/server";
import { isValidUuid } from "@/lib/rooms";
import {
  buildStripStoragePath,
  PHOTOBOOTH_STORAGE_BUCKET,
} from "@/lib/strip";
import {
  handleRouteError,
  roomErrorJson,
  verifyRoomParticipantServer,
} from "@/lib/supabase/api-helpers";
import { getSupabaseServerClient } from "@/lib/supabase/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const SIGNED_DOWNLOAD_TTL_SECONDS = 3600; // 1 hour

export async function POST(request: Request) {
  try {
    const body = (await request.json().catch(() => null)) as {
      code?: unknown;
      participantId?: unknown;
      sessionId?: unknown;
    } | null;

    const sessionId =
      typeof body?.sessionId === "string" ? body.sessionId.trim() : "";

    if (!isValidUuid(sessionId)) {
      return roomErrorJson(
        "INVALID_FORMAT",
        400,
        "A valid shoot session ID is required.",
      );
    }

    const verification = await verifyRoomParticipantServer(
      body?.code,
      body?.participantId,
    );
    if (!verification.ok) {
      return verification.response;
    }

    const path = buildStripStoragePath(verification.storageFolder, sessionId);
    const filename = `duobooth-together-${verification.code.toLowerCase()}.png`;
    const supabase = getSupabaseServerClient();

    const [viewRes, downloadRes] = await Promise.all([
      supabase.storage
        .from(PHOTOBOOTH_STORAGE_BUCKET)
        .createSignedUrl(path, SIGNED_DOWNLOAD_TTL_SECONDS),
      supabase.storage
        .from(PHOTOBOOTH_STORAGE_BUCKET)
        .createSignedUrl(path, SIGNED_DOWNLOAD_TTL_SECONDS, {
          download: filename,
        }),
    ]);

    if (
      viewRes.error ||
      !viewRes.data?.signedUrl ||
      downloadRes.error ||
      !downloadRes.data?.signedUrl
    ) {
      console.error(
        "[POST /api/rooms/storage/download-url] Storage error:",
        viewRes.error ?? downloadRes.error,
      );
      return roomErrorJson(
        "SERVER_ERROR",
        500,
        "Could not generate signed download URL for the strip.",
      );
    }

    return NextResponse.json(
      {
        path,
        filename,
        viewUrl: viewRes.data.signedUrl,
        downloadUrl: downloadRes.data.signedUrl,
      },
      { status: 200 },
    );
  } catch (err) {
    return handleRouteError(err);
  }
}
