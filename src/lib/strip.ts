import {
  applyFilterCanvasOverlay,
  applyFilterToRgba,
  getPhotoFilter,
  type PhotoFilterId,
} from "./filters.ts";

export const PHOTOBOOTH_STORAGE_BUCKET = "photobooth-private";
export const STANDARD_TOTAL_POSES = 4;

// Per-person half-frame dimensions (3:4 portrait — works naturally for both phone and laptop webcams)
export const HALF_FRAME_WIDTH = 480;
export const HALF_FRAME_HEIGHT = 640;

// Combined vertical strip layout (1080 x 2920 = 3.15M px, comfortably within iOS Safari's 16.7M px canvas cap)
export const COMBINED_FRAME_WIDTH = HALF_FRAME_WIDTH * 2; // 960
export const COMBINED_FRAME_HEIGHT = HALF_FRAME_HEIGHT; // 640
export const STRIP_PADDING_X = 60;
export const STRIP_TOP_PADDING = 88;
export const STRIP_FRAME_GAP = 32;
export const STRIP_FOOTER_HEIGHT = 176;
export const STRIP_WIDTH = COMBINED_FRAME_WIDTH + STRIP_PADDING_X * 2; // 1080
export const STRIP_HEIGHT =
  STRIP_TOP_PADDING +
  STANDARD_TOTAL_POSES * COMBINED_FRAME_HEIGHT +
  (STANDARD_TOTAL_POSES - 1) * STRIP_FRAME_GAP +
  STRIP_FOOTER_HEIGHT; // 2920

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

export interface ComposeVerticalStripInput {
  slot1Urls: string[];
  slot2Urls: string[];
  roomCode: string;
  filterId: PhotoFilterId;
  modeLabel?: "STANDARD" | "COUPLE";
  capturedAt?: Date;
}

/**
 * Combines 4 pairs of captured halves into a vertical photobooth strip PNG.
 * Each of the 4 frames is split down the middle: left half = Guest 1, right half = Guest 2.
 */
export async function composeVerticalStrip({
  slot1Urls,
  slot2Urls,
  roomCode,
  filterId,
  modeLabel = "STANDARD",
  capturedAt = new Date(),
}: ComposeVerticalStripInput): Promise<Blob> {
  if (
    slot1Urls.length !== STANDARD_TOTAL_POSES ||
    slot2Urls.length !== STANDARD_TOTAL_POSES
  ) {
    throw new Error("Expected 4 frames from each participant.");
  }

  const loaded = await Promise.all([
    ...slot1Urls.map((url) => loadImageFromSignedUrl(url)),
    ...slot2Urls.map((url) => loadImageFromSignedUrl(url)),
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

    // Archival warm paper strip background
    ctx.fillStyle = "#FAF6F0";
    ctx.fillRect(0, 0, STRIP_WIDTH, STRIP_HEIGHT);

    // Subtle outer hairline frame
    ctx.strokeStyle = "#E6DDD2";
    ctx.lineWidth = 4;
    ctx.strokeRect(18, 18, STRIP_WIDTH - 36, STRIP_HEIGHT - 36);

    // Top strip header
    ctx.fillStyle = "#7D7268";
    ctx.font = "600 18px ui-monospace, SFMono-Regular, Menlo, monospace";
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";
    ctx.fillText(`WEBBOOTH · ${modeLabel}`, STRIP_PADDING_X, 52);

    ctx.textAlign = "right";
    ctx.fillText(`ROOM ${roomCode.toUpperCase()}`, STRIP_WIDTH - STRIP_PADDING_X, 52);

    // Draw the 4 split frames
    for (let i = 0; i < STANDARD_TOTAL_POSES; i++) {
      const frameX = STRIP_PADDING_X;
      const frameY =
        STRIP_TOP_PADDING + i * (COMBINED_FRAME_HEIGHT + STRIP_FRAME_GAP);

      // Subtle frame backdrop & border
      ctx.fillStyle = "#1C1917";
      ctx.fillRect(
        frameX - 2,
        frameY - 2,
        COMBINED_FRAME_WIDTH + 4,
        COMBINED_FRAME_HEIGHT + 4,
      );

      // Left half — Guest 1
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

      // Right half — Guest 2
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
      ctx.fillStyle = "#FAF6F0";
      ctx.fillRect(
        frameX + HALF_FRAME_WIDTH - 2,
        frameY,
        4,
        COMBINED_FRAME_HEIGHT,
      );

      // Tasteful pose stamp in top-left corner of each frame
      ctx.fillStyle = "rgba(28, 25, 23, 0.45)";
      ctx.fillRect(frameX + 14, frameY + 14, 44, 28);
      ctx.fillStyle = "#FAF6F0";
      ctx.font = "600 15px ui-monospace, SFMono-Regular, Menlo, monospace";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(`0${i + 1}`, frameX + 36, frameY + 28);
    }

    // Footer imprint
    const footerTop =
      STRIP_TOP_PADDING +
      STANDARD_TOTAL_POSES * COMBINED_FRAME_HEIGHT +
      (STANDARD_TOTAL_POSES - 1) * STRIP_FRAME_GAP;

    ctx.fillStyle = "#1C1917";
    ctx.font = "400 52px Georgia, 'Times New Roman', serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText("WebBooth", STRIP_WIDTH / 2, footerTop + 68);

    const filterLabel = getPhotoFilter(filterId).label.toUpperCase();
    const formattedDate = capturedAt.toLocaleDateString("en-US", {
      month: "short",
      day: "numeric",
      year: "numeric",
    });

    ctx.fillStyle = "#7D7268";
    ctx.font = "500 18px ui-monospace, SFMono-Regular, Menlo, monospace";
    ctx.fillText(
      `${formattedDate}  ·  ${filterLabel}  ·  ${roomCode.toUpperCase()}`,
      STRIP_WIDTH / 2,
      footerTop + 124,
    );

    return await canvasToPngBlob(canvas);
  } finally {
    for (const item of loaded) {
      item.revoke();
    }
  }
}
