import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  formatRemainingTime,
  formatRoomStorageFolder,
  generateRoomCode,
  getRoomChannelName,
  getRoomErrorCopy,
  isValidRoomCode,
  isValidUuid,
  normalizeRoomCode,
  ROOM_CODE_ALPHABET,
  ROOM_CODE_LENGTH,
} from "../src/lib/rooms.ts";

describe("Room code generation & validation", () => {
  it("generates 6-character codes from the unambiguous alphabet", () => {
    const generated = new Set<string>();
    for (let i = 0; i < 100; i++) {
      const code = generateRoomCode();
      assert.equal(code.length, ROOM_CODE_LENGTH);
      assert.equal(isValidRoomCode(code), true);
      for (const ch of code) {
        assert.ok(
          ROOM_CODE_ALPHABET.includes(ch),
          `Unexpected character ${ch} in ${code}`,
        );
      }
      generated.add(code);
    }
    assert.ok(generated.size > 95, "Expected high uniqueness across 100 codes");
  });

  it("normalizes user input and rejects malformed codes", () => {
    assert.equal(normalizeRoomCode(" ab-3k 9q "), "AB3K9Q");
    assert.equal(isValidRoomCode("AB3K9Q"), true);
    assert.equal(isValidRoomCode("AB3K9"), false);
    assert.equal(isValidRoomCode("AB3K9Q1"), false);
    assert.equal(isValidRoomCode("ab3k9q"), false);
  });

  it("validates participant UUIDs", () => {
    assert.equal(isValidUuid("550e8400-e29b-41d4-a716-446655440000"), true);
    assert.equal(isValidUuid("not-a-uuid"), false);
    assert.equal(isValidUuid(""), false);
  });

  it("builds deterministic Realtime channel names", () => {
    assert.equal(getRoomChannelName(" ab3k9q "), "photobooth-room:AB3K9Q");
  });

  it("formats sortable UTC date-timestamp Supabase Storage room folder names", () => {
    assert.equal(
      formatRoomStorageFolder("2026-12-16T16:05:28.412Z", "ab12cd"),
      "2026-12-16_16-05-28_AB12CD",
    );
    assert.equal(
      formatRoomStorageFolder(new Date("2026-01-03T04:07:09Z"), " k9m2p4 "),
      "2026-01-03_04-07-09_K9M2P4",
    );
    const earlier = formatRoomStorageFolder("2026-12-16T09:00:00Z", "ZZZ999");
    const later = formatRoomStorageFolder("2026-12-16T10:00:00Z", "AAA222");
    assert.ok(earlier < later, "Folder names should sort chronologically");
  });
});

describe("Room expiration & error messages", () => {
  it("formats remaining time and detects expiration accurately", () => {
    const now = Date.parse("2026-12-11T12:00:00.000Z");

    const active = formatRemainingTime("2026-12-12T12:00:00.000Z", now);
    assert.equal(active.expired, false);
    assert.equal(active.label, "24h 0m left");

    const short = formatRemainingTime("2026-12-11T12:42:00.000Z", now);
    assert.equal(short.expired, false);
    assert.equal(short.label, "42m left");

    const expired = formatRemainingTime("2026-12-11T11:59:59.000Z", now);
    assert.equal(expired.expired, true);
    assert.equal(expired.label, "Expired");
  });

  it("provides distinct copy for invalid, full, and expired rooms", () => {
    const invalid = getRoomErrorCopy("INVALID_CODE");
    const full = getRoomErrorCopy("ROOM_FULL");
    const expired = getRoomErrorCopy("ROOM_EXPIRED");

    assert.match(invalid.title, /invalid/i);
    assert.match(full.title, /full/i);
    assert.match(expired.title, /expired/i);
  });
});
