# Duo Booth — Two-Person Web Photobooth

A private 2-person web photobooth built with **Next.js (App Router)**, **TypeScript**, **Tailwind CSS**, and **Supabase**, deployable directly on **Vercel**.

## Features
- **Home screen with two panels**:
  - **Share your code** — generates a cryptographically random 6-character code, displays copyable code & invite link, and connects to Supabase Realtime Presence.
  - **Enter your friend's code** — validates and joins an existing room with clear handling for **invalid**, **full (2/2)**, and **expired (24h)** codes.
- **Server-side 2-user room limit & 24h expiration**: Enforced atomically in Postgres using row-level locking (`FOR UPDATE`) and a `UNIQUE (room_id, slot)` constraint (`slot IN (1, 2)`), accessed exclusively through server-only Next.js Route Handlers.
- **Supabase Realtime Presence**: Real-time connection, disconnection, and camera readiness indicators for both users.
- **Together Mode**:
  - Live peer-to-peer WebRTC video (video only, STUN by default + optional TURN via env vars) using Supabase Realtime for signaling so both users see each other in real time inside a centered vertical 4-frame rough-paper strip.
  - 6 synced filters (`None`, `B&W`, `Sepia`, `Warm`, `Cool`, `Vintage`) applied to both live video halves and baked into the saved PNG via an iPhone-Safari-safe pixel pipeline.
  - Synced 3-2-1 countdown taking 4 poses at the exact same moment; captured frames freeze in place while full-quality local captures combine into a downloadable PNG strip (using Gochi Hand & Patrick Hand fonts).
- **Take Turns Mode**:
  - Turn-based 4-pose shoot: for each pose, User A shoots first, then User B (8 turns total), enforced server-side.
  - Your friend's photos remain strictly hidden and unfetchable until all 8 shots are recorded in Postgres, then reveal side by side in a vertical strip PNG with download.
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
| `NEXT_PUBLIC_TURN_URL` *(optional)* | Client | TURN server URL (or comma-separated `turn:...,turns:...`) for WebRTC live video behind strict NATs |
| `NEXT_PUBLIC_TURN_USERNAME` *(optional)* | Client | Username for the optional TURN server |
| `NEXT_PUBLIC_TURN_CREDENTIAL` *(optional)* | Client | Credential/password for the optional TURN server |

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
