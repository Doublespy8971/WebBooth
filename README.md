# WebBooth — Couples' Photobooth

A private 2-person couples' web photobooth built with **Next.js (App Router)**, **TypeScript**, **Tailwind CSS**, and **Supabase**, deployable directly on **Vercel**.

## Features
- **Home screen with two panels**:
  - **Share your code** — generates a cryptographically random 6-character code, displays copyable code & invite link, and connects to Supabase Realtime Presence.
  - **Enter your friend's code** — validates and joins an existing room with clear handling for **invalid**, **full (2/2)**, and **expired (24h)** codes.
- **Server-side 2-user room limit & 24h expiration**: Enforced atomically in Postgres using row-level locking (`FOR UPDATE`) and a `UNIQUE (room_id, slot)` constraint (`slot IN (1, 2)`), accessed exclusively through server-only Next.js Route Handlers.
- **Supabase Realtime Presence**: Real-time connection, disconnection, and camera readiness indicators for both users.
- **Standard Mode**:
  - Live mirrored camera preview (`playsInline` + `muted` for iPhone Safari) with explicit camera permission denial recovery.
  - 6 filters (`None`, `B&W`, `Sepia`, `Warm`, `Cool`, `Vintage`) applied to both preview and saved PNG using a pixel-level canvas pipeline (avoids `ctx.filter`, so it works reliably on iPhone Safari).
  - Synced 3-2-1 countdown taking 4 poses at the exact same moment for both users.
  - Combines both users into a vertical 4-frame strip where each frame is split into two halves (Left: Guest 1, Right: Guest 2).
  - Uploads frames and the final strip to a private Supabase Storage bucket (`photobooth-private`) exclusively via server-issued Signed URLs.
  - Supports PNG download, mobile Web Share ("Save Image" on iPhone), and synced Retake.
- **Couple Mode**:
  - Turn-based 4-pose shoot: for each pose, User A shoots first, then User B (8 turns total), enforced server-side.
  - Partner's photos remain strictly hidden and unfetchable (never signed or returned by any API) until all 8 shots are recorded in Postgres.
  - Automatically reveals both halves side by side in a vertical strip PNG with download once all 8 shots are complete.
  - Persists session progress, filter, and turns in Postgres so state restores seamlessly after a page refresh.

- **Booth Soundtrack (Pre-Session Music Sync)**:
  - Paste any YouTube link (rendered visibly via the official YouTube IFrame Player API with `playsinline: 1` and unembeddable video error handling) or pick a preloaded track from `/public/audio`.
  - Syncs the selected song and start timestamp across both users, requiring a **"Ready"** tap on each device so mobile Safari/Chrome autoplay is never blocked.
- **Expired-Room Photo Cleanup**:
  - Scheduled via Vercel Cron (`vercel.json` → `GET /api/cron/cleanup-expired` authenticated with `CRON_SECRET`) to delete all stored photos in `photobooth-private` for expired rooms (>24h) before removing their database rows.

## Environment Variables

Copy `.env.example` to `.env.local` and fill in your values:

```bash
cp .env.example .env.local
```

| Variable | Visibility | Purpose |
| --- | --- | --- |
| `NEXT_PUBLIC_SUPABASE_URL` | Client & Server | Your Supabase project URL |
| `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` | Client only | Browser Supabase client for Realtime Presence & Broadcast |
| `SUPABASE_SECRET_KEY` | Server only (`import "server-only"`) | Next.js Route Handlers for room CRUD, signed URLs, and cleanup |
| `CRON_SECRET` | Server only | Bearer secret authenticating Vercel Cron requests to `/api/cron/cleanup-expired` |

## Supabase SQL Setup

1. Open your Supabase project dashboard and navigate to **SQL Editor**.
2. Paste and run the contents of [`supabase/schema.sql`](./supabase/schema.sql).
3. Ensure **Realtime** is enabled on your Supabase project (enabled by default on new projects).

## Local Development

```bash
npm install
npm run dev
```

Open `http://localhost:3000` in **two separate browser tabs** to test both users joining a room, seeing real-time connection/disconnection states, selecting **Standard** or **Couple** mode, and opening a **third tab** to verify the server-side 2-user limit (`Room is full`).

## Deploying to Vercel

1. Push this repository to GitHub/GitLab/Bitbucket and import it into Vercel.
2. Add the three environment variables from `.env.example` in **Project Settings -> Environment Variables**:
   - `NEXT_PUBLIC_SUPABASE_URL`
   - `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`
   - `SUPABASE_SECRET_KEY`
3. Deploy — Next.js App Router and the Node.js Route Handlers work out of the box with zero extra configuration.
