export type PhotoFilterId =
  | "none"
  | "bw"
  | "sepia"
  | "warm"
  | "cool"
  | "vintage";

export interface PhotoFilterDefinition {
  id: PhotoFilterId;
  label: string;
  description: string;
  /** CSS filter applied to the live <video> preview (fully supported on iOS Safari). */
  cssFilter: string;
  /** Optional CSS overlay gradient layered over the live preview to match the saved image. */
  previewOverlay: string | null;
  /** Swatch gradient for the filter selector chip. */
  swatch: string;
}

export const PHOTO_FILTERS: readonly PhotoFilterDefinition[] = [
  {
    id: "none",
    label: "None",
    description: "Natural camera colors",
    cssFilter: "none",
    previewOverlay: null,
    swatch: "linear-gradient(135deg, #f3ece4, #d8c8b8)",
  },
  {
    id: "bw",
    label: "B&W",
    description: "Crisp monochrome film",
    cssFilter: "grayscale(1) contrast(1.12)",
    previewOverlay: null,
    swatch: "linear-gradient(135deg, #27272a, #d4d4d8)",
  },
  {
    id: "sepia",
    label: "Sepia",
    description: "Classic warm darkroom",
    cssFilter: "sepia(0.95) contrast(1.04) brightness(0.98)",
    previewOverlay: null,
    swatch: "linear-gradient(135deg, #7c5334, #dec3a2)",
  },
  {
    id: "warm",
    label: "Warm",
    description: "Golden-hour glow",
    cssFilter: "sepia(0.24) saturate(1.22) contrast(1.04) brightness(1.03)",
    previewOverlay:
      "linear-gradient(180deg, rgba(255, 196, 128, 0.14), rgba(242, 140, 82, 0.08))",
    swatch: "linear-gradient(135deg, #e07a5f, #f6c28b)",
  },
  {
    id: "cool",
    label: "Cool",
    description: "Crisp twilight tones",
    cssFilter: "saturate(1.08) contrast(1.06) brightness(1.02) hue-rotate(-12deg)",
    previewOverlay:
      "linear-gradient(180deg, rgba(120, 185, 255, 0.14), rgba(88, 130, 220, 0.08))",
    swatch: "linear-gradient(135deg, #4f7cac, #b8d8f8)",
  },
  {
    id: "vintage",
    label: "Vintage",
    description: "Faded retro print + vignette",
    cssFilter: "sepia(0.38) contrast(0.92) brightness(1.04) saturate(0.82)",
    previewOverlay:
      "radial-gradient(circle at center, rgba(255, 238, 210, 0.08) 45%, rgba(42, 26, 18, 0.34) 100%)",
    swatch: "linear-gradient(135deg, #8c6d56, #d9c3a8)",
  },
] as const;

export function isPhotoFilterId(value: unknown): value is PhotoFilterId {
  return (
    value === "none" ||
    value === "bw" ||
    value === "sepia" ||
    value === "warm" ||
    value === "cool" ||
    value === "vintage"
  );
}

export function getPhotoFilter(id: PhotoFilterId): PhotoFilterDefinition {
  return PHOTO_FILTERS.find((f) => f.id === id) ?? PHOTO_FILTERS[0];
}

function clampByte(value: number): number {
  if (value <= 0) return 0;
  if (value >= 255) return 255;
  return Math.round(value);
}

function applySepiaPixel(
  r: number,
  g: number,
  b: number,
  amount: number,
): [number, number, number] {
  const sr = 0.393 * r + 0.769 * g + 0.189 * b;
  const sg = 0.349 * r + 0.686 * g + 0.168 * b;
  const sb = 0.272 * r + 0.534 * g + 0.131 * b;
  const inv = 1 - amount;
  return [r * inv + sr * amount, g * inv + sg * amount, b * inv + sb * amount];
}

function applySaturatePixel(
  r: number,
  g: number,
  b: number,
  amount: number,
): [number, number, number] {
  const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return [
    lum + (r - lum) * amount,
    lum + (g - lum) * amount,
    lum + (b - lum) * amount,
  ];
}

function applyContrastPixel(
  r: number,
  g: number,
  b: number,
  amount: number,
): [number, number, number] {
  return [
    (r - 128) * amount + 128,
    (g - 128) * amount + 128,
    (b - 128) * amount + 128,
  ];
}

function applyBrightnessPixel(
  r: number,
  g: number,
  b: number,
  amount: number,
): [number, number, number] {
  return [r * amount, g * amount, b * amount];
}

// W3C Filter Effects Level 1 hue-rotate matrix for a fixed angle in degrees
function buildHueRotateMatrix(degrees: number): readonly number[] {
  const rad = (degrees * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  return [
    0.213 + cos * 0.787 - sin * 0.213,
    0.715 - cos * 0.715 - sin * 0.715,
    0.072 - cos * 0.072 + sin * 0.928,
    0.213 - cos * 0.213 + sin * 0.143,
    0.715 + cos * 0.285 + sin * 0.14,
    0.072 - cos * 0.072 - sin * 0.283,
    0.213 - cos * 0.213 - sin * 0.787,
    0.715 - cos * 0.715 + sin * 0.715,
    0.072 + cos * 0.928 + sin * 0.072,
  ];
}

const COOL_HUE_MATRIX = buildHueRotateMatrix(-12);

/**
 * Pure pixel-level RGBA filter processor.
 *
 * Avoids `CanvasRenderingContext2D.filter`, which is unsupported or unreliable
 * on iPhone Safari, ensuring identical output on iOS Safari and desktop browsers.
 */
export function applyFilterToRgba(
  data: Uint8ClampedArray,
  filterId: PhotoFilterId,
): void {
  if (filterId === "none") return;

  const len = data.length;

  for (let i = 0; i < len; i += 4) {
    let r = data[i];
    let g = data[i + 1];
    let b = data[i + 2];

    switch (filterId) {
      case "bw": {
        const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        const c = (lum - 128) * 1.12 + 128;
        r = c;
        g = c;
        b = c;
        break;
      }
      case "sepia": {
        [r, g, b] = applySepiaPixel(r, g, b, 0.95);
        [r, g, b] = applyContrastPixel(r, g, b, 1.04);
        [r, g, b] = applyBrightnessPixel(r, g, b, 0.98);
        break;
      }
      case "warm": {
        [r, g, b] = applySepiaPixel(r, g, b, 0.24);
        [r, g, b] = applySaturatePixel(r, g, b, 1.22);
        [r, g, b] = applyContrastPixel(r, g, b, 1.04);
        [r, g, b] = applyBrightnessPixel(r, g, b, 1.03);
        r += 8;
        g += 3;
        b -= 5;
        break;
      }
      case "cool": {
        const hr =
          COOL_HUE_MATRIX[0] * r +
          COOL_HUE_MATRIX[1] * g +
          COOL_HUE_MATRIX[2] * b;
        const hg =
          COOL_HUE_MATRIX[3] * r +
          COOL_HUE_MATRIX[4] * g +
          COOL_HUE_MATRIX[5] * b;
        const hb =
          COOL_HUE_MATRIX[6] * r +
          COOL_HUE_MATRIX[7] * g +
          COOL_HUE_MATRIX[8] * b;
        [r, g, b] = applySaturatePixel(hr, hg, hb, 1.08);
        [r, g, b] = applyContrastPixel(r, g, b, 1.06);
        [r, g, b] = applyBrightnessPixel(r, g, b, 1.02);
        r -= 6;
        g += 2;
        b += 10;
        break;
      }
      case "vintage": {
        [r, g, b] = applySepiaPixel(r, g, b, 0.38);
        [r, g, b] = applySaturatePixel(r, g, b, 0.82);
        [r, g, b] = applyContrastPixel(r, g, b, 0.92);
        [r, g, b] = applyBrightnessPixel(r, g, b, 1.04);
        // Subtle faded matte shadow lift
        r = r * 0.94 + 11;
        g = g * 0.93 + 9;
        b = b * 0.9 + 7;
        break;
      }
    }

    data[i] = clampByte(r);
    data[i + 1] = clampByte(g);
    data[i + 2] = clampByte(b);
  }
}

/**
 * Draws filter-specific atmospheric overlays (warm/cool gradient or vintage vignette)
 * directly on 2D canvas without relying on `ctx.filter`.
 */
export function applyFilterCanvasOverlay(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  filterId: PhotoFilterId,
): void {
  if (filterId === "warm") {
    const grad = ctx.createLinearGradient(0, 0, 0, height);
    grad.addColorStop(0, "rgba(255, 196, 128, 0.12)");
    grad.addColorStop(1, "rgba(242, 140, 82, 0.06)");
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, width, height);
    return;
  }

  if (filterId === "cool") {
    const grad = ctx.createLinearGradient(0, 0, 0, height);
    grad.addColorStop(0, "rgba(120, 185, 255, 0.12)");
    grad.addColorStop(1, "rgba(88, 130, 220, 0.06)");
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, width, height);
    return;
  }

  if (filterId === "vintage") {
    const cx = width / 2;
    const cy = height / 2;
    const outerRadius = Math.hypot(cx, cy);
    const grad = ctx.createRadialGradient(
      cx,
      cy,
      outerRadius * 0.35,
      cx,
      cy,
      outerRadius,
    );
    grad.addColorStop(0, "rgba(255, 238, 210, 0.06)");
    grad.addColorStop(1, "rgba(42, 26, 18, 0.34)");
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, width, height);
  }
}
