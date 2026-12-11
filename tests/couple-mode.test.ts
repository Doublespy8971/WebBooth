import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildCoupleFramePath,
  buildCoupleStripPath,
  computeCoupleTurn,
  hasAllEightCoupleShots,
  selectSignableCoupleShots,
  shouldPollCoupleState,
  withTimeout,
  type RawCoupleShotRecord,
} from "../src/lib/couple.ts";

describe("Couple mode turn order (4 poses, User A then User B)", () => {
  it("alternates User A (slot 1) then User B (slot 2) across poses 1 to 4", () => {
    const expected = [
      { takenCount: 0, currentPose: 1, currentTurnSlot: 1, completed: false },
      { takenCount: 1, currentPose: 1, currentTurnSlot: 2, completed: false },
      { takenCount: 2, currentPose: 2, currentTurnSlot: 1, completed: false },
      { takenCount: 3, currentPose: 2, currentTurnSlot: 2, completed: false },
      { takenCount: 4, currentPose: 3, currentTurnSlot: 1, completed: false },
      { takenCount: 5, currentPose: 3, currentTurnSlot: 2, completed: false },
      { takenCount: 6, currentPose: 4, currentTurnSlot: 1, completed: false },
      { takenCount: 7, currentPose: 4, currentTurnSlot: 2, completed: false },
      { takenCount: 8, currentPose: 4, currentTurnSlot: null, completed: true },
    ];

    for (const row of expected) {
      assert.deepEqual(computeCoupleTurn(row.takenCount), row);
    }
  });
});

describe("Couple mode hidden-until-reveal security gate", () => {
  const makeShot = (slot: 1 | 2, pose: number): RawCoupleShotRecord => ({
    slot,
    pose_index: pose,
    storage_path: buildCoupleFramePath("room-1", "sess-1", slot, pose),
  });

  it("never signs partner photos while fewer than 8 shots are taken (even at 7/8)", () => {
    const sevenShots: RawCoupleShotRecord[] = [
      makeShot(1, 1),
      makeShot(2, 1),
      makeShot(1, 2),
      makeShot(2, 2),
      makeShot(1, 3),
      makeShot(2, 3),
      makeShot(1, 4), // 7th shot taken — User B still needs Pose 4
    ];

    assert.equal(hasAllEightCoupleShots(sevenShots), false);

    // User B (slot 2) requests state at 7/8:
    const forSlot2 = selectSignableCoupleShots(sevenShots, 2);
    assert.equal(forSlot2.allowReveal, false);
    assert.deepEqual(forSlot2.partnerTakenPoses, [1, 2, 3, 4]);
    assert.equal(
      forSlot2.shotsToSign.every((s) => s.slot === 2),
      true,
      "Slot 2 must only receive signed URLs for its own shots before 8/8",
    );
    assert.equal(forSlot2.shotsToSign.length, 3);

    // User A (slot 1) requests state at 7/8:
    const forSlot1 = selectSignableCoupleShots(sevenShots, 1);
    assert.equal(forSlot1.allowReveal, false);
    assert.deepEqual(forSlot1.partnerTakenPoses, [1, 2, 3]);
    assert.equal(
      forSlot1.shotsToSign.every((s) => s.slot === 1),
      true,
      "Slot 1 must only receive signed URLs for its own shots before 8/8",
    );
    assert.equal(forSlot1.shotsToSign.length, 4);
  });

  it("unlocks all 8 photos for reveal strictly once all 8 distinct shots exist", () => {
    const allEight: RawCoupleShotRecord[] = [
      makeShot(1, 1),
      makeShot(2, 1),
      makeShot(1, 2),
      makeShot(2, 2),
      makeShot(1, 3),
      makeShot(2, 3),
      makeShot(1, 4),
      makeShot(2, 4),
    ];

    assert.equal(hasAllEightCoupleShots(allEight), true);

    const forSlot1 = selectSignableCoupleShots(allEight, 1);
    assert.equal(forSlot1.allowReveal, true);
    assert.equal(forSlot1.shotsToSign.length, 8);

    const forSlot2 = selectSignableCoupleShots(allEight, 2);
    assert.equal(forSlot2.allowReveal, true);
    assert.equal(forSlot2.shotsToSign.length, 8);
  });

  it("isolates Couple storage paths under rooms/<roomId>/couple/<sessionId>/", () => {
    assert.equal(
      buildCoupleFramePath("r1", "s1", 1, 2),
      "rooms/r1/couple/s1/slot-1/pose-2.png",
    );
    assert.equal(
      buildCoupleStripPath("r1", "s1"),
      "rooms/r1/couple/s1/strip.png",
    );
  });
});

describe("Couple mode polling & timeout resilience", () => {
  it("polls while waiting for partner turn or missing reveal URLs, and stops once strip is revealed", () => {
    // Waiting on partner's turn -> poll
    assert.equal(
      shouldPollCoupleState({
        sessionStatus: "in_progress",
        currentTurnSlot: 2,
        callerSlot: 1,
        hasRevealUrls: false,
        hasStripPreview: false,
        isCapturing: false,
      }),
      true,
    );

    // Own turn -> no polling needed
    assert.equal(
      shouldPollCoupleState({
        sessionStatus: "in_progress",
        currentTurnSlot: 1,
        callerSlot: 1,
        hasRevealUrls: false,
        hasStripPreview: false,
        isCapturing: false,
      }),
      false,
    );

    // Completed without reveal URLs yet -> poll
    assert.equal(
      shouldPollCoupleState({
        sessionStatus: "completed",
        currentTurnSlot: null,
        callerSlot: 1,
        hasRevealUrls: false,
        hasStripPreview: false,
        isCapturing: false,
      }),
      true,
    );

    // Completed with strip revealed -> stop polling
    assert.equal(
      shouldPollCoupleState({
        sessionStatus: "completed",
        currentTurnSlot: null,
        callerSlot: 2,
        hasRevealUrls: true,
        hasStripPreview: true,
        isCapturing: false,
      }),
      false,
    );
  });

  it("rejects with timeout message when reveal stalls", async () => {
    await assert.rejects(
      withTimeout(
        new Promise((resolve) => setTimeout(resolve, 200)),
        20,
        "Timed out revealing strip",
      ),
      /Timed out revealing strip/,
    );

    const fast = await withTimeout(Promise.resolve("ok"), 200, "Never fires");
    assert.equal(fast, "ok");
  });
});
