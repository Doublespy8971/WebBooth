export type MusicSource = "youtube" | "preloaded";

export interface RoomMusicSelection {
  source: MusicSource;
  /** YouTube 11-char video ID (for youtube) or preloaded track ID (for preloaded). */
  trackId: string;
  title: string;
  /** Playback start timestamp in whole seconds (0..36000). */
  startSeconds: number;
}

export interface PreloadedTrack {
  id: string;
  title: string;
  vibe: string;
  filename: string;
  /** Public path served from /public/audio/<filename> */
  src: string;
}

export const PRELOADED_TRACKS: readonly PreloadedTrack[] = [
  {
    id: "golden-hour",
    title: "Golden Hour Lo-Fi",
    vibe: "Warm chill beat",
    filename: "golden-hour.mp3",
    src: "/audio/golden-hour.mp3",
  },
  {
    id: "midnight-polaroid",
    title: "Midnight Polaroid",
    vibe: "Dreamy synth pop",
    filename: "midnight-polaroid.mp3",
    src: "/audio/midnight-polaroid.mp3",
  },
  {
    id: "sunday-slow-dance",
    title: "Sunday Slow Dance",
    vibe: "Soft acoustic romance",
    filename: "sunday-slow-dance.mp3",
    src: "/audio/sunday-slow-dance.mp3",
  },
  {
    id: "velvet-booth",
    title: "Velvet Booth Jazz",
    vibe: "Cozy late-night groove",
    filename: "velvet-booth.mp3",
    src: "/audio/velvet-booth.mp3",
  },
] as const;

const YOUTUBE_VIDEO_ID_REGEX = /^[A-Za-z0-9_-]{11}$/;

export function getPreloadedTrack(id: string): PreloadedTrack | undefined {
  return PRELOADED_TRACKS.find((t) => t.id === id);
}

export function isValidYoutubeVideoId(id: string): boolean {
  return YOUTUBE_VIDEO_ID_REGEX.test(id);
}

/**
 * Parses a YouTube timestamp string such as "90", "90s", "1m30s", "1h2m3s", or "1:30"
 * into non-negative whole seconds.
 */
export function parseTimeToSeconds(raw: string): number {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return 0;

  // Plain integer seconds: "45" or "45s"
  if (/^\d+s?$/.test(trimmed)) {
    return clampSeconds(Number.parseInt(trimmed, 10));
  }

  // Colon format: "mm:ss" or "hh:mm:ss"
  if (/^\d+(:\d{1,2}){1,2}$/.test(trimmed)) {
    const parts = trimmed.split(":").map((p) => Number.parseInt(p, 10));
    if (parts.length === 2) {
      return clampSeconds(parts[0] * 60 + parts[1]);
    }
    if (parts.length === 3) {
      return clampSeconds(parts[0] * 3600 + parts[1] * 60 + parts[2]);
    }
  }

  // YouTube h/m/s format: "1h2m3s", "2m15s", "1m"
  const hmsMatch = trimmed.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s?)?$/);
  if (hmsMatch && (hmsMatch[1] || hmsMatch[2] || hmsMatch[3])) {
    const h = hmsMatch[1] ? Number.parseInt(hmsMatch[1], 10) : 0;
    const m = hmsMatch[2] ? Number.parseInt(hmsMatch[2], 10) : 0;
    const s = hmsMatch[3] ? Number.parseInt(hmsMatch[3], 10) : 0;
    return clampSeconds(h * 3600 + m * 60 + s);
  }

  return 0;
}

export function clampSeconds(seconds: number): number {
  if (!Number.isFinite(seconds) || seconds < 0) return 0;
  return Math.min(36_000, Math.floor(seconds));
}

export function formatSeconds(totalSeconds: number): string {
  const safe = clampSeconds(totalSeconds);
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;

  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }
  return `${minutes}:${String(secs).padStart(2, "0")}`;
}

export interface ParsedYouTubeLink {
  videoId: string;
  startSeconds: number;
}

/**
 * Extracts a YouTube 11-character video ID and optional start timestamp from
 * watch, share (youtu.be), shorts, embed, live, or YouTube Music URLs.
 */
export function parseYouTubeUrl(rawInput: string): ParsedYouTubeLink | null {
  const trimmed = rawInput.trim();
  if (!trimmed) return null;

  // Allow pasting a bare 11-char video ID directly
  if (isValidYoutubeVideoId(trimmed)) {
    return { videoId: trimmed, startSeconds: 0 };
  }

  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
  } catch {
    return null;
  }

  const host = url.hostname.toLowerCase().replace(/^www\./, "");
  let videoId: string | null = null;

  if (host === "youtu.be") {
    videoId = url.pathname.split("/").filter(Boolean)[0] ?? null;
  } else if (
    host === "youtube.com" ||
    host === "m.youtube.com" ||
    host === "music.youtube.com" ||
    host === "youtube-nocookie.com"
  ) {
    const segments = url.pathname.split("/").filter(Boolean);
    if (segments[0] === "watch") {
      videoId = url.searchParams.get("v");
    } else if (
      (segments[0] === "embed" ||
        segments[0] === "shorts" ||
        segments[0] === "live" ||
        segments[0] === "v") &&
      segments[1]
    ) {
      videoId = segments[1];
    }
  }

  if (!videoId || !isValidYoutubeVideoId(videoId)) {
    return null;
  }

  const rawTime = url.searchParams.get("t") ?? url.searchParams.get("start") ?? "";
  return {
    videoId,
    startSeconds: parseTimeToSeconds(rawTime),
  };
}

/**
 * Deterministic key representing a specific track + start time selection
 * (used to ensure both users tapped Ready for the exact same selection).
 */
export function getMusicSelectionKey(
  selection: RoomMusicSelection | null,
): string | null {
  if (!selection) return null;
  return `${selection.source}:${selection.trackId}:${selection.startSeconds}`;
}

/**
 * Maps YouTube IFrame Player API error codes to clear, actionable messages.
 * Codes 101 and 150 specifically indicate the video owner blocked embedding.
 */
export function getYouTubeEmbedErrorMessage(errorCode: number): {
  unembeddable: boolean;
  title: string;
  description: string;
} {
  if (errorCode === 101 || errorCode === 150) {
    return {
      unembeddable: true,
      title: "This YouTube video can't be embedded",
      description:
        "The video owner disabled playback on external websites. Paste another YouTube link or choose one of the preloaded tracks.",
    };
  }

  if (errorCode === 100) {
    return {
      unembeddable: true,
      title: "YouTube video unavailable",
      description:
        "This video is private or was removed. Try a different YouTube link or a preloaded track.",
    };
  }

  if (errorCode === 2) {
    return {
      unembeddable: true,
      title: "Invalid YouTube video",
      description:
        "Check the YouTube link and paste a valid video URL.",
    };
  }

  return {
    unembeddable: false,
    title: "YouTube playback error",
    description:
      "The video couldn't play in this browser. Try another YouTube link or pick a preloaded track.",
  };
}
