import { NextResponse } from "next/server";
import {
  clampSeconds,
  getPreloadedTrack,
  isValidYoutubeVideoId,
  type MusicSource,
} from "@/lib/music";
import {
  isValidRoomCode,
  isValidUuid,
  mapRpcRoom,
  normalizeRoomCode,
  type RpcRoomPayload,
} from "@/lib/rooms";
import { handleRouteError, roomErrorJson } from "@/lib/supabase/api-helpers";
import { getSupabaseServerClient } from "@/lib/supabase/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface SetRoomMusicRpcResult {
  status: "updated" | "invalid_format" | "invalid" | "expired" | "forbidden";
  room?: RpcRoomPayload;
}

export async function PATCH(request: Request) {
  try {
    const body = (await request.json().catch(() => null)) as {
      code?: unknown;
      participantId?: unknown;
      source?: unknown;
      trackId?: unknown;
      title?: unknown;
      startSeconds?: unknown;
    } | null;

    const code = normalizeRoomCode(
      typeof body?.code === "string" ? body.code : "",
    );
    const participantId =
      typeof body?.participantId === "string" ? body.participantId.trim() : "";

    if (!isValidRoomCode(code) || !isValidUuid(participantId)) {
      return roomErrorJson("INVALID_FORMAT", 400);
    }

    const rawSource = body?.source;
    let source: MusicSource | null = null;
    let trackId: string | null = null;
    let title: string | null = null;
    let startSeconds = 0;

    if (rawSource === null) {
      source = null;
    } else if (rawSource === "youtube") {
      const candidateId =
        typeof body?.trackId === "string" ? body.trackId.trim() : "";
      if (!isValidYoutubeVideoId(candidateId)) {
        return roomErrorJson(
          "INVALID_FORMAT",
          400,
          "Enter a valid YouTube link or 11-character video ID.",
        );
      }
      source = "youtube";
      trackId = candidateId;
      title =
        typeof body?.title === "string" && body.title.trim()
          ? body.title.trim().slice(0, 120)
          : `YouTube (${candidateId})`;
      startSeconds =
        typeof body?.startSeconds === "number"
          ? clampSeconds(body.startSeconds)
          : 0;
    } else if (rawSource === "preloaded") {
      const candidateId =
        typeof body?.trackId === "string" ? body.trackId.trim() : "";
      const track = getPreloadedTrack(candidateId);
      if (!track) {
        return roomErrorJson(
          "INVALID_FORMAT",
          400,
          "Selected preloaded track does not exist.",
        );
      }
      source = "preloaded";
      trackId = track.id;
      title = track.title;
      startSeconds =
        typeof body?.startSeconds === "number"
          ? clampSeconds(body.startSeconds)
          : 0;
    } else {
      return roomErrorJson(
        "INVALID_FORMAT",
        400,
        "Music source must be 'youtube', 'preloaded', or null.",
      );
    }

    const supabase = getSupabaseServerClient();
    const { data, error } = await supabase.rpc("set_room_music", {
      p_code: code,
      p_participant_id: participantId,
      p_source: source,
      p_track_id: trackId,
      p_title: title,
      p_start_seconds: startSeconds,
    });

    if (error) {
      console.error("[PATCH /api/rooms/music] RPC error:", error);
      return roomErrorJson("SERVER_ERROR", 500);
    }

    const result = data as SetRoomMusicRpcResult | null;

    switch (result?.status) {
      case "invalid_format":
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
          { room: mapRpcRoom(result.room) },
          { status: 200 },
        );
      default:
        return roomErrorJson("SERVER_ERROR", 500);
    }
  } catch (err) {
    return handleRouteError(err);
  }
}
