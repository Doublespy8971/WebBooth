"use client";

import { useState } from "react";
import {
  Check,
  Clock,
  Copy,
  Link2,
  LogOut,
  Wifi,
  WifiOff,
} from "lucide-react";
import type {
  ChannelStatus,
  PartnerStatus,
  PresenceEventNotice,
} from "@/hooks/useRoomPresence";
import type { RoomSlot } from "@/lib/rooms";

interface PresenceBarProps {
  code: string;
  slot: RoomSlot;
  expiresLabel: string;
  channelStatus: ChannelStatus;
  partnerStatus: PartnerStatus;
  presentCount: number;
  lastNotice: PresenceEventNotice | null;
  isLeaving: boolean;
  onLeave: () => void;
}

export function PresenceBar({
  code,
  slot,
  expiresLabel,
  channelStatus,
  partnerStatus,
  presentCount,
  lastNotice,
  isLeaving,
  onLeave,
}: PresenceBarProps) {
  const [copiedType, setCopiedType] = useState<"code" | "link" | null>(null);

  const copyCode = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopiedType("code");
      setTimeout(() => setCopiedType(null), 2000);
    } catch {
      // Clipboard API unavailable
    }
  };

  const copyLink = async () => {
    try {
      const url = new URL(window.location.href);
      url.search = `?code=${code}`;
      await navigator.clipboard.writeText(url.toString());
      setCopiedType("link");
      setTimeout(() => setCopiedType(null), 2000);
    } catch {
      // Clipboard API unavailable
    }
  };

  return (
    <section
      aria-label="Room connection status"
      className="rounded-3xl border border-[#e8dfd5] bg-white/95 p-4 shadow-[0_12px_36px_-18px_rgba(28,25,23,0.16)] backdrop-blur-sm sm:p-6"
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex flex-col gap-2.5 sm:flex-row sm:flex-wrap sm:items-center">
          <div className="flex items-center justify-between gap-2 rounded-2xl border border-[#e8dfd5] bg-[#faf6f0] px-3.5 py-2.5 sm:justify-start">
            <span className="text-[11px] font-semibold uppercase tracking-[0.14em] text-[#6b625b]">
              Room
            </span>
            <span className="font-mono text-lg font-bold tracking-[0.2em] text-[#1c1917]">
              {code}
            </span>
          </div>

          <div className="grid grid-cols-2 gap-2 sm:flex sm:items-center">
            <button
              type="button"
              onClick={copyCode}
              className="inline-flex min-h-[44px] touch-manipulation items-center justify-center gap-1.5 rounded-xl border border-[#e8dfd5] bg-white px-3.5 py-2 text-xs font-semibold text-[#1c1917] transition hover:border-[#d4c7b9] hover:bg-[#faf6f0] sm:min-h-[38px]"
            >
              {copiedType === "code" ? (
                <>
                  <Check className="h-3.5 w-3.5 text-emerald-600" />
                  Copied
                </>
              ) : (
                <>
                  <Copy className="h-3.5 w-3.5 text-[#6b625b]" />
                  Copy code
                </>
              )}
            </button>

            <button
              type="button"
              onClick={copyLink}
              className="inline-flex min-h-[44px] touch-manipulation items-center justify-center gap-1.5 rounded-xl border border-[#e8dfd5] bg-white px-3.5 py-2 text-xs font-semibold text-[#1c1917] transition hover:border-[#d4c7b9] hover:bg-[#faf6f0] sm:min-h-[38px]"
            >
              {copiedType === "link" ? (
                <>
                  <Check className="h-3.5 w-3.5 text-emerald-600" />
                  Link copied
                </>
              ) : (
                <>
                  <Link2 className="h-3.5 w-3.5 text-[#6b625b]" />
                  Copy link
                </>
              )}
            </button>
          </div>
        </div>

        <div className="flex items-center justify-between gap-2.5 sm:justify-end">
          <span className="inline-flex items-center gap-1.5 rounded-full bg-[#faf6f0] px-3 py-1.5 text-xs font-medium text-[#6b625b]">
            <Clock className="h-3.5 w-3.5" />
            {expiresLabel}
          </span>

          <button
            type="button"
            onClick={onLeave}
            disabled={isLeaving}
            className="inline-flex min-h-[44px] touch-manipulation items-center justify-center gap-1.5 rounded-xl border border-[#e8dfd5] px-3.5 py-2 text-xs font-semibold text-[#6b625b] transition hover:border-[#c94a57]/40 hover:bg-[#fdf1f2] hover:text-[#c94a57] disabled:opacity-50 sm:min-h-[38px]"
          >
            <LogOut className="h-3.5 w-3.5" />
            {isLeaving ? "Leaving…" : "Leave room"}
          </button>
        </div>
      </div>

      {/* Live Realtime Presence Slots */}
      <div className="mt-5 grid grid-cols-1 gap-3 border-t border-[#f0e9e0] pt-5 sm:grid-cols-2">
        {/* Self status */}
        <div className="flex items-center justify-between rounded-2xl border border-[#efe7dd] bg-[#fcfaf7] px-4 py-3">
          <div className="flex items-center gap-3">
            <span className="relative flex h-3 w-3">
              {channelStatus === "connected" ? (
                <>
                  <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-60" />
                  <span className="relative inline-flex h-3 w-3 rounded-full bg-emerald-500" />
                </>
              ) : channelStatus === "connecting" ? (
                <span className="relative inline-flex h-3 w-3 animate-pulse rounded-full bg-amber-400" />
              ) : (
                <span className="relative inline-flex h-3 w-3 rounded-full bg-rose-500" />
              )}
            </span>
            <div>
              <p className="text-sm font-semibold text-[#1c1917]">
                You{" "}
                <span className="font-normal text-[#6b625b]">
                  (Guest {slot})
                </span>
              </p>
              <p className="text-xs text-[#6b625b]">
                {channelStatus === "connected"
                  ? "Connected via Realtime"
                  : channelStatus === "connecting"
                    ? "Connecting to booth…"
                    : channelStatus === "disconnected"
                      ? "Reconnecting…"
                      : "Realtime connection error"}
              </p>
            </div>
          </div>

          {channelStatus === "connected" ? (
            <Wifi className="h-4 w-4 text-emerald-600" />
          ) : (
            <WifiOff className="h-4 w-4 text-amber-600" />
          )}
        </div>

        {/* Partner status */}
        <div
          className={`flex items-center justify-between rounded-2xl border px-4 py-3 transition-colors ${
            partnerStatus === "connected"
              ? "border-emerald-200 bg-emerald-50/60"
              : partnerStatus === "disconnected"
                ? "border-amber-200 bg-amber-50/70"
                : "border-dashed border-[#dfd5c9] bg-[#fcfaf7]"
          }`}
        >
          <div className="flex items-center gap-3">
            <span className="relative flex h-3 w-3">
              {partnerStatus === "connected" ? (
                <>
                  <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-60" />
                  <span className="relative inline-flex h-3 w-3 rounded-full bg-emerald-500" />
                </>
              ) : partnerStatus === "disconnected" ? (
                <span className="relative inline-flex h-3 w-3 rounded-full bg-amber-500" />
              ) : (
                <span className="relative inline-flex h-3 w-3 animate-pulse rounded-full bg-[#c9bdb1]" />
              )}
            </span>
            <div>
              <p className="text-sm font-semibold text-[#1c1917]">
                Your partner
              </p>
              <p
                className={`text-xs ${
                  partnerStatus === "connected"
                    ? "text-emerald-800"
                    : partnerStatus === "disconnected"
                      ? "text-amber-800"
                      : "text-[#6b625b]"
                }`}
              >
                {partnerStatus === "connected"
                  ? "Connected & ready"
                  : partnerStatus === "disconnected"
                    ? "Disconnected — waiting to rejoin"
                    : "Waiting to join with your code…"}
              </p>
            </div>
          </div>

          <span className="rounded-full bg-white/80 px-2.5 py-1 font-mono text-xs font-semibold text-[#1c1917] shadow-xs">
            {presentCount}/2
          </span>
        </div>
      </div>

      {/* Live Presence event banner */}
      {lastNotice && (
        <div
          role="status"
          aria-live="polite"
          className={`mt-3.5 flex items-center gap-2 rounded-xl px-3.5 py-2 text-xs font-medium ${
            lastNotice.type === "partner_joined"
              ? "bg-emerald-50 text-emerald-800"
              : "bg-amber-50 text-amber-900"
          }`}
        >
          <span
            className={`h-2 w-2 rounded-full ${
              lastNotice.type === "partner_joined"
                ? "bg-emerald-500"
                : "bg-amber-500"
            }`}
          />
          {lastNotice.message}
        </div>
      )}
    </section>
  );
}
