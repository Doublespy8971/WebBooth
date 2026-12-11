import type { PhotoFilterId } from "./filters.ts";
import type { RoomSlot } from "./rooms.ts";

export const COUPLE_TOTAL_POSES = 4;
export const COUPLE_TOTAL_SHOTS = 8;
export const COUPLE_POLL_INTERVAL_MS = 2_500;
export const COUPLE_REVEAL_TIMEOUT_MS = 20_000;

export type CoupleSessionStatus = "in_progress" | "completed";

export interface CoupleTurnInfo {
  completed: boolean;
  takenCount: number;
  currentPose: number;
  currentTurnSlot: RoomSlot | null;
}

export interface RawCoupleShotRecord {
  slot: RoomSlot;
  pose_index: number;
  storage_path: string;
  created_at?: string;
}

export interface CoupleSessionSummary {
  id: string;
  filter: PhotoFilterId;
  status: CoupleSessionStatus;
  takenCount: number;
  currentPose: number;
  currentTurnSlot: RoomSlot | null;
  createdAt: string;
  updatedAt: string;
}

export interface CoupleRevealUrls {
  slot1Urls: string[];
  slot2Urls: string[];
}

export interface CoupleStateResponse {
  callerSlot: RoomSlot;
  session: CoupleSessionSummary;
  /** Signed read URLs for the caller's OWN already-taken poses (restored across page refresh). */
  ownPhotoUrls: Record<number, string>;
  /** Pose numbers (1..4) that the partner has already taken — zero URLs or storage paths! */
  partnerTakenPoses: number[];
  /** Strictly null until all 8 shots are taken; unlocked with all 8 signed URLs once 8/8 exist. */
  reveal: CoupleRevealUrls | null;
}

/**
 * Pure turn state machine for Couple mode:
 * Pose 1: User A (slot 1) -> User B (slot 2)
 * Pose 2: User A (slot 1) -> User B (slot 2)
 * Pose 3: User A (slot 1) -> User B (slot 2)
 * Pose 4: User A (slot 1) -> User B (slot 2)
 */
export function computeCoupleTurn(takenCount: number): CoupleTurnInfo {
  const clamped = Math.max(0, Math.min(COUPLE_TOTAL_SHOTS, Math.floor(takenCount)));
  if (clamped >= COUPLE_TOTAL_SHOTS) {
    return {
      completed: true,
      takenCount: COUPLE_TOTAL_SHOTS,
      currentPose: COUPLE_TOTAL_POSES,
      currentTurnSlot: null,
    };
  }

  return {
    completed: false,
    takenCount: clamped,
    currentPose: Math.floor(clamped / 2) + 1,
    currentTurnSlot: clamped % 2 === 0 ? 1 : 2,
  };
}

/**
 * Dedicated Couple Mode private storage paths (isolated from Standard Mode).
 */
export function buildCoupleFramePath(
  roomId: string,
  sessionId: string,
  slot: RoomSlot,
  poseIndex: number,
): string {
  return `rooms/${roomId}/couple/${sessionId}/slot-${slot}/pose-${poseIndex}.png`;
}

export function buildCoupleStripPath(
  roomId: string,
  sessionId: string,
): string {
  return `rooms/${roomId}/couple/${sessionId}/strip.png`;
}

/**
 * Verifies all 8 distinct shots (poses 1..4 for both slots 1 and 2) exist.
 */
export function hasAllEightCoupleShots(
  shots: readonly RawCoupleShotRecord[],
): boolean {
  if (shots.length < COUPLE_TOTAL_SHOTS) return false;
  const seen = new Set<string>();
  for (const s of shots) {
    if (
      (s.slot === 1 || s.slot === 2) &&
      s.pose_index >= 1 &&
      s.pose_index <= COUPLE_TOTAL_POSES
    ) {
      seen.add(`${s.slot}-${s.pose_index}`);
    }
  }
  return seen.size === COUPLE_TOTAL_SHOTS;
}

/**
 * Security gate: determines which storage paths the server is allowed to sign.
 *
 * Until ALL 8 shots exist, ONLY the caller's own shots may be signed.
 * Partner shots are NEVER included in the signable list before 8/8 completion.
 */
export function selectSignableCoupleShots(
  shots: readonly RawCoupleShotRecord[],
  callerSlot: RoomSlot,
): {
  allowReveal: boolean;
  shotsToSign: RawCoupleShotRecord[];
  partnerTakenPoses: number[];
} {
  const allowReveal = hasAllEightCoupleShots(shots);

  const partnerTakenPoses = shots
    .filter((s) => s.slot !== callerSlot)
    .map((s) => s.pose_index)
    .sort((a, b) => a - b);

  if (allowReveal) {
    return {
      allowReveal: true,
      shotsToSign: [...shots],
      partnerTakenPoses,
    };
  }

  return {
    allowReveal: false,
    shotsToSign: shots.filter((s) => s.slot === callerSlot),
    partnerTakenPoses,
  };
}

/**
 * Determines whether CoupleBooth should actively poll `/api/rooms/couple/state`
 * so the client never depends solely on a single Realtime broadcast.
 */
export function shouldPollCoupleState(params: {
  sessionStatus: CoupleSessionStatus | null;
  currentTurnSlot: RoomSlot | null;
  callerSlot: RoomSlot;
  hasRevealUrls: boolean;
  hasStripPreview: boolean;
  isCapturing: boolean;
}): boolean {
  if (params.isCapturing) return false;
  if (!params.sessionStatus) return true;
  if (params.sessionStatus === "in_progress") {
    // Poll while waiting for the partner's turn to finish
    return params.currentTurnSlot !== params.callerSlot;
  }
  // Completed: keep polling only if signed reveal URLs aren't present yet and strip isn't built
  return !params.hasRevealUrls && !params.hasStripPreview;
}

/**
 * Races a promise against a deadline so reveal/network calls can never hang forever.
 */
export function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  timeoutMessage: string,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(timeoutMessage));
    }, timeoutMs);

    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}
