-- ============================================================================
-- WebBooth — Supabase SQL Setup (Step 1: Rooms, 2-User Limit, 24h Expiration)
-- ============================================================================
-- Run this entire script in the Supabase SQL Editor (Dashboard -> SQL Editor).
--
-- Security model:
--   - RLS is enabled on all tables with NO public/anon policies.
--   - Direct browser queries to these tables are blocked by default.
--   - All room creation, joining, leaving, and mode updates go through
--     Next.js server-only Route Handlers using SUPABASE_SECRET_KEY.
--   - The browser uses NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY solely for
--     Supabase Realtime Presence & Broadcast on the room channel.
-- ============================================================================

create extension if not exists pgcrypto;

-- 1. Rooms table
create table if not exists public.rooms (
  id uuid primary key default gen_random_uuid(),
  code text not null unique,
  selected_mode text null,
  music_source text null,
  music_track_id text null,
  music_title text null,
  music_start_seconds integer not null default 0,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default (now() + interval '24 hours'),
  constraint rooms_code_format check (code ~ '^[A-Z0-9]{6}$'),
  constraint rooms_selected_mode_valid check (
    selected_mode is null or selected_mode in ('standard', 'couple')
  ),
  constraint rooms_music_source_valid check (
    music_source is null or music_source in ('youtube', 'preloaded')
  ),
  constraint rooms_music_start_seconds_valid check (
    music_start_seconds >= 0 and music_start_seconds <= 36000
  )
);

-- Ensure music columns exist when re-running this script on an existing database
alter table public.rooms add column if not exists music_source text null;
alter table public.rooms add column if not exists music_track_id text null;
alter table public.rooms add column if not exists music_title text null;
alter table public.rooms add column if not exists music_start_seconds integer not null default 0;

create index if not exists idx_rooms_expires_at
  on public.rooms (expires_at);

-- 2. Room participants table (hard-capped at 2 slots per room)
create table if not exists public.room_participants (
  id uuid primary key default gen_random_uuid(),
  room_id uuid not null references public.rooms(id) on delete cascade,
  participant_id uuid not null,
  slot smallint not null,
  joined_at timestamptz not null default now(),
  constraint room_participants_slot_range check (slot in (1, 2)),
  constraint room_participants_unique_slot unique (room_id, slot),
  constraint room_participants_unique_member unique (room_id, participant_id)
);

create index if not exists idx_room_participants_room_id
  on public.room_participants (room_id);

-- 3. Enable Row Level Security (no permissive anon/authenticated policies)
alter table public.rooms enable row level security;
alter table public.room_participants enable row level security;

-- 4. Atomic RPC: Create room & assign creator to slot 1
create or replace function public.create_photobooth_room(
  p_code text,
  p_participant_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_code text := upper(trim(p_code));
  v_room public.rooms%rowtype;
begin
  if v_code !~ '^[A-Z0-9]{6}$' then
    return jsonb_build_object('status', 'invalid_format');
  end if;

  insert into public.rooms (code, expires_at)
  values (v_code, now() + interval '24 hours')
  returning * into v_room;

  insert into public.room_participants (room_id, participant_id, slot)
  values (v_room.id, p_participant_id, 1);

  return jsonb_build_object(
    'status', 'created',
    'slot', 1,
    'participant_count', 1,
    'room', jsonb_build_object(
      'id', v_room.id,
      'code', v_room.code,
      'selected_mode', v_room.selected_mode,
      'music_source', v_room.music_source,
      'music_track_id', v_room.music_track_id,
      'music_title', v_room.music_title,
      'music_start_seconds', v_room.music_start_seconds,
      'created_at', v_room.created_at,
      'expires_at', v_room.expires_at
    )
  );
exception
  when unique_violation then
    return jsonb_build_object('status', 'code_collision');
end;
$$;

-- 5. Atomic RPC: Join room (enforces validity, 24h expiry, and max 2 users)
create or replace function public.join_photobooth_room(
  p_code text,
  p_participant_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_code text := upper(trim(p_code));
  v_room public.rooms%rowtype;
  v_existing_slot smallint;
  v_count integer;
  v_open_slot smallint;
begin
  if v_code !~ '^[A-Z0-9]{6}$' then
    return jsonb_build_object('status', 'invalid_format');
  end if;

  -- Lock the room row to prevent concurrent race conditions on the 2-user limit
  select *
    into v_room
    from public.rooms
   where code = v_code
   for update;

  if not found then
    return jsonb_build_object('status', 'invalid');
  end if;

  if v_room.expires_at <= now() then
    return jsonb_build_object(
      'status', 'expired',
      'expires_at', v_room.expires_at
    );
  end if;

  -- Idempotent rejoin if this participant already holds a slot in the room
  select slot
    into v_existing_slot
    from public.room_participants
   where room_id = v_room.id
     and participant_id = p_participant_id;

  if found then
    select count(*)
      into v_count
      from public.room_participants
     where room_id = v_room.id;

    return jsonb_build_object(
      'status', 'joined',
      'rejoined', true,
      'slot', v_existing_slot,
      'participant_count', v_count,
      'room', jsonb_build_object(
        'id', v_room.id,
        'code', v_room.code,
        'selected_mode', v_room.selected_mode,
        'created_at', v_room.created_at,
        'expires_at', v_room.expires_at
      )
    );
  end if;

  -- Enforce max 2 users per room
  select count(*)
    into v_count
    from public.room_participants
   where room_id = v_room.id;

  if v_count >= 2 then
    return jsonb_build_object('status', 'full');
  end if;

  -- Assign the first open slot (1 or 2)
  if exists (
    select 1
      from public.room_participants
     where room_id = v_room.id
       and slot = 1
  ) then
    v_open_slot := 2;
  else
    v_open_slot := 1;
  end if;

  insert into public.room_participants (room_id, participant_id, slot)
  values (v_room.id, p_participant_id, v_open_slot);

  return jsonb_build_object(
    'status', 'joined',
    'rejoined', false,
    'slot', v_open_slot,
    'participant_count', v_count + 1,
    'room', jsonb_build_object(
      'id', v_room.id,
      'code', v_room.code,
      'selected_mode', v_room.selected_mode,
      'music_source', v_room.music_source,
      'music_track_id', v_room.music_track_id,
      'music_title', v_room.music_title,
      'music_start_seconds', v_room.music_start_seconds,
      'created_at', v_room.created_at,
      'expires_at', v_room.expires_at
    )
  );
end;
$$;

-- 6. Atomic RPC: Leave room (frees the participant's slot)
create or replace function public.leave_photobooth_room(
  p_code text,
  p_participant_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_code text := upper(trim(p_code));
  v_room_id uuid;
  v_remaining integer;
begin
  select id
    into v_room_id
    from public.rooms
   where code = v_code
   for update;

  if not found then
    return jsonb_build_object('status', 'not_found', 'remaining_count', 0);
  end if;

  delete from public.room_participants
   where room_id = v_room_id
     and participant_id = p_participant_id;

  select count(*)
    into v_remaining
    from public.room_participants
   where room_id = v_room_id;

  return jsonb_build_object(
    'status', 'left',
    'remaining_count', v_remaining
  );
end;
$$;

-- 7. Atomic RPC: Persist selected mode (Standard, Couple, or null to return to mode picker)
create or replace function public.set_photobooth_mode(
  p_code text,
  p_participant_id uuid,
  p_mode text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_code text := upper(trim(p_code));
  v_room public.rooms%rowtype;
begin
  if p_mode is not null and p_mode not in ('standard', 'couple') then
    return jsonb_build_object('status', 'invalid_mode');
  end if;

  select *
    into v_room
    from public.rooms
   where code = v_code
   for update;

  if not found then
    return jsonb_build_object('status', 'invalid');
  end if;

  if v_room.expires_at <= now() then
    return jsonb_build_object('status', 'expired');
  end if;

  if not exists (
    select 1
      from public.room_participants
     where room_id = v_room.id
       and participant_id = p_participant_id
  ) then
    return jsonb_build_object('status', 'forbidden');
  end if;

  update public.rooms
     set selected_mode = p_mode
   where id = v_room.id
   returning * into v_room;

  return jsonb_build_object(
    'status', 'updated',
    'selected_mode', v_room.selected_mode,
    'room', jsonb_build_object(
      'id', v_room.id,
      'code', v_room.code,
      'selected_mode', v_room.selected_mode,
      'music_source', v_room.music_source,
      'music_track_id', v_room.music_track_id,
      'music_title', v_room.music_title,
      'music_start_seconds', v_room.music_start_seconds,
      'created_at', v_room.created_at,
      'expires_at', v_room.expires_at
    )
  );
end;
$$;

-- 7b. Verify active room membership for private Storage signed URL routes
create or replace function public.verify_room_participant(
  p_code text,
  p_participant_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_code text := upper(trim(p_code));
  v_room public.rooms%rowtype;
  v_slot smallint;
begin
  if v_code !~ '^[A-Z0-9]{6}$' then
    return jsonb_build_object('status', 'invalid_format');
  end if;

  select *
    into v_room
    from public.rooms
   where code = v_code;

  if not found then
    return jsonb_build_object('status', 'invalid');
  end if;

  if v_room.expires_at <= now() then
    return jsonb_build_object('status', 'expired');
  end if;

  select slot
    into v_slot
    from public.room_participants
   where room_id = v_room.id
     and participant_id = p_participant_id;

  if not found then
    return jsonb_build_object('status', 'forbidden');
  end if;

  return jsonb_build_object(
    'status', 'ok',
    'room_id', v_room.id,
    'code', v_room.code,
    'slot', v_slot,
    'expires_at', v_room.expires_at
  );
end;
$$;

-- 8. Cleanup helper for expired rooms (optional pg_cron job)
create or replace function public.cleanup_expired_rooms()
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_deleted integer;
begin
  delete from public.rooms
   where expires_at <= now();

  get diagnostics v_deleted = row_count;
  return v_deleted;
end;
$$;

-- 9. Lock down RPC execution so ONLY the server-side service_role can call them
revoke all on function public.create_photobooth_room(text, uuid) from public, anon, authenticated;
revoke all on function public.join_photobooth_room(text, uuid) from public, anon, authenticated;
revoke all on function public.leave_photobooth_room(text, uuid) from public, anon, authenticated;
revoke all on function public.set_photobooth_mode(text, uuid, text) from public, anon, authenticated;
revoke all on function public.verify_room_participant(text, uuid) from public, anon, authenticated;
revoke all on function public.cleanup_expired_rooms() from public, anon, authenticated;

grant execute on function public.create_photobooth_room(text, uuid) to service_role;
grant execute on function public.join_photobooth_room(text, uuid) to service_role;
grant execute on function public.leave_photobooth_room(text, uuid) to service_role;
grant execute on function public.set_photobooth_mode(text, uuid, text) to service_role;
grant execute on function public.verify_room_participant(text, uuid) to service_role;
grant execute on function public.cleanup_expired_rooms() to service_role;

-- 10. Private Supabase Storage bucket for pose frames & combined vertical strips
-- Public access is disabled (public = false) and no public storage.objects
-- policies are created. All uploads & downloads use short-lived Signed URLs
-- issued by server-only Next.js Route Handlers after verifying room membership.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'photobooth-private',
  'photobooth-private',
  false,
  15728640, -- 15 MB per file
  array['image/png', 'image/jpeg', 'image/webp']
)
on conflict (id) do update
  set public = false,
      file_size_limit = 15728640,
      allowed_mime_types = array['image/png', 'image/jpeg', 'image/webp'];

-- ============================================================================
-- 11. Couple Mode: Turn-based 4-pose sessions (8 shots total, hidden until 8/8)
-- ============================================================================

create table if not exists public.couple_sessions (
  id uuid primary key default gen_random_uuid(),
  room_id uuid not null unique references public.rooms(id) on delete cascade,
  filter text not null default 'none',
  status text not null default 'in_progress',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint couple_sessions_filter_valid check (
    filter in ('none', 'bw', 'sepia', 'warm', 'cool', 'vintage')
  ),
  constraint couple_sessions_status_valid check (
    status in ('in_progress', 'completed')
  )
);

create table if not exists public.couple_shots (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references public.couple_sessions(id) on delete cascade,
  slot smallint not null,
  pose_index smallint not null,
  storage_path text not null,
  created_at timestamptz not null default now(),
  constraint couple_shots_slot_valid check (slot in (1, 2)),
  constraint couple_shots_pose_valid check (pose_index between 1 and 4),
  constraint couple_shots_unique_turn unique (session_id, slot, pose_index)
);

create index if not exists idx_couple_shots_session_id
  on public.couple_shots (session_id);

-- RLS enabled with NO public policies — partner shots cannot be queried directly
alter table public.couple_sessions enable row level security;
alter table public.couple_shots enable row level security;

-- Helper: build structured couple session JSON payload
create or replace function public.build_couple_session_payload(
  p_session public.couple_sessions,
  p_room_id uuid,
  p_code text,
  p_caller_slot smallint
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_taken_count integer;
  v_current_pose smallint;
  v_current_turn_slot smallint;
  v_shots jsonb;
begin
  select count(*)
    into v_taken_count
    from public.couple_shots
   where session_id = p_session.id;

  if v_taken_count >= 8 then
    v_current_pose := 4;
    v_current_turn_slot := null;
  else
    v_current_pose := (v_taken_count / 2) + 1;
    v_current_turn_slot := (v_taken_count % 2) + 1;
  end if;

  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'slot', s.slot,
        'pose_index', s.pose_index,
        'storage_path', s.storage_path,
        'created_at', s.created_at
      )
      order by s.pose_index asc, s.slot asc
    ),
    '[]'::jsonb
  )
    into v_shots
    from public.couple_shots s
   where s.session_id = p_session.id;

  return jsonb_build_object(
    'status', 'ok',
    'room_id', p_room_id,
    'code', p_code,
    'caller_slot', p_caller_slot,
    'session', jsonb_build_object(
      'id', p_session.id,
      'filter', p_session.filter,
      'status', case when v_taken_count >= 8 then 'completed' else p_session.status end,
      'taken_count', v_taken_count,
      'current_pose', v_current_pose,
      'current_turn_slot', v_current_turn_slot,
      'created_at', p_session.created_at,
      'updated_at', p_session.updated_at
    ),
    'shots', v_shots
  );
end;
$$;

-- RPC: Get or create active Couple mode session for a room (restores state on refresh)
create or replace function public.get_or_create_couple_session(
  p_code text,
  p_participant_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_code text := upper(trim(p_code));
  v_room public.rooms%rowtype;
  v_slot smallint;
  v_session public.couple_sessions%rowtype;
begin
  if v_code !~ '^[A-Z0-9]{6}$' then
    return jsonb_build_object('status', 'invalid_format');
  end if;

  select * into v_room from public.rooms where code = v_code;
  if not found then
    return jsonb_build_object('status', 'invalid');
  end if;

  if v_room.expires_at <= now() then
    return jsonb_build_object('status', 'expired');
  end if;

  select slot
    into v_slot
    from public.room_participants
   where room_id = v_room.id
     and participant_id = p_participant_id;

  if not found then
    return jsonb_build_object('status', 'forbidden');
  end if;

  insert into public.couple_sessions (room_id)
  values (v_room.id)
  on conflict (room_id) do nothing;

  select *
    into v_session
    from public.couple_sessions
   where room_id = v_room.id;

  return public.build_couple_session_payload(v_session, v_room.id, v_room.code, v_slot);
end;
$$;

-- RPC: Validate it is strictly this participant's turn before issuing a signed upload URL
create or replace function public.prepare_couple_shot(
  p_code text,
  p_participant_id uuid,
  p_session_id uuid,
  p_pose_index smallint
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_code text := upper(trim(p_code));
  v_room public.rooms%rowtype;
  v_slot smallint;
  v_session public.couple_sessions%rowtype;
  v_taken_count integer;
  v_expected_pose smallint;
  v_expected_slot smallint;
begin
  if v_code !~ '^[A-Z0-9]{6}$' or p_pose_index < 1 or p_pose_index > 4 then
    return jsonb_build_object('status', 'invalid_format');
  end if;

  select * into v_room from public.rooms where code = v_code;
  if not found then
    return jsonb_build_object('status', 'invalid');
  end if;

  if v_room.expires_at <= now() then
    return jsonb_build_object('status', 'expired');
  end if;

  select slot
    into v_slot
    from public.room_participants
   where room_id = v_room.id
     and participant_id = p_participant_id;

  if not found then
    return jsonb_build_object('status', 'forbidden');
  end if;

  select *
    into v_session
    from public.couple_sessions
   where id = p_session_id
     and room_id = v_room.id
   for update;

  if not found then
    return jsonb_build_object('status', 'session_mismatch');
  end if;

  select count(*)
    into v_taken_count
    from public.couple_shots
   where session_id = v_session.id;

  if v_taken_count >= 8 or v_session.status = 'completed' then
    return jsonb_build_object('status', 'already_completed');
  end if;

  v_expected_pose := (v_taken_count / 2) + 1;
  v_expected_slot := (v_taken_count % 2) + 1;

  if v_slot <> v_expected_slot or p_pose_index <> v_expected_pose then
    return jsonb_build_object(
      'status', 'not_your_turn',
      'expected_pose', v_expected_pose,
      'expected_slot', v_expected_slot
    );
  end if;

  return jsonb_build_object(
    'status', 'ok',
    'room_id', v_room.id,
    'code', v_room.code,
    'slot', v_slot,
    'pose_index', v_expected_pose,
    'session_id', v_session.id
  );
end;
$$;

-- RPC: Atomically record a completed turn shot and advance turn (or complete at 8/8)
create or replace function public.record_couple_shot(
  p_code text,
  p_participant_id uuid,
  p_session_id uuid,
  p_pose_index smallint,
  p_storage_path text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_code text := upper(trim(p_code));
  v_room public.rooms%rowtype;
  v_slot smallint;
  v_session public.couple_sessions%rowtype;
  v_taken_count integer;
  v_expected_pose smallint;
  v_expected_slot smallint;
  v_new_count integer;
begin
  if v_code !~ '^[A-Z0-9]{6}$' or p_pose_index < 1 or p_pose_index > 4 then
    return jsonb_build_object('status', 'invalid_format');
  end if;

  select * into v_room from public.rooms where code = v_code;
  if not found then
    return jsonb_build_object('status', 'invalid');
  end if;

  if v_room.expires_at <= now() then
    return jsonb_build_object('status', 'expired');
  end if;

  select slot
    into v_slot
    from public.room_participants
   where room_id = v_room.id
     and participant_id = p_participant_id;

  if not found then
    return jsonb_build_object('status', 'forbidden');
  end if;

  select *
    into v_session
    from public.couple_sessions
   where id = p_session_id
     and room_id = v_room.id
   for update;

  if not found then
    return jsonb_build_object('status', 'session_mismatch');
  end if;

  -- Idempotent return if this exact shot was already recorded (e.g. network retry)
  if exists (
    select 1
      from public.couple_shots
     where session_id = v_session.id
       and slot = v_slot
       and pose_index = p_pose_index
  ) then
    return public.build_couple_session_payload(v_session, v_room.id, v_room.code, v_slot);
  end if;

  select count(*)
    into v_taken_count
    from public.couple_shots
   where session_id = v_session.id;

  if v_taken_count >= 8 or v_session.status = 'completed' then
    return jsonb_build_object('status', 'already_completed');
  end if;

  v_expected_pose := (v_taken_count / 2) + 1;
  v_expected_slot := (v_taken_count % 2) + 1;

  if v_slot <> v_expected_slot or p_pose_index <> v_expected_pose then
    return jsonb_build_object(
      'status', 'not_your_turn',
      'expected_pose', v_expected_pose,
      'expected_slot', v_expected_slot
    );
  end if;

  insert into public.couple_shots (session_id, slot, pose_index, storage_path)
  values (v_session.id, v_slot, p_pose_index, p_storage_path);

  v_new_count := v_taken_count + 1;

  update public.couple_sessions
     set status = case when v_new_count >= 8 then 'completed' else 'in_progress' end,
         updated_at = now()
   where id = v_session.id
   returning * into v_session;

  return public.build_couple_session_payload(v_session, v_room.id, v_room.code, v_slot);
end;
$$;

-- RPC: Persist chosen filter on the active Couple session
create or replace function public.update_couple_filter(
  p_code text,
  p_participant_id uuid,
  p_session_id uuid,
  p_filter text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_code text := upper(trim(p_code));
  v_room public.rooms%rowtype;
  v_slot smallint;
  v_session public.couple_sessions%rowtype;
begin
  if p_filter not in ('none', 'bw', 'sepia', 'warm', 'cool', 'vintage') then
    return jsonb_build_object('status', 'invalid_format');
  end if;

  select * into v_room from public.rooms where code = v_code;
  if not found then
    return jsonb_build_object('status', 'invalid');
  end if;

  if v_room.expires_at <= now() then
    return jsonb_build_object('status', 'expired');
  end if;

  select slot
    into v_slot
    from public.room_participants
   where room_id = v_room.id
     and participant_id = p_participant_id;

  if not found then
    return jsonb_build_object('status', 'forbidden');
  end if;

  update public.couple_sessions
     set filter = p_filter,
         updated_at = now()
   where id = p_session_id
     and room_id = v_room.id
     and status = 'in_progress'
   returning * into v_session;

  if not found then
    return jsonb_build_object('status', 'session_mismatch');
  end if;

  return public.build_couple_session_payload(v_session, v_room.id, v_room.code, v_slot);
end;
$$;

-- RPC: Reset Couple session for a fresh 4-pose retake (starts back at Pose 1, Guest 1)
create or replace function public.reset_couple_session(
  p_code text,
  p_participant_id uuid,
  p_filter text default 'none'
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_code text := upper(trim(p_code));
  v_filter text := coalesce(p_filter, 'none');
  v_room public.rooms%rowtype;
  v_slot smallint;
  v_session public.couple_sessions%rowtype;
begin
  if v_filter not in ('none', 'bw', 'sepia', 'warm', 'cool', 'vintage') then
    v_filter := 'none';
  end if;

  select * into v_room from public.rooms where code = v_code;
  if not found then
    return jsonb_build_object('status', 'invalid');
  end if;

  if v_room.expires_at <= now() then
    return jsonb_build_object('status', 'expired');
  end if;

  select slot
    into v_slot
    from public.room_participants
   where room_id = v_room.id
     and participant_id = p_participant_id;

  if not found then
    return jsonb_build_object('status', 'forbidden');
  end if;

  delete from public.couple_sessions where room_id = v_room.id;

  insert into public.couple_sessions (room_id, filter)
  values (v_room.id, v_filter)
  returning * into v_session;

  return public.build_couple_session_payload(v_session, v_room.id, v_room.code, v_slot);
end;
$$;

-- Lock down all Couple Mode RPCs to service_role only
revoke all on function public.build_couple_session_payload(public.couple_sessions, uuid, text, smallint) from public, anon, authenticated;
revoke all on function public.get_or_create_couple_session(text, uuid) from public, anon, authenticated;
revoke all on function public.prepare_couple_shot(text, uuid, uuid, smallint) from public, anon, authenticated;
revoke all on function public.record_couple_shot(text, uuid, uuid, smallint, text) from public, anon, authenticated;
revoke all on function public.update_couple_filter(text, uuid, uuid, text) from public, anon, authenticated;
revoke all on function public.reset_couple_session(text, uuid, text) from public, anon, authenticated;

grant execute on function public.build_couple_session_payload(public.couple_sessions, uuid, text, smallint) to service_role;
grant execute on function public.get_or_create_couple_session(text, uuid) to service_role;
grant execute on function public.prepare_couple_shot(text, uuid, uuid, smallint) to service_role;
grant execute on function public.record_couple_shot(text, uuid, uuid, smallint, text) to service_role;
grant execute on function public.update_couple_filter(text, uuid, uuid, text) to service_role;
grant execute on function public.reset_couple_session(text, uuid, text) to service_role;

-- ============================================================================
-- 12. Room Music Selection RPC (persisted per room for refresh & sync)
-- ============================================================================

create or replace function public.set_room_music(
  p_code text,
  p_participant_id uuid,
  p_source text,
  p_track_id text,
  p_title text,
  p_start_seconds integer default 0
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_code text := upper(trim(p_code));
  v_room public.rooms%rowtype;
  v_start integer := greatest(0, least(36000, coalesce(p_start_seconds, 0)));
begin
  if p_source is not null and p_source not in ('youtube', 'preloaded') then
    return jsonb_build_object('status', 'invalid_format');
  end if;

  if p_source is not null and (p_track_id is null or length(trim(p_track_id)) = 0) then
    return jsonb_build_object('status', 'invalid_format');
  end if;

  select *
    into v_room
    from public.rooms
   where code = v_code
   for update;

  if not found then
    return jsonb_build_object('status', 'invalid');
  end if;

  if v_room.expires_at <= now() then
    return jsonb_build_object('status', 'expired');
  end if;

  if not exists (
    select 1
      from public.room_participants
     where room_id = v_room.id
       and participant_id = p_participant_id
  ) then
    return jsonb_build_object('status', 'forbidden');
  end if;

  update public.rooms
     set music_source = p_source,
         music_track_id = case when p_source is null then null else trim(p_track_id) end,
         music_title = case when p_source is null then null else left(coalesce(trim(p_title), ''), 120) end,
         music_start_seconds = case when p_source is null then 0 else v_start end
   where id = v_room.id
   returning * into v_room;

  return jsonb_build_object(
    'status', 'updated',
    'room', jsonb_build_object(
      'id', v_room.id,
      'code', v_room.code,
      'selected_mode', v_room.selected_mode,
      'music_source', v_room.music_source,
      'music_track_id', v_room.music_track_id,
      'music_title', v_room.music_title,
      'music_start_seconds', v_room.music_start_seconds,
      'created_at', v_room.created_at,
      'expires_at', v_room.expires_at
    )
  );
end;
$$;

revoke all on function public.set_room_music(text, uuid, text, text, text, integer) from public, anon, authenticated;
grant execute on function public.set_room_music(text, uuid, text, text, text, integer) to service_role;

-- Optional: If you enable the pg_cron extension in Supabase, schedule hourly cleanup:
-- select cron.schedule(
--   'cleanup-expired-webbooth-rooms',
--   '0 * * * *',
--   $$select public.cleanup_expired_rooms();$$
-- );
