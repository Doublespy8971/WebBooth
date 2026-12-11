import "server-only";

import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { validateServerSupabaseEnv } from "@/lib/supabase/diagnostics";

export class SupabaseConfigError extends Error {
  readonly missingVars: string[];
  readonly serverHint?: string;

  constructor(
    message: string,
    options?: { missingVars?: string[]; serverHint?: string },
  ) {
    super(message);
    this.name = "SupabaseConfigError";
    this.missingVars = options?.missingVars ?? [];
    this.serverHint = options?.serverHint;
  }
}

let serverClient: SupabaseClient | null = null;
let cachedSignature: string | null = null;

/**
 * Returns a server-only Supabase client authenticated with SUPABASE_SECRET_KEY.
 * Protected by `import "server-only"` so it can never be imported in client bundles.
 */
export function getSupabaseServerClient(): SupabaseClient {
  const check = validateServerSupabaseEnv(process.env);

  if (!check.ok || !check.url || !check.secretKey) {
    console.error("[WebBooth Supabase Config Error]", {
      missingVars: check.missingVars,
      message: check.userMessage,
      hint: check.serverHint ?? null,
    });
    throw new SupabaseConfigError(
      check.userMessage ??
        "Missing NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SECRET_KEY environment variables.",
      {
        missingVars: check.missingVars,
        serverHint: check.serverHint,
      },
    );
  }

  const signature = `${check.url}:${check.secretKey.length}`;
  if (serverClient && cachedSignature === signature) {
    return serverClient;
  }

  try {
    serverClient = createClient(check.url, check.secretKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      },
    });
    cachedSignature = signature;
    return serverClient;
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "Failed to initialize Supabase client.";
    console.error("[WebBooth Supabase Init Error]", { message });
    throw new SupabaseConfigError(
      `Invalid Supabase configuration: ${message}`,
    );
  }
}
