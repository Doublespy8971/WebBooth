import {
  applyFilterCanvasOverlay,
  applyFilterToRgba,
  getPhotoFilter,
  type PhotoFilterId,
} from "./filters.ts";

export const PHOTOBOOTH_STORAGE_BUCKET = "photobooth-private";
export const STANDARD_TOTAL_POSES = 4;

export const STANDARD_TIMER_OPTIONS = [3, 5, 10] as const;
export type StandardTimerSeconds = (typeof STANDARD_TIMER_OPTIONS)[number];
export const DEFAULT_STANDARD_TIMER_SECONDS: StandardTimerSeconds = 3;
export const STANDARD_POSE_TRANSITION_MS = 1150;

export function isStandardTimerSeconds(
  value: unknown,
): value is StandardTimerSeconds {
  return (
    typeof value === "number" &&
    (STANDARD_TIMER_OPTIONS as readonly number[]).includes(value)
  );
}

export function resolveStandardTimerSeconds(
  value: unknown,
  fallback: StandardTimerSeconds = DEFAULT_STANDARD_TIMER_SECONDS,
): StandardTimerSeconds {
  return isStandardTimerSeconds(value) ? value : fallback;
}

export function computePoseIntervalMs(
  countdownSeconds: StandardTimerSeconds,
): number {
  return countdownSeconds * 1000 + STANDARD_POSE_TRANSITION_MS;
}

// Per-person half-frame dimensions (3:4 portrait — works naturally for both phone and laptop webcams)
export const HALF_FRAME_WIDTH = 480;
export const HALF_FRAME_HEIGHT = 640;

// Combined vertical strip layout (1080 x 2920 = 3.15M px, comfortably within iOS Safari's 16.7M px canvas cap)
export const COMBINED_FRAME_WIDTH = HALF_FRAME_WIDTH * 2; // 960
export const COMBINED_FRAME_HEIGHT = HALF_FRAME_HEIGHT; // 640
export const STRIP_PADDING_X = 60;
export const STRIP_TOP_PADDING = 92;
export const STRIP_FRAME_GAP = 32;
export const STRIP_FOOTER_HEIGHT = 180;
export const STRIP_WIDTH = COMBINED_FRAME_WIDTH + STRIP_PADDING_X * 2; // 1080
export const STRIP_HEIGHT =
  STRIP_TOP_PADDING +
  STANDARD_TOTAL_POSES * COMBINED_FRAME_HEIGHT +
  (STANDARD_TOTAL_POSES - 1) * STRIP_FRAME_GAP +
  STRIP_FOOTER_HEIGHT; // 2924

export interface CropRect {
  sx: number;
  sy: number;
  sw: number;
  sh: number;
}

/**
 * Computes object-cover center crop coordinates to fit any source aspect ratio
 * cleanly into target dimensions without distortion.
 */
export function computeCenterCrop(
  sourceWidth: number,
  sourceHeight: number,
  targetWidth: number,
  targetHeight: number,
): CropRect {
  if (sourceWidth <= 0 || sourceHeight <= 0) {
    return { sx: 0, sy: 0, sw: targetWidth, sh: targetHeight };
  }

  const sourceRatio = sourceWidth / sourceHeight;
  const targetRatio = targetWidth / targetHeight;

  if (sourceRatio > targetRatio) {
    // Source is wider than target — crop horizontally
    const sw = sourceHeight * targetRatio;
    const sx = (sourceWidth - sw) / 2;
    return { sx, sy: 0, sw, sh: sourceHeight };
  }

  // Source is taller than target — crop vertically
  const sh = sourceWidth / targetRatio;
  const sy = (sourceHeight - sh) / 2;
  return { sx: 0, sy, sw: sourceWidth, sh };
}

/**
 * Deterministic private storage object paths scoped to room ID + shoot session UUID.
 */
export function buildFrameStoragePath(
  roomId: string,
  sessionId: string,
  slot: 1 | 2,
  poseIndex: number,
): string {
  return `rooms/${roomId}/sessions/${sessionId}/slot-${slot}/pose-${poseIndex}.png`;
}

export function buildStripStoragePath(
  roomId: string,
  sessionId: string,
): string {
  return `rooms/${roomId}/sessions/${sessionId}/strip.png`;
}

export function canvasToPngBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob) {
          resolve(blob);
        } else {
          reject(new Error("Failed to encode PNG image from canvas."));
        }
      },
      "image/png",
      1,
    );
  });
}

/**
 * Captures a single mirrored, center-cropped, pixel-filtered PNG frame from a live <video>.
 * Uses pixel-level RGBA filtering so it works reliably on iPhone Safari.
 */
export async function captureFilteredFrameBlob(
  video: HTMLVideoElement,
  filterId: PhotoFilterId,
  mirror = true,
): Promise<Blob> {
  const sourceW = video.videoWidth;
  const sourceH = video.videoHeight;

  if (!sourceW || !sourceH) {
    throw new Error("Camera stream is not ready yet.");
  }

  const canvas = document.createElement("canvas");
  canvas.width = HALF_FRAME_WIDTH;
  canvas.height = HALF_FRAME_HEIGHT;

  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) {
    throw new Error("Could not acquire 2D canvas context.");
  }

  const { sx, sy, sw, sh } = computeCenterCrop(
    sourceW,
    sourceH,
    HALF_FRAME_WIDTH,
    HALF_FRAME_HEIGHT,
  );

  ctx.save();
  if (mirror) {
    ctx.translate(HALF_FRAME_WIDTH, 0);
    ctx.scale(-1, 1);
  }
  ctx.drawImage(
    video,
    sx,
    sy,
    sw,
    sh,
    0,
    0,
    HALF_FRAME_WIDTH,
    HALF_FRAME_HEIGHT,
  );
  ctx.restore();

  if (filterId !== "none") {
    const imageData = ctx.getImageData(
      0,
      0,
      HALF_FRAME_WIDTH,
      HALF_FRAME_HEIGHT,
    );
    applyFilterToRgba(imageData.data, filterId);
    ctx.putImageData(imageData, 0, 0);
    applyFilterCanvasOverlay(ctx, HALF_FRAME_WIDTH, HALF_FRAME_HEIGHT, filterId);
  }

  return canvasToPngBlob(canvas);
}

/**
 * Resolves the actual `next/font/google` CSS font family names for Gochi Hand
 * and Patrick Hand and waits for them to load so `<canvas>` text uses the exact
 * sketchy web fonts in downloaded PNG strips.
 */
async function resolveStripFonts(): Promise<{
  headingFont: string;
  bodyFont: string;
}> {
  const fallbackHeading = '"Gochi Hand", cursive, sans-serif';
  const fallbackBody = '"Patrick Hand", cursive, sans-serif';

  if (typeof window === "undefined" || typeof document === "undefined") {
    return { headingFont: fallbackHeading, bodyFont: fallbackBody };
  }

  const styles = window.getComputedStyle(document.documentElement);
  const headingVar = styles.getPropertyValue("--font-gochi-hand").trim();
  const bodyVar = styles.getPropertyValue("--font-patrick-hand").trim();

  const headingFont = headingVar ? `${headingVar}, ${fallbackHeading}` : fallbackHeading;
  const bodyFont = bodyVar ? `${bodyVar}, ${fallbackBody}` : fallbackBody;

  if ("fonts" in document) {
    await Promise.allSettled([
      document.fonts.load(`400 60px ${headingFont}`),
      document.fonts.load(`400 28px ${bodyFont}`),
      document.fonts.ready,
    ]);
  }

  return { headingFont, bodyFont };
}

/**
 * Loads an image from a signed URL via fetch -> Blob -> objectURL to avoid
 * Safari's cross-origin image cache taint bug on <canvas>.
 */
async function loadImageFromSignedUrl(
  url: string,
  retries = 3,
): Promise<{ img: HTMLImageElement; revoke: () => void }> {
  let lastError: unknown;

  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const response = await fetch(url, { cache: "no-store" });
      if (!response.ok) {
        throw new Error(`Image fetch failed (${response.status})`);
      }
      const blob = await response.blob();
      const objectUrl = URL.createObjectURL(blob);

      try {
        const img = await new Promise<HTMLImageElement>((resolve, reject) => {
          const el = new Image();
          el.onload = () => resolve(el);
          el.onerror = () => reject(new Error("Failed to decode frame image."));
          el.src = objectUrl;
        });
        return { img, revoke: () => URL.revokeObjectURL(objectUrl) };
      } catch (decodeErr) {
        URL.revokeObjectURL(objectUrl);
        throw decodeErr;
      }
    } catch (err) {
      lastError = err;
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, 450 * (attempt + 1)));
      }
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new Error("Could not load captured frame.");
}

export type StripModeLabel = "TOGETHER" | "TAKE TURNS";

export function formatStripFilterLabel(
  slot1Filter: PhotoFilterId,
  slot2Filter?: PhotoFilterId,
): string {
  const firstLabel = getPhotoFilter(slot1Filter).label.toUpperCase();
  if (!slot2Filter || slot1Filter === slot2Filter) {
    return firstLabel;
  }
  const secondLabel = getPhotoFilter(slot2Filter).label.toUpperCase();
  return `${firstLabel} + ${secondLabel}`;
}

export interface ComposeVerticalStripInput {
  slot1Urls: string[];
  slot2Urls: string[];
  roomCode: string;
  filterId: PhotoFilterId;
  filterLabel?: string;
  modeLabel?: StripModeLabel;
  capturedAt?: Date;
}

/**
 * Draws a subtle rough deckle paper edge along top and bottom of the white strip canvas.
 */
function drawRoughPaperBackground(ctx: CanvasRenderingContext2D): void {
  // Soft pink outer backdrop behind rough edges
  ctx.fillStyle = "#FBEAF0";
  ctx.fillRect(0, 0, STRIP_WIDTH, STRIP_HEIGHT);

  // White paper sheet with organic jagged top & bottom edges
  ctx.beginPath();
  const topY = 18;
  const bottomY = STRIP_HEIGHT - 18;
  const step = 24;

  ctx.moveTo(14, topY);
  for (let x = 14; x <= STRIP_WIDTH - 14; x += step) {
    const jag = ((x / step) % 2 === 0 ? -5 : 4) + Math.sin(x * 0.05) * 2;
    ctx.lineTo(Math.min(x, STRIP_WIDTH - 14), topY + jag);
  }
  ctx.lineTo(STRIP_WIDTH - 14, bottomY);
  for (let x = STRIP_WIDTH - 14; x >= 14; x -= step) {
    const jag = ((x / step) % 2 === 0 ? 5 : -4) + Math.cos(x * 0.05) * 2;
    ctx.lineTo(Math.max(x, 14), bottomY + jag);
  }
  ctx.closePath();

  ctx.fillStyle = "#FFFFFF";
  ctx.fill();
  ctx.strokeStyle = "#EAD4DD";
  ctx.lineWidth = 3;
  ctx.stroke();
}

/**
 * Combines 4 pairs of captured halves into a vertical photobooth strip PNG.
 * Each of the 4 frames is split down the middle: left half = Person 1, right half = Person 2.
 * Uses Gochi Hand (headings) and Patrick Hand (body/metadata) drawn directly into the PNG.
 */
export async function composeVerticalStrip({
  slot1Urls,
  slot2Urls,
  roomCode,
  filterId,
  filterLabel: customFilterLabel,
  modeLabel = "TOGETHER",
  capturedAt = new Date(),
}: ComposeVerticalStripInput): Promise<Blob> {
  if (
    slot1Urls.length !== STANDARD_TOTAL_POSES ||
    slot2Urls.length !== STANDARD_TOTAL_POSES
  ) {
    throw new Error("Expected 4 frames from each participant.");
  }

  const [{ headingFont, bodyFont }, loaded] = await Promise.all([
    resolveStripFonts(),
    Promise.all([
      ...slot1Urls.map((url) => loadImageFromSignedUrl(url)),
      ...slot2Urls.map((url) => loadImageFromSignedUrl(url)),
    ]),
  ]);

  try {
    const slot1Images = loaded.slice(0, STANDARD_TOTAL_POSES).map((x) => x.img);
    const slot2Images = loaded.slice(STANDARD_TOTAL_POSES).map((x) => x.img);

    const canvas = document.createElement("canvas");
    canvas.width = STRIP_WIDTH;
    canvas.height = STRIP_HEIGHT;

    const ctx = canvas.getContext("2d");
    if (!ctx) {
      throw new Error("Could not initialize strip canvas.");
    }

    drawRoughPaperBackground(ctx);

    // Top strip header in Patrick Hand
    ctx.fillStyle = "#7A5D68";
    ctx.font = `400 26px ${bodyFont}`;
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";
    ctx.fillText(`DUO BOOTH · ${modeLabel}`, STRIP_PADDING_X, 56);

    ctx.textAlign = "right";
    ctx.fillText(`ROOM ${roomCode.toUpperCase()}`, STRIP_WIDTH - STRIP_PADDING_X, 56);

    // Draw the 4 split frames
    for (let i = 0; i < STANDARD_TOTAL_POSES; i++) {
      const frameX = STRIP_PADDING_X;
      const frameY =
        STRIP_TOP_PADDING + i * (COMBINED_FRAME_HEIGHT + STRIP_FRAME_GAP);

      // Subtle dark frame border
      ctx.fillStyle = "#23191E";
      ctx.fillRect(
        frameX - 3,
        frameY - 3,
        COMBINED_FRAME_WIDTH + 6,
        COMBINED_FRAME_HEIGHT + 6,
      );

      // Left half — Person 1 (Slot 1)
      ctx.drawImage(
        slot1Images[i],
        0,
        0,
        slot1Images[i].naturalWidth,
        slot1Images[i].naturalHeight,
        frameX,
        frameY,
        HALF_FRAME_WIDTH,
        HALF_FRAME_HEIGHT,
      );

      // Right half — Person 2 (Slot 2)
      ctx.drawImage(
        slot2Images[i],
        0,
        0,
        slot2Images[i].naturalWidth,
        slot2Images[i].naturalHeight,
        frameX + HALF_FRAME_WIDTH,
        frameY,
        HALF_FRAME_WIDTH,
        HALF_FRAME_HEIGHT,
      );

      // Clean center split hairline between the two halves
      ctx.fillStyle = "#FFFFFF";
      ctx.fillRect(
        frameX + HALF_FRAME_WIDTH - 2,
        frameY,
        4,
        COMBINED_FRAME_HEIGHT,
      );

      // Handwritten pose stamp in top-left corner of each frame
      ctx.fillStyle = "rgba(35, 25, 30, 0.52)";
      ctx.fillRect(frameX + 14, frameY + 14, 58, 34);
      ctx.fillStyle = "#FFFFFF";
      ctx.font = `400 24px ${bodyFont}`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(`${i + 1}/4`, frameX + 43, frameY + 32);
    }

    // Footer imprint in Gochi Hand & Patrick Hand
    const footerTop =
      STRIP_TOP_PADDING +
      STANDARD_TOTAL_POSES * COMBINED_FRAME_HEIGHT +
      (STANDARD_TOTAL_POSES - 1) * STRIP_FRAME_GAP;

    ctx.fillStyle = "#23191E";
    ctx.font = `400 62px ${headingFont}`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText("Duo Booth", STRIP_WIDTH / 2, footerTop + 68);

    const filterLabel =
      customFilterLabel ?? getPhotoFilter(filterId).label.toUpperCase();
    const formattedDate = capturedAt.toLocaleDateString("en-US", {
      month: "short",
      day: "numeric",
      year: "numeric",
    });

    ctx.fillStyle = "#7A5D68";
    ctx.font = `400 26px ${bodyFont}`;
    ctx.fillText(
      `${formattedDate}  ·  ${filterLabel}  ·  ${roomCode.toUpperCase()}`,
      STRIP_WIDTH / 2,
      footerTop + 128,
    );

    return await canvasToPngBlob(canvas);
  } finally {
    for (const item of loaded) {
      item.revoke();
    }
  }
}
