"use client";

import { Camera, Check, Heart, Sparkles } from "lucide-react";
import type { RoomMode } from "@/lib/rooms";

interface ModePanelProps {
  selectedMode: RoomMode | null;
  isSaving: boolean;
  errorMessage: string | null;
  onSelectMode: (mode: RoomMode) => void;
}

export function ModePanel({
  selectedMode,
  isSaving,
  errorMessage,
  onSelectMode,
}: ModePanelProps) {
  return (
    <section
      aria-labelledby="mode-panel-heading"
      className="rounded-3xl border border-[#e8dfd5] bg-white p-5 shadow-[0_18px_48px_-22px_rgba(28,25,23,0.18)] sm:p-8"
    >
      <div className="flex flex-col items-start justify-between gap-3 sm:flex-row sm:items-end">
        <div>
          <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-50 px-3 py-1 text-xs font-semibold text-emerald-800">
            <Sparkles className="h-3.5 w-3.5" />
            Both connected · 2/2 in booth
          </span>
          <h2
            id="mode-panel-heading"
            className="font-display mt-3 text-3xl tracking-tight text-[#1c1917] sm:text-4xl"
          >
            Choose your photobooth mode
          </h2>
          <p className="mt-1.5 text-sm text-[#6b625b]">
            Pick how you want to shoot together. Your selection syncs live for
            both of you.
          </p>
        </div>
      </div>

      <div className="mt-6 grid grid-cols-1 gap-4 md:grid-cols-2">
        {/* Standard Mode */}
        <button
          type="button"
          onClick={() => onSelectMode("standard")}
          disabled={isSaving}
          aria-pressed={selectedMode === "standard"}
          className={`group relative flex touch-manipulation flex-col items-start rounded-2xl border-2 p-5 text-left transition-all duration-200 sm:p-6 ${
            selectedMode === "standard"
              ? "border-[#1c1917] bg-[#faf6f0] shadow-[0_10px_28px_-14px_rgba(28,25,23,0.28)]"
              : "border-[#e8dfd5] bg-white hover:border-[#cbbdb0] hover:bg-[#fcfaf7]"
          } disabled:cursor-wait`}
        >
          <div className="flex w-full items-start justify-between gap-4">
            <div className="flex h-11 w-11 items-center justify-center rounded-2xl bg-[#1c1917] text-white shadow-xs">
              <Camera className="h-5 w-5" />
            </div>

            {selectedMode === "standard" ? (
              <span className="inline-flex items-center gap-1 rounded-full bg-[#1c1917] px-3 py-1 text-xs font-semibold text-white">
                <Check className="h-3.5 w-3.5" />
                Selected
              </span>
            ) : (
              <span className="rounded-full border border-[#e8dfd5] px-3 py-1 text-xs font-medium text-[#6b625b] transition group-hover:border-[#cbbdb0] group-hover:text-[#1c1917]">
                Classic strip
              </span>
            )}
          </div>

          {/* Mini film strip preview */}
          <div
            aria-hidden="true"
            className="mt-5 flex w-full items-center justify-center rounded-xl border border-[#ece3d9] bg-white py-4"
          >
            <div className="flex gap-2 rounded-lg border border-[#e5dbd0] bg-[#faf6f0] p-2 shadow-xs">
              {[0, 1, 2, 3].map((frame) => (
                <div
                  key={frame}
                  className="h-10 w-10 rounded bg-gradient-to-br from-[#e7ded4] to-[#d6c9bc]"
                />
              ))}
            </div>
          </div>

          <h3 className="mt-5 text-xl font-bold text-[#1c1917]">Standard</h3>
          <p className="mt-1.5 text-sm leading-relaxed text-[#6b625b]">
            Synced 4-pose shoot with 6 live filters — each frame combines both
            halves into a vertical strip.
          </p>
        </button>

        {/* Couple Mode */}
        <button
          type="button"
          onClick={() => onSelectMode("couple")}
          disabled={isSaving}
          aria-pressed={selectedMode === "couple"}
          className={`group relative flex touch-manipulation flex-col items-start rounded-2xl border-2 p-5 text-left transition-all duration-200 sm:p-6 ${
            selectedMode === "couple"
              ? "border-[#c94a57] bg-[#fdf1f2] shadow-[0_10px_28px_-14px_rgba(201,74,87,0.3)]"
              : "border-[#e8dfd5] bg-white hover:border-[#c94a57]/50 hover:bg-[#fff9f9]"
          } disabled:cursor-wait`}
        >
          <div className="flex w-full items-start justify-between gap-4">
            <div className="flex h-11 w-11 items-center justify-center rounded-2xl bg-[#c94a57] text-white shadow-xs">
              <Heart className="h-5 w-5" />
            </div>

            {selectedMode === "couple" ? (
              <span className="inline-flex items-center gap-1 rounded-full bg-[#c94a57] px-3 py-1 text-xs font-semibold text-white">
                <Check className="h-3.5 w-3.5" />
                Selected
              </span>
            ) : (
              <span className="rounded-full border border-[#f2d2d6] bg-[#fdf1f2] px-3 py-1 text-xs font-medium text-[#c94a57]">
                Synced duo
              </span>
            )}
          </div>

          {/* Mini dual-frame couple strip preview */}
          <div
            aria-hidden="true"
            className="mt-5 flex w-full items-center justify-center rounded-xl border border-[#f2dfe2] bg-white py-4"
          >
            <div className="flex items-center gap-2.5 rounded-lg border border-[#f0d5d9] bg-[#fdf4f5] p-2 shadow-xs">
              <div className="grid grid-cols-2 gap-1.5">
                <div className="h-10 w-10 rounded bg-gradient-to-br from-[#f2c6cc] to-[#e49ca5]" />
                <div className="h-10 w-10 rounded bg-gradient-to-br from-[#e7d4c0] to-[#d4b698]" />
              </div>
              <Heart className="h-4 w-4 fill-[#c94a57] text-[#c94a57]" />
              <div className="grid grid-cols-2 gap-1.5">
                <div className="h-10 w-10 rounded bg-gradient-to-br from-[#e7d4c0] to-[#d4b698]" />
                <div className="h-10 w-10 rounded bg-gradient-to-br from-[#f2c6cc] to-[#e49ca5]" />
              </div>
            </div>
          </div>

          <h3 className="mt-5 text-xl font-bold text-[#1c1917]">Couple</h3>
          <p className="mt-1.5 text-sm leading-relaxed text-[#6b625b]">
            Interactive couples&apos; poses and themed layouts built for two.
          </p>
        </button>
      </div>

      {errorMessage && (
        <div
          role="alert"
          className="mt-4 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800"
        >
          {errorMessage}
        </div>
      )}

      {selectedMode === "couple" && (
        <div className="mt-5 flex flex-col items-start justify-between gap-2 rounded-2xl border border-[#e8dfd5] bg-[#faf6f0] px-4 py-3.5 sm:flex-row sm:items-center">
          <p className="text-sm text-[#1c1917]">
            <span className="font-semibold">Couple</span> mode selected and
            synced with your partner.
          </p>
          <span className="text-xs font-medium text-[#6b625b]">
            Couple mode unlocks next — choose Standard to shoot now
          </span>
        </div>
      )}
    </section>
  );
}
