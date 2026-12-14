import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  applyFilterToRgba,
  getPhotoFilter,
  isPhotoFilterId,
  PHOTO_FILTERS,
} from "../src/lib/filters.ts";
import {
  buildFrameStoragePath,
  buildStripStoragePath,
  COMBINED_FRAME_HEIGHT,
  COMBINED_FRAME_WIDTH,
  computeCenterCrop,
  computePoseIntervalMs,
  DEFAULT_STANDARD_TIMER_SECONDS,
  formatStripFilterLabel,
  HALF_FRAME_HEIGHT,
  HALF_FRAME_WIDTH,
  isStandardTimerSeconds,
  resolveStandardTimerSeconds,
  STANDARD_POSE_TRANSITION_MS,
  STANDARD_TIMER_OPTIONS,
  STRIP_HEIGHT,
  STRIP_WIDTH,
} from "../src/lib/strip.ts";

describe("Photo filters (iPhone Safari pixel pipeline)", () => {
  it("exposes all 6 required filters", () => {
    const ids = PHOTO_FILTERS.map((f) => f.id);
    assert.deepEqual(ids, ["none", "bw", "sepia", "warm", "cool", "vintage"]);
    for (const id of ids) {
      assert.equal(isPhotoFilterId(id), true);
      assert.equal(getPhotoFilter(id).id, id);
    }
    assert.equal(isPhotoFilterId("neon"), false);
  });

  it("leaves pixels untouched for none filter", () => {
    const pixels = new Uint8ClampedArray([180, 100, 60, 255]);
    applyFilterToRgba(pixels, "none");
    assert.deepEqual(Array.from(pixels), [180, 100, 60, 255]);
  });

  it("produces equal R/G/B grayscale channels for bw filter while preserving alpha", () => {
    const pixels = new Uint8ClampedArray([220, 90, 40, 200]);
    applyFilterToRgba(pixels, "bw");
    assert.equal(pixels[0], pixels[1]);
    assert.equal(pixels[1], pixels[2]);
    assert.equal(pixels[3], 200);
  });

  it("shifts red above blue for sepia and warm filters", () => {
    const sepiaPixels = new Uint8ClampedArray([120, 120, 120, 255]);
    applyFilterToRgba(sepiaPixels, "sepia");
    assert.ok(sepiaPixels[0] > sepiaPixels[2], "Sepia should warm red > blue");

    const warmPixels = new Uint8ClampedArray([120, 120, 120, 255]);
    applyFilterToRgba(warmPixels, "warm");
    assert.ok(warmPixels[0] > warmPixels[2], "Warm should lift red > blue");
  });

  it("shifts blue above red for cool filter", () => {
    const coolPixels = new Uint8ClampedArray([120, 120, 120, 255]);
    applyFilterToRgba(coolPixels, "cool");
    assert.ok(coolPixels[2] > coolPixels[0], "Cool should lift blue > red");
  });

  it("lifts deep shadows slightly for vintage matte aesthetic", () => {
    const darkPixel = new Uint8ClampedArray([0, 0, 0, 255]);
    applyFilterToRgba(darkPixel, "vintage");
    assert.ok(darkPixel[0] > 0 && darkPixel[1] > 0 && darkPixel[2] > 0);
  });
});

describe("Vertical strip geometry & storage paths", () => {
  it("keeps strip canvas well within iOS Safari's 16.7M pixel cap", () => {
    assert.equal(COMBINED_FRAME_WIDTH, HALF_FRAME_WIDTH * 2);
    assert.equal(COMBINED_FRAME_HEIGHT, HALF_FRAME_HEIGHT);
    assert.ok(
      STRIP_WIDTH * STRIP_HEIGHT < 16_777_216,
      "Strip canvas area must stay below iOS Safari 16.7MP limit",
    );
  });

  it("center-crops landscape webcam streams into 3:4 portrait half-frames without distortion", () => {
    const crop = computeCenterCrop(1280, 720, HALF_FRAME_WIDTH, HALF_FRAME_HEIGHT);
    assert.equal(crop.sy, 0);
    assert.equal(crop.sh, 720);
    assert.equal(crop.sw, 540);
    assert.equal(crop.sx, 370);
  });

  it("center-crops tall portrait phone streams into 3:4 half-frames without distortion", () => {
    const crop = computeCenterCrop(720, 1280, HALF_FRAME_WIDTH, HALF_FRAME_HEIGHT);
    assert.equal(crop.sx, 0);
    assert.equal(crop.sw, 720);
    assert.equal(crop.sh, 960);
    assert.equal(crop.sy, 160);
  });

  it("generates deterministic private storage paths per room, session, slot, and pose", () => {
    assert.equal(
      buildFrameStoragePath("room-1", "sess-1", 1, 3),
      "rooms/room-1/sessions/sess-1/slot-1/pose-3.png",
    );
    assert.equal(
      buildStripStoragePath("room-1", "sess-1"),
      "rooms/room-1/sessions/sess-1/strip.png",
    );
  });
});

describe("Together (Standard) mode countdown timer options", () => {
  it("exposes 3s, 5s, and 10s with 3s as the default", () => {
    assert.deepEqual([...STANDARD_TIMER_OPTIONS], [3, 5, 10]);
    assert.equal(DEFAULT_STANDARD_TIMER_SECONDS, 3);
  });

  it("validates allowed timer values and falls back cleanly on invalid inputs", () => {
    assert.equal(isStandardTimerSeconds(3), true);
    assert.equal(isStandardTimerSeconds(5), true);
    assert.equal(isStandardTimerSeconds(10), true);
    assert.equal(isStandardTimerSeconds(7), false);
    assert.equal(isStandardTimerSeconds("5"), false);
    assert.equal(isStandardTimerSeconds(null), false);

    assert.equal(resolveStandardTimerSeconds(5), 5);
    assert.equal(resolveStandardTimerSeconds(10), 10);
    assert.equal(resolveStandardTimerSeconds(99), 3);
    assert.equal(resolveStandardTimerSeconds(undefined, 5), 5);
  });

  it("scales pose interval duration with the chosen countdown timer", () => {
    assert.equal(computePoseIntervalMs(3), 3000 + STANDARD_POSE_TRANSITION_MS);
    assert.equal(computePoseIntervalMs(5), 5000 + STANDARD_POSE_TRANSITION_MS);
    assert.equal(computePoseIntervalMs(10), 10000 + STANDARD_POSE_TRANSITION_MS);
  });

  it("formats per-user strip filter labels cleanly whether filters match or differ", () => {
    assert.equal(formatStripFilterLabel("none", "none"), "NONE");
    assert.equal(formatStripFilterLabel("warm", "warm"), "WARM");
    assert.equal(formatStripFilterLabel("bw", "warm"), "B&W + WARM");
    assert.equal(formatStripFilterLabel("sepia"), "SEPIA");
  });
});
