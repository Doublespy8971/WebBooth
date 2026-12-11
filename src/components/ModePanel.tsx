"use client";

import { Camera, Check, Layers, Sparkles } from "lucide-react";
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
      className="rounded-3xl border border-[#eed2dc] bg-white p-5 shadow-[0_18px_48px_-22px_rgba(128,45,76,0.16)] sm:p-8"
    >
      <div className="flex flex-col items-start justify-between gap-3 sm:flex-row sm:items-end">
        <div>
          <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-50 px-3 py-1 text-xs font-semibold text-emerald-800">
            <Sparkles className="h-3.5 w-3.5" />
            Both connected · 2/2 in booth
          </span>
          <h2
            id="mode-panel-heading"
            className="font-display mt-3 text-3xl tracking-tight text-[#23191e] sm:text-4xl"
          >
            Choose your photobooth mode
          </h2>
          <p className="mt-1 text-base text-[#6e5a63]">
            Pick how you want to shoot. Your choice syncs live for both of you.
          </p>
        </div>
      </div>

      <div className="mt-6 grid grid-cols-1 gap-4 md:grid-cols-2">
        {/* Together Mode (internal key: "standard") */}
        <button
          type="button"
          onClick={() => onSelectMode("standard")}
          disabled={isSaving}
          aria-pressed={selectedMode === "standard"}
          className={`group relative flex touch-manipulation flex-col items-start rounded-2xl border-2 p-5 text-left transition-all duration-200 sm:p-6 ${
            selectedMode === "standard"
              ? "border-[#23191e] bg-[#fdf4f7] shadow-[0_10px_28px_-14px_rgba(35,25,30,0.28)]"
              : "border-[#eed2dc] bg-white hover:border-[#d9a6b9] hover:bg-[#fff9fb]"
          } disabled:cursor-wait`}
        >
          <div className="flex w-full items-start justify-between gap-4">
            <div className="flex h-11 w-11 items-center justify-center rounded-2xl bg-[#23191e] text-white shadow-xs">
              <Camera className="h-5 w-5" />
            </div>

            {selectedMode === "standard" ? (
              <span className="inline-flex items-center gap-1 rounded-full bg-[#23191e] px-3 py-1 text-xs font-semibold text-white">
                <Check className="h-3.5 w-3.5" />
                Selected
              </span>
            ) : (
              <span className="rounded-full border border-[#eed2dc] bg-[#fff7fa] px-3 py-1 text-xs font-medium text-[#6e5a63] transition group-hover:border-[#d9a6b9] group-hover:text-[#23191e]">
                Live split video
              </span>
            )}
          </div>

          {/* Mini 4-frame vertical strip preview */}
          <div
            aria-hidden="true"
            className="mt-5 flex w-full items-center justify-center rounded-xl border border-[#f2dce4] bg-[#fbeaf0]/60 py-4"
          >
            <div className="flex gap-2 rounded-lg border border-[#eed2dc] bg-white p-2 shadow-xs">
              {[0, 1, 2, 3].map((frame) => (
                <div
                  key={frame}
                  className="grid h-10 w-10 grid-cols-2 gap-[2px] overflow-hidden rounded bg-white"
                >
                  <div className="bg-gradient-to-br from-[#f4bfd0] to-[#e48da8]" />
                  <div className="bg-gradient-to-br from-[#f5d5c6] to-[#e2ab93]" />
                </div>
              ))}
            </div>
          </div>

          <h3 className="font-display mt-5 text-2xl text-[#23191e]">
            Together
          </h3>
          <p className="mt-1 text-base leading-snug text-[#6e5a63]">
            See each other live inside a 4-frame split strip with a synced
            countdown and shared filters.
          </p>
        </button>

        {/* Take Turns Mode (internal key: "couple") */}
        <button
          type="button"
          onClick={() => onSelectMode("couple")}
          disabled={isSaving}
          aria-pressed={selectedMode === "couple"}
          className={`group relative flex touch-manipulation flex-col items-start rounded-2xl border-2 p-5 text-left transition-all duration-200 sm:p-6 ${
            selectedMode === "couple"
              ? "border-[#d94c70] bg-[#fdf1f5] shadow-[0_10px_28px_-14px_rgba(217,76,112,0.3)]"
              : "border-[#eed2dc] bg-white hover:border-[#d94c70]/50 hover:bg-[#fff9fb]"
          } disabled:cursor-wait`}
        >
          <div className="flex w-full items-start justify-between gap-4">
            <div className="flex h-11 w-11 items-center justify-center rounded-2xl bg-[#d94c70] text-white shadow-xs">
              <Layers className="h-5 w-5" />
            </div>

            {selectedMode === "couple" ? (
              <span className="inline-flex items-center gap-1 rounded-full bg-[#d94c70] px-3 py-1 text-xs font-semibold text-white">
                <Check className="h-3.5 w-3.5" />
                Selected
              </span>
            ) : (
              <span className="rounded-full border border-[#f2cad7] bg-[#fdf1f5] px-3 py-1 text-xs font-medium text-[#d94c70]">
                Surprise reveal
              </span>
            )}
          </div>

          {/* Mini turn-by-turn mystery strip preview */}
          <div
            aria-hidden="true"
            className="mt-5 flex w-full items-center justify-center rounded-xl border border-[#f2dce4] bg-[#fbeaf0]/60 py-4"
          >
            <div className="flex items-center gap-2.5 rounded-lg border border-[#eed2dc] bg-white p-2 shadow-xs">
              <div className="grid grid-cols-2 gap-1.5">
                <div className="h-10 w-8 rounded bg-gradient-to-br from-[#f2c6d4] to-[#e49cb2]" />
                <div className="flex h-10 w-8 items-center justify-center rounded bg-[#23191e] text-xs text-pink-200">
                  ?
                </div>
              </div>
              <Sparkles className="h-4 w-4 text-[#d94c70]" />
              <div className="grid grid-cols-2 gap-1.5">
                <div className="flex h-10 w-8 items-center justify-center rounded bg-[#23191e] text-xs text-pink-200">
                  ?
                </div>
                <div className="h-10 w-8 rounded bg-gradient-to-br from-[#f5d5c6] to-[#e2ab93]" />
              </div>
            </div>
          </div>

          <h3 className="font-display mt-5 text-2xl text-[#23191e]">
            Take Turns
          </h3>
          <p className="mt-1 text-base leading-snug text-[#6e5a63]">
            Take turns across 4 poses (User A, then User B). Your friend&apos;s
            photos stay hidden until all 8 are done, then reveal side by side!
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
    </section>
  );
}
