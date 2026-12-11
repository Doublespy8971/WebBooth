import type { RoomErrorCode } from "../rooms.ts";

export interface SupabaseEnvValidationResult {
  ok: boolean;
  url?: string;
  secretKey?: string;
  missingVars: string[];
  /** Clear, secret-free message safe to show to the user / admin. */
  userMessage?: string;
  /** Extra secret-free diagnostic note for server logs (e.g. similarly named env vars found). */
  serverHint?: string;
}

/**
 * Validates server-side Supabase environment variables against `.env.example`:
 *   - NEXT_PUBLIC_SUPABASE_URL
 *   - SUPABASE_SECRET_KEY
 *
 * Never includes actual secret values in returned messages or hints.
 */
export function validateServerSupabaseEnv(
  env: Record<string, string | undefined>,
): SupabaseEnvValidationResult {
  const url = env.NEXT_PUBLIC_SUPABASE_URL?.trim() ?? "";
  const secretKey = env.SUPABASE_SECRET_KEY?.trim() ?? "";

  const missingVars: string[] = [];
  if (!url) missingVars.push("NEXT_PUBLIC_SUPABASE_URL");
  if (!secretKey) missingVars.push("SUPABASE_SECRET_KEY");

  if (missingVars.length > 0) {
    const hints: string[] = [];
    if (!url && env.SUPABASE_URL?.trim()) {
      hints.push(
        "SUPABASE_URL is set, but this app reads NEXT_PUBLIC_SUPABASE_URL (see .env.example).",
      );
    }
    if (!secretKey && env.SUPABASE_SERVICE_ROLE_KEY?.trim()) {
      hints.push(
        "SUPABASE_SERVICE_ROLE_KEY is set, but this app reads SUPABASE_SECRET_KEY (see .env.example).",
      );
    }

    const varList = missingVars.join(" and ");
    return {
      ok: false,
      missingVars,
      userMessage: `Missing required environment variable${missingVars.length > 1 ? "s" : ""}: ${varList}. Add ${missingVars.length > 1 ? "them" : "it"} in Vercel Project Settings → Environment Variables (matching .env.example) and redeploy.`,
      serverHint: hints.length > 0 ? hints.join(" ") : undefined,
    };
  }

  if (
    url.includes("your-project-ref") ||
    url === "https://example.supabase.co"
  ) {
    return {
      ok: false,
      missingVars: [],
      userMessage:
        "NEXT_PUBLIC_SUPABASE_URL is still set to a placeholder URL. Replace it with your real Supabase Project URL in Vercel Environment Variables and redeploy.",
    };
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch {
    return {
      ok: false,
      missingVars: [],
      userMessage:
        "NEXT_PUBLIC_SUPABASE_URL is not a valid URL. Use the full https://<project-ref>.supabase.co URL from Supabase Project Settings → Data API.",
    };
  }

  if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
    return {
      ok: false,
      missingVars: [],
      userMessage:
        "NEXT_PUBLIC_SUPABASE_URL must start with https:// (from Supabase Project Settings → Data API).",
    };
  }

  if (
    secretKey === "sb_secret_your_secret_key_here" ||
    secretKey === "sb_secret_ci_dummy_key"
  ) {
    return {
      ok: false,
      missingVars: [],
      userMessage:
        "SUPABASE_SECRET_KEY is still set to a placeholder value. Replace it with your real Supabase Secret key in Vercel Environment Variables and redeploy.",
    };
  }

  if (secretKey.startsWith("sb_publishable_")) {
    return {
      ok: false,
      missingVars: [],
      userMessage:
        "SUPABASE_SECRET_KEY is set to a publishable key (sb_publishable_...). Replace it with your Supabase Secret key (sb_secret_... or service_role) in Vercel Environment Variables and redeploy.",
    };
  }

  return {
    ok: true,
    url,
    secretKey,
    missingVars: [],
  };
}

export interface SupabaseLikeError {
  code?: string | null;
  message?: string | null;
  details?: string | null;
  hint?: string | null;
  status?: number | null;
}

export interface ClassifiedSupabaseError {
  errorCode: RoomErrorCode;
  httpStatus: number;
  userMessage: string;
  logPayload: {
    code: string | null;
    message: string;
    details: string | null;
    hint: string | null;
    status: number | null;
  };
}

/**
 * Classifies a PostgREST / Postgres / network error from Supabase into a safe
 * user-facing message (zero secrets) and a structured server log object.
 */
export function classifySupabaseError(
  error: SupabaseLikeError,
): ClassifiedSupabaseError {
  const code = error.code ?? null;
  const message = error.message ?? "Unknown Supabase error";
  const details = error.details ?? null;
  const hint = error.hint ?? null;
  const status = typeof error.status === "number" ? error.status : null;

  const logPayload = { code, message, details, hint, status };
  const lower = `${code ?? ""} ${message} ${details ?? ""}`.toLowerCase();

  // Missing SQL function, table, or column -> schema.sql not run or out of date
  if (
    code === "PGRST202" ||
    code === "42P01" ||
    code === "42703" ||
    code === "42883" ||
    lower.includes("could not find the function") ||
    lower.includes("schema cache") ||
    lower.includes("does not exist")
  ) {
    return {
      errorCode: "CONFIG_ERROR",
      httpStatus: 500,
      userMessage:
        "Supabase database setup is incomplete or out of date. Run the full supabase/schema.sql script in the Supabase SQL Editor.",
      logPayload,
    };
  }

  // Permission denied -> wrong key (e.g. publishable/anon instead of secret/service_role) or missing GRANT
  if (
    code === "42501" ||
    lower.includes("permission denied") ||
    lower.includes("not allowed")
  ) {
    return {
      errorCode: "CONFIG_ERROR",
      httpStatus: 500,
      userMessage:
        "Supabase denied access to the room function. Verify SUPABASE_SECRET_KEY is your project's Secret key (not the publishable key) and re-run supabase/schema.sql.",
      logPayload,
    };
  }

  // Invalid or revoked API key / unauthorized
  if (
    status === 401 ||
    code === "PGRST301" ||
    lower.includes("invalid api key") ||
    lower.includes("invalid jwt") ||
    lower.includes("no api key found") ||
    lower.includes("unauthorized")
  ) {
    return {
      errorCode: "CONFIG_ERROR",
      httpStatus: 500,
      userMessage:
        "Supabase rejected SUPABASE_SECRET_KEY (invalid API key). Check SUPABASE_SECRET_KEY in Vercel Environment Variables and redeploy.",
      logPayload,
    };
  }

  // Unreachable Supabase URL / DNS / TLS error
  if (
    lower.includes("fetch failed") ||
    lower.includes("enotfound") ||
    lower.includes("econnrefused") ||
    lower.includes("getaddrinfo") ||
    lower.includes("network")
  ) {
    return {
      errorCode: "CONFIG_ERROR",
      httpStatus: 500,
      userMessage:
        "Server could not reach Supabase. Check NEXT_PUBLIC_SUPABASE_URL in Vercel Environment Variables.",
      logPayload,
    };
  }

  return {
    errorCode: "SERVER_ERROR",
    httpStatus: 500,
    userMessage:
      "We couldn't reach the booth server right now. Check Vercel Runtime Logs for the Supabase error details.",
    logPayload,
  };
}
