import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  classifySupabaseError,
  validateServerSupabaseEnv,
} from "../src/lib/supabase/diagnostics.ts";

describe("Server Supabase env validation", () => {
  it("names exact missing env variables without leaking secrets", () => {
    const res = validateServerSupabaseEnv({
      NEXT_PUBLIC_SUPABASE_URL: "https://abcd1234.supabase.co",
      SUPABASE_SERVICE_ROLE_KEY: "super_secret_should_never_appear",
    });

    assert.equal(res.ok, false);
    assert.deepEqual(res.missingVars, ["SUPABASE_SECRET_KEY"]);
    assert.match(res.userMessage ?? "", /SUPABASE_SECRET_KEY/);
    assert.match(res.serverHint ?? "", /SUPABASE_SERVICE_ROLE_KEY/);
    assert.equal(
      (res.userMessage ?? "").includes("super_secret_should_never_appear"),
      false,
    );
    assert.equal(
      (res.serverHint ?? "").includes("super_secret_should_never_appear"),
      false,
    );
  });

  it("flags publishable key mistakenly placed in SUPABASE_SECRET_KEY", () => {
    const res = validateServerSupabaseEnv({
      NEXT_PUBLIC_SUPABASE_URL: "https://abcd1234.supabase.co",
      SUPABASE_SECRET_KEY: "sb_publishable_wrong_key_here",
    });

    assert.equal(res.ok, false);
    assert.match(res.userMessage ?? "", /publishable key/i);
    assert.equal(
      (res.userMessage ?? "").includes("sb_publishable_wrong_key_here"),
      false,
    );
  });

  it("flags malformed or placeholder NEXT_PUBLIC_SUPABASE_URL", () => {
    const placeholder = validateServerSupabaseEnv({
      NEXT_PUBLIC_SUPABASE_URL: "https://your-project-ref.supabase.co",
      SUPABASE_SECRET_KEY: "sb_secret_real_key",
    });
    assert.equal(placeholder.ok, false);
    assert.match(placeholder.userMessage ?? "", /placeholder/i);

    const invalidUrl = validateServerSupabaseEnv({
      NEXT_PUBLIC_SUPABASE_URL: "abcd1234.supabase.co",
      SUPABASE_SECRET_KEY: "sb_secret_real_key",
    });
    assert.equal(invalidUrl.ok, false);
    assert.match(invalidUrl.userMessage ?? "", /not a valid URL/i);
  });

  it("accepts valid trimmed env values", () => {
    const res = validateServerSupabaseEnv({
      NEXT_PUBLIC_SUPABASE_URL: "  https://abcd1234.supabase.co  ",
      SUPABASE_SECRET_KEY: "  sb_secret_valid_key  ",
    });

    assert.equal(res.ok, true);
    assert.equal(res.url, "https://abcd1234.supabase.co");
    assert.equal(res.secretKey, "sb_secret_valid_key");
  });
});

describe("Supabase RPC error classification", () => {
  it("maps missing RPC function (PGRST202) to actionable schema.sql CONFIG_ERROR", () => {
    const out = classifySupabaseError({
      code: "PGRST202",
      message:
        "Could not find the function public.create_photobooth_room(p_code, p_participant_id) in the schema cache",
    });

    assert.equal(out.errorCode, "CONFIG_ERROR");
    assert.match(out.userMessage, /supabase\/schema\.sql/i);
    assert.equal(out.logPayload.code, "PGRST202");
  });

  it("maps permission denied (42501) to clear secret-key CONFIG_ERROR", () => {
    const out = classifySupabaseError({
      code: "42501",
      message: "permission denied for function create_photobooth_room",
    });

    assert.equal(out.errorCode, "CONFIG_ERROR");
    assert.match(out.userMessage, /SUPABASE_SECRET_KEY/);
  });

  it("maps invalid API key (401) to clear SUPABASE_SECRET_KEY CONFIG_ERROR", () => {
    const out = classifySupabaseError({
      status: 401,
      message: "Invalid API key",
    });

    assert.equal(out.errorCode, "CONFIG_ERROR");
    assert.match(out.userMessage, /SUPABASE_SECRET_KEY/);
  });
});
