import "server-only";

import type { SupabaseClient } from "@supabase/supabase-js";
import { formatRoomStorageFolder } from "@/lib/rooms";
import { PHOTOBOOTH_STORAGE_BUCKET } from "@/lib/strip";
import { getSupabaseServerClient } from "@/lib/supabase/server";

const STORAGE_REMOVE_BATCH_SIZE = 100;
const EXPIRED_ROOMS_BATCH_LIMIT = 50;

/**
 * Recursively lists every object path under a prefix in private Supabase Storage.
 * Supabase Storage `list()` returns folders with `id === null` and files with a non-null `id`.
 */
async function listAllStoragePathsUnderPrefix(
  supabase: SupabaseClient,
  bucket: string,
  prefix: string,
): Promise<string[]> {
  const collected: string[] = [];
  let offset = 0;
  const limit = 100;

  while (true) {
    const { data, error } = await supabase.storage.from(bucket).list(prefix, {
      limit,
      offset,
      sortBy: { column: "name", order: "asc" },
    });

    if (error) {
      throw new Error(`Storage list failed for "${prefix}": ${error.message}`);
    }

    if (!data || data.length === 0) {
      break;
    }

    for (const item of data) {
      const fullPath = prefix ? `${prefix}/${item.name}` : item.name;
      // Folders have `id === null` in Supabase Storage list responses
      if (item.id === null) {
        const nested = await listAllStoragePathsUnderPrefix(
          supabase,
          bucket,
          fullPath,
        );
        collected.push(...nested);
      } else {
        collected.push(fullPath);
      }
    }

    if (data.length < limit) {
      break;
    }
    offset += limit;
  }

  return collected;
}

export interface ExpiredCleanupResult {
  deletedRooms: number;
  deletedFiles: number;
  errors: string[];
}

/**
 * Deletes all stored photos (Standard & Couple pose halves + strips) in private
 * Supabase Storage for every expired room, then deletes the expired room rows
 * (cascading room_participants, couple_sessions, and couple_shots).
 */
export async function deleteExpiredRoomPhotosAndRows(): Promise<ExpiredCleanupResult> {
  const supabase = getSupabaseServerClient();
  const nowIso = new Date().toISOString();

  const { data: expiredRooms, error: queryError } = await supabase
    .from("rooms")
    .select("id, code, created_at")
    .lte("expires_at", nowIso)
    .limit(EXPIRED_ROOMS_BATCH_LIMIT);

  if (queryError) {
    throw new Error(`Could not query expired rooms: ${queryError.message}`);
  }

  if (!expiredRooms || expiredRooms.length === 0) {
    return { deletedRooms: 0, deletedFiles: 0, errors: [] };
  }

  let deletedRooms = 0;
  let deletedFiles = 0;
  const errors: string[] = [];

  for (const room of expiredRooms) {
    try {
      // Check both the date-timestamp folder and legacy UUID folder so old rooms also clean up cleanly
      const prefixes = new Set<string>([`rooms/${room.id}`]);
      if (room.created_at && room.code) {
        prefixes.add(
          `rooms/${formatRoomStorageFolder(room.created_at, room.code)}`,
        );
      }

      const paths: string[] = [];
      for (const prefix of prefixes) {
        const prefixPaths = await listAllStoragePathsUnderPrefix(
          supabase,
          PHOTOBOOTH_STORAGE_BUCKET,
          prefix,
        );
        paths.push(...prefixPaths);
      }

      for (let i = 0; i < paths.length; i += STORAGE_REMOVE_BATCH_SIZE) {
        const batch = paths.slice(i, i + STORAGE_REMOVE_BATCH_SIZE);
        const { error: removeError } = await supabase.storage
          .from(PHOTOBOOTH_STORAGE_BUCKET)
          .remove(batch);

        if (removeError) {
          throw new Error(
            `Storage remove failed for room ${room.id}: ${removeError.message}`,
          );
        }
        deletedFiles += batch.length;
      }

      const { error: deleteRoomError } = await supabase
        .from("rooms")
        .delete()
        .eq("id", room.id);

      if (deleteRoomError) {
        throw new Error(
          `Room row delete failed for ${room.id}: ${deleteRoomError.message}`,
        );
      }

      deletedRooms += 1;
    } catch (err) {
      errors.push(
        err instanceof Error ? err.message : `Cleanup failed for room ${room.id}`,
      );
    }
  }

  return { deletedRooms, deletedFiles, errors };
}
