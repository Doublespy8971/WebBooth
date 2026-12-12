export const DEFAULT_STUN_URLS: readonly string[] = [
  "stun:stun.l.google.com:19302",
  "stun:stun1.l.google.com:19302",
  "stun:stun.cloudflare.com:3478",
];

export interface TurnEnvSource {
  NEXT_PUBLIC_TURN_URL?: string;
  NEXT_PUBLIC_TURN_USERNAME?: string;
  NEXT_PUBLIC_TURN_CREDENTIAL?: string;
}

/**
 * Builds the WebRTC RTCIceServer list:
 * - Always includes public STUN servers by default.
 * - Appends an optional TURN server when NEXT_PUBLIC_TURN_URL is configured
 *   (supports a single URL or comma-separated list such as `turn:...,turns:...`).
 */
export function buildIceServers(env: TurnEnvSource): RTCIceServer[] {
  const servers: RTCIceServer[] = [
    { urls: [...DEFAULT_STUN_URLS] },
  ];

  const rawTurnUrls = env.NEXT_PUBLIC_TURN_URL?.trim() ?? "";
  if (!rawTurnUrls) {
    return servers;
  }

  const urls = rawTurnUrls
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

  if (urls.length === 0) {
    return servers;
  }

  const turnConfig: RTCIceServer = {
    urls: urls.length === 1 ? urls[0] : urls,
  };

  const username = env.NEXT_PUBLIC_TURN_USERNAME?.trim();
  const credential = env.NEXT_PUBLIC_TURN_CREDENTIAL?.trim();

  if (username) {
    turnConfig.username = username;
  }
  if (credential) {
    turnConfig.credential = credential;
  }

  servers.push(turnConfig);
  return servers;
}

export function hasTurnConfigured(env: TurnEnvSource): boolean {
  return Boolean(env.NEXT_PUBLIC_TURN_URL?.trim());
}
