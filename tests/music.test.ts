import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  formatSeconds,
  getMusicSelectionKey,
  getPreloadedTrack,
  getYouTubeEmbedErrorMessage,
  parseTimeToSeconds,
  parseYouTubeUrl,
  PRELOADED_TRACKS,
} from "../src/lib/music.ts";

describe("YouTube URL & timestamp parsing", () => {
  it("parses standard watch, youtu.be, shorts, embed, and YouTube Music URLs", () => {
    assert.deepEqual(
      parseYouTubeUrl("https://www.youtube.com/watch?v=dQw4w9WgXcQ"),
      { videoId: "dQw4w9WgXcQ", startSeconds: 0 },
    );
    assert.deepEqual(
      parseYouTubeUrl("https://youtu.be/dQw4w9WgXcQ?t=43"),
      { videoId: "dQw4w9WgXcQ", startSeconds: 43 },
    );
    assert.deepEqual(
      parseYouTubeUrl("https://youtube.com/shorts/dQw4w9WgXcQ"),
      { videoId: "dQw4w9WgXcQ", startSeconds: 0 },
    );
    assert.deepEqual(
      parseYouTubeUrl("https://music.youtube.com/watch?v=dQw4w9WgXcQ&t=1m25s"),
      { videoId: "dQw4w9WgXcQ", startSeconds: 85 },
    );
    assert.deepEqual(
      parseYouTubeUrl("https://www.youtube.com/embed/dQw4w9WgXcQ?start=90"),
      { videoId: "dQw4w9WgXcQ", startSeconds: 90 },
    );
  });

  it("rejects non-YouTube URLs and malformed video IDs", () => {
    assert.equal(parseYouTubeUrl("https://vimeo.com/123456789"), null);
    assert.equal(parseYouTubeUrl("https://youtube.com/watch?v=short"), null);
    assert.equal(parseYouTubeUrl("not a url"), null);
  });

  it("parses and formats mm:ss, hh:mm:ss, and h/m/s timestamps cleanly", () => {
    assert.equal(parseTimeToSeconds("0:45"), 45);
    assert.equal(parseTimeToSeconds("2:05"), 125);
    assert.equal(parseTimeToSeconds("1m30s"), 90);
    assert.equal(parseTimeToSeconds("1:02:03"), 3723);
    assert.equal(formatSeconds(45), "0:45");
    assert.equal(formatSeconds(125), "2:05");
    assert.equal(formatSeconds(3723), "1:02:03");
  });
});

describe("Unembeddable YouTube error handling & preloaded catalog", () => {
  it("flags YouTube error codes 101 and 150 as unembeddable", () => {
    const e101 = getYouTubeEmbedErrorMessage(101);
    const e150 = getYouTubeEmbedErrorMessage(150);
    assert.equal(e101.unembeddable, true);
    assert.equal(e150.unembeddable, true);
    assert.match(e150.title, /embed/i);
  });

  it("maps preloaded tracks to /audio/ public paths and builds deterministic sync keys", () => {
    assert.ok(PRELOADED_TRACKS.length >= 4);
    for (const track of PRELOADED_TRACKS) {
      assert.equal(getPreloadedTrack(track.id)?.id, track.id);
      assert.ok(track.src.startsWith("/audio/"));
    }

    assert.equal(
      getMusicSelectionKey({
        source: "youtube",
        trackId: "dQw4w9WgXcQ",
        title: "Demo",
        startSeconds: 30,
      }),
      "youtube:dQw4w9WgXcQ:30",
    );
    assert.equal(getMusicSelectionKey(null), null);
  });
});
