const PARTICIPANT_STORAGE_KEY = "webbooth.participant_id";
const ACTIVE_ROOM_STORAGE_KEY = "webbooth.active_room_code";

function generateFallbackUuid(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  // RFC 4122 v4 variant bits
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join(
    "",
  );
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * Returns a stable per-tab UUID stored in sessionStorage.
 * Using sessionStorage ensures page refreshes rejoin the same room slot,
 * while two tabs on the same device act as two distinct booth users.
 */
export function getOrCreateParticipantId(): string {
  if (typeof window === "undefined") {
    return "";
  }

  try {
    const existing = window.sessionStorage.getItem(PARTICIPANT_STORAGE_KEY);
    if (existing) {
      return existing;
    }

    const created =
      typeof window.crypto?.randomUUID === "function"
        ? window.crypto.randomUUID()
        : generateFallbackUuid();

    window.sessionStorage.setItem(PARTICIPANT_STORAGE_KEY, created);
    return created;
  } catch {
    return typeof window.crypto?.randomUUID === "function"
      ? window.crypto.randomUUID()
      : generateFallbackUuid();
  }
}

export function getSavedActiveRoomCode(): string | null {
  if (typeof window === "undefined") {
    return null;
  }
  try {
    return window.sessionStorage.getItem(ACTIVE_ROOM_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function saveActiveRoomCode(code: string | null): void {
  if (typeof window === "undefined") {
    return;
  }
  try {
    if (code) {
      window.sessionStorage.setItem(ACTIVE_ROOM_STORAGE_KEY, code);
    } else {
      window.sessionStorage.removeItem(ACTIVE_ROOM_STORAGE_KEY);
    }
  } catch {
    // Ignore storage errors in restricted browsing contexts
  }
}
