import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { handleRouteError } from "@/lib/supabase/api-helpers";
import { deleteExpiredRoomPhotosAndRows } from "@/lib/supabase/cleanup";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function isAuthorizedCronRequest(request: Request): boolean {
  const expected = process.env.CRON_SECRET?.trim();
  if (!expected) {
    return false;
  }

  const header = request.headers.get("authorization") ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!token) {
    return false;
  }

  const expectedBuf = Buffer.from(expected, "utf8");
  const tokenBuf = Buffer.from(token, "utf8");
  if (expectedBuf.length !== tokenBuf.length) {
    return false;
  }
  return timingSafeEqual(expectedBuf, tokenBuf);
}

/**
 * Vercel Cron endpoint that deletes all private Storage photos belonging to
 * expired rooms (>24h old) and removes the expired room records.
 */
export async function GET(request: Request) {
  if (!process.env.CRON_SECRET?.trim()) {
    return NextResponse.json(
      {
        error: "CONFIG_ERROR",
        message: "CRON_SECRET environment variable is not configured.",
      },
      { status: 500 },
    );
  }

  if (!isAuthorizedCronRequest(request)) {
    return NextResponse.json(
      { error: "UNAUTHORIZED", message: "Invalid or missing cron secret." },
      { status: 401 },
    );
  }

  try {
    const summary = await deleteExpiredRoomPhotosAndRows();
    return NextResponse.json(
      {
        ok: summary.errors.length === 0,
        ...summary,
      },
      { status: summary.errors.length === 0 ? 200 : 207 },
    );
  } catch (err) {
    return handleRouteError(err);
  }
}
