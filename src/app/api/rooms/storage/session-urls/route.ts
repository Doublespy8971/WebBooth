import { NextResponse } from "next/server";
import { isValidUuid } from "@/lib/rooms";
import {
  buildFrameStoragePath,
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

const SIGNED_READ_TTL_SECONDS = 3600; // 1 hour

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

    const slot1Paths: string[] = [];
    const slot2Paths: string[] = [];
    for (let pose = 1; pose <= STANDARD_TOTAL_POSES; pose++) {
      slot1Paths.push(
        buildFrameStoragePath(verification.storageFolder, sessionId, 1, pose),
      );
      slot2Paths.push(
        buildFrameStoragePath(verification.storageFolder, sessionId, 2, pose),
      );
    }

    const allPaths = [...slot1Paths, ...slot2Paths];
    const supabase = getSupabaseServerClient();
    const { data, error } = await supabase.storage
      .from(PHOTOBOOTH_STORAGE_BUCKET)
      .createSignedUrls(allPaths, SIGNED_READ_TTL_SECONDS);

    if (error || !data) {
      console.error(
        "[POST /api/rooms/storage/session-urls] Storage error:",
        error,
      );
      return roomErrorJson(
        "SERVER_ERROR",
        500,
        "Could not generate signed URLs for captured frames.",
      );
    }

    const urlByPath = new Map<string, string>();
    const missingPaths: string[] = [];

    for (const entry of data) {
      if (entry.path && entry.signedUrl && !entry.error) {
        urlByPath.set(entry.path, entry.signedUrl);
      } else if (entry.path) {
        missingPaths.push(entry.path);
      }
    }

    if (missingPaths.length > 0 || urlByPath.size !== allPaths.length) {
      return NextResponse.json(
        {
          error: "FRAMES_INCOMPLETE",
          message: "Waiting for all 4 frames from both users to finish uploading.",
          missingCount: allPaths.length - urlByPath.size,
        },
        { status: 409 },
      );
    }

    return NextResponse.json(
      {
        slot1Urls: slot1Paths.map((p) => urlByPath.get(p)!),
        slot2Urls: slot2Paths.map((p) => urlByPath.get(p)!),
      },
      { status: 200 },
    );
  } catch (err) {
    return handleRouteError(err);
  }
}
