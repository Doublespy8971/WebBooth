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
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default (now() + interval '24 hours'),
  constraint rooms_code_format check (code ~ '^[A-Z0-9]{6}$'),
  constraint rooms_selected_mode_valid check (
    selected_mode is null or selected_mode in ('standard', 'couple')
  )
);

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

-- Optional: If you enable the pg_cron extension in Supabase, schedule hourly cleanup:
-- select cron.schedule(
--   'cleanup-expired-webbooth-rooms',
--   '0 * * * *',
--   $$select public.cleanup_expired_rooms();$$
-- );
