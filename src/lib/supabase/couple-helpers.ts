import "server-only";

import { NextResponse } from "next/server";
import {
  COUPLE_TOTAL_POSES,
  selectSignableCoupleShots,
  type CoupleRevealUrls,
  type CoupleSessionStatus,
  type CoupleStateResponse,
  type RawCoupleShotRecord,
} from "@/lib/couple";
import { isPhotoFilterId, type PhotoFilterId } from "@/lib/filters";
import type { RoomSlot } from "@/lib/rooms";
import { PHOTOBOOTH_STORAGE_BUCKET } from "@/lib/strip";
import { roomErrorJson } from "@/lib/supabase/api-helpers";
import { getSupabaseServerClient } from "@/lib/supabase/server";

const SIGNED_COUPLE_READ_TTL_SECONDS = 3600; // 1 hour

export interface CoupleRpcSessionPayload {
  id: string;
  filter: string;
  status: CoupleSessionStatus;
  taken_count: number;
  current_pose: number;
  current_turn_slot: RoomSlot | null;
  created_at: string;
  updated_at: string;
}

export interface CoupleRpcEnvelope {
  status:
    | "ok"
    | "invalid_format"
    | "invalid"
    | "expired"
    | "forbidden"
    | "session_mismatch"
    | "already_completed"
    | "not_your_turn";
  room_id?: string;
  code?: string;
  caller_slot?: RoomSlot;
  expected_pose?: number;
  expected_slot?: RoomSlot;
  session?: CoupleRpcSessionPayload;
  shots?: RawCoupleShotRecord[];
}

export function mapCoupleRpcError(
  result: CoupleRpcEnvelope | null,
): NextResponse | null {
  if (!result) {
    return roomErrorJson("SERVER_ERROR", 500);
  }

  switch (result.status) {
    case "ok":
      return null;
    case "invalid_format":
      return roomErrorJson("INVALID_FORMAT", 400);
    case "invalid":
      return roomErrorJson("INVALID_CODE", 404);
    case "expired":
      return roomErrorJson("ROOM_EXPIRED", 410);
    case "forbidden":
      return roomErrorJson("FORBIDDEN", 403);
    case "session_mismatch":
      return NextResponse.json(
        {
          error: "SESSION_MISMATCH",
          message:
            "This Take Turns shoot was reset or replaced. Syncing the latest session…",
        },
        { status: 409 },
      );
    case "already_completed":
      return NextResponse.json(
        {
          error: "ALREADY_COMPLETED",
          message: "All 8 poses have already been taken for this session.",
        },
        { status: 409 },
      );
    case "not_your_turn":
      return NextResponse.json(
        {
          error: "NOT_YOUR_TURN",
          message: `It's currently Guest ${result.expected_slot ?? 1}'s turn for Pose ${result.expected_pose ?? 1}.`,
          expectedPose: result.expected_pose ?? null,
          expectedSlot: result.expected_slot ?? null,
        },
        { status: 409 },
      );
    default:
      return roomErrorJson("SERVER_ERROR", 500);
  }
}

/**
 * Converts a Couple RPC envelope into a client-safe CoupleStateResponse.
 *
 * Security guarantee: partner photo paths are NEVER signed or returned until
 * all 8 shots exist in Postgres (`allowReveal === true`).
 */
export async function buildSanitizedCoupleState(
  result: CoupleRpcEnvelope,
): Promise<CoupleStateResponse> {
  if (!result.session || !result.caller_slot) {
    throw new Error("Incomplete Couple RPC payload.");
  }

  const callerSlot = result.caller_slot;
  const rawShots = Array.isArray(result.shots) ? result.shots : [];
  const { allowReveal, shotsToSign, partnerTakenPoses } =
    selectSignableCoupleShots(rawShots, callerSlot);

  const signedUrlByPath = new Map<string, string>();

  if (shotsToSign.length > 0) {
    const supabase = getSupabaseServerClient();
    const paths = shotsToSign.map((s) => s.storage_path);
    const { data, error } = await supabase.storage
      .from(PHOTOBOOTH_STORAGE_BUCKET)
      .createSignedUrls(paths, SIGNED_COUPLE_READ_TTL_SECONDS);

    if (error) {
      throw new Error(`Failed to sign Couple shot URLs: ${error.message}`);
    }

    if (data) {
      for (const entry of data) {
        if (entry.path && entry.signedUrl && !entry.error) {
          signedUrlByPath.set(entry.path, entry.signedUrl);
        }
      }
    }
  }

  const ownPhotoUrls: Record<number, string> = {};
  for (const shot of shotsToSign) {
    if (shot.slot === callerSlot) {
      const url = signedUrlByPath.get(shot.storage_path);
      if (url) {
        ownPhotoUrls[shot.pose_index] = url;
      }
    }
  }

  let reveal: CoupleRevealUrls | null = null;
  if (allowReveal) {
    const slot1Urls: string[] = [];
    const slot2Urls: string[] = [];
    let allSigned = true;

    for (let pose = 1; pose <= COUPLE_TOTAL_POSES; pose++) {
      const s1 = shotsToSign.find((s) => s.slot === 1 && s.pose_index === pose);
      const s2 = shotsToSign.find((s) => s.slot === 2 && s.pose_index === pose);
      const u1 = s1 ? signedUrlByPath.get(s1.storage_path) : undefined;
      const u2 = s2 ? signedUrlByPath.get(s2.storage_path) : undefined;

      if (!u1 || !u2) {
        allSigned = false;
        break;
      }
      slot1Urls.push(u1);
      slot2Urls.push(u2);
    }

    if (allSigned) {
      reveal = { slot1Urls, slot2Urls };
    }
  }

  const filter: PhotoFilterId = isPhotoFilterId(result.session.filter)
    ? result.session.filter
    : "none";

  return {
    callerSlot,
    session: {
      id: result.session.id,
      filter,
      status: allowReveal ? "completed" : "in_progress",
      takenCount: result.session.taken_count,
      currentPose: result.session.current_pose,
      currentTurnSlot: allowReveal ? null : result.session.current_turn_slot,
      createdAt: result.session.created_at,
      updatedAt: result.session.updated_at,
    },
    ownPhotoUrls,
    partnerTakenPoses,
    reveal,
  };
}
