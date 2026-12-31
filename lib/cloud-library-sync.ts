import type { Track } from "../contexts/PlayerContext";
import { StorageService, type Playlist } from "../utils/storage";
import { getSupabaseClient } from "./supabase/client";
import {
  hasPlaceholderTrackMetadata,
  refreshStoredLibraryMetadata,
} from "./library-track-metadata";
import {
  getMobileLibrarySyncAccountId,
  getMobileMaterializedLibraryCounts,
  hasPendingMobileLibrarySyncChanges,
  initializeMobileLibrarySync,
  syncMobileLibraryNow,
} from "./library-sync-runtime";

export { hasPlaceholderTrackMetadata, refreshStoredLibraryMetadata };

type TrackRef = { id: string; source: string };
type PlaylistSnapshot = {
  id: string;
  name: string;
  description: string;
  createdAt: number;
  songs: TrackRef[];
};

export type CloudLibrarySnapshot = {
  playlists: PlaylistSnapshot[];
  likedSongs: TrackRef[];
};

export type LocalLibrarySyncSource = {
  playlists: Playlist[];
  likedSongs: Track[];
  snapshot: CloudLibrarySnapshot;
};

export type MobileCloudSyncResult = {
  source: "cloud" | "local" | "empty";
  syncedPlaylists: number;
  syncedLikes: number;
  pushed: number;
  pulledChanges: number;
  cursor: string;
  pendingLocalChanges: boolean;
};

function toTrackRef(track: Partial<Track>): TrackRef | null {
  const id = track?.id == null ? "" : String(track.id).trim();
  if (!id) return null;
  const source =
    typeof track.source === "string" && track.source.trim()
      ? track.source.trim().toLowerCase()
      : "unknown";
  return { id, source };
}

function createSnapshot(
  playlists: Playlist[],
  likedSongs: Track[],
): CloudLibrarySnapshot {
  return {
    playlists: playlists.map((playlist) => ({
      id: playlist.id,
      name: playlist.name,
      description: playlist.description || "",
      createdAt: Date.parse(playlist.createdAt) || Date.now(),
      songs: (playlist.tracks || [])
        .map(toTrackRef)
        .filter((ref): ref is TrackRef => Boolean(ref)),
    })),
    likedSongs: likedSongs
      .map(toTrackRef)
      .filter((ref): ref is TrackRef => Boolean(ref)),
  };
}

export async function buildCurrentLocalLibrarySyncSource(): Promise<LocalLibrarySyncSource> {
  const [playlists, likedSongs] = await Promise.all([
    StorageService.loadPlaylists(),
    StorageService.loadLikedSongs(),
  ]);
  return {
    playlists,
    likedSongs,
    snapshot: createSnapshot(playlists, likedSongs),
  };
}

async function resolveAuthenticatedUserId(): Promise<string | null> {
  try {
    const client = getSupabaseClient();
    const auth = (
      client as {
        auth?: {
          getUser?: () => Promise<{ data?: { user?: { id?: string } } }>;
        };
      } | null
    )?.auth;
    if (!auth?.getUser) return null;
    const { data } = await auth.getUser();
    return data?.user?.id?.trim() || null;
  } catch {
    return null;
  }
}

async function ensureInitializedForUser(userId: string | null): Promise<void> {
  if (!userId) return;
  const currentAccountId = await getMobileLibrarySyncAccountId();
  if (currentAccountId !== userId) {
    await initializeMobileLibrarySync(userId);
  }
}

/**
 * Push the durable outbox with sync_push, pull the cursor with sync_pull and
 * re-project server+outbox state into AsyncStorage. Never replaces arrays.
 */
export async function syncCloudLibrarySnapshot(options?: {
  userId?: string;
}): Promise<MobileCloudSyncResult> {
  const userId = options?.userId || (await resolveAuthenticatedUserId());
  await ensureInitializedForUser(userId);
  const result = await syncMobileLibraryNow();
  const counts = await getMobileMaterializedLibraryCounts();
  const total = counts.playlists + counts.likes;
  return {
    source: total > 0 ? "cloud" : "empty",
    syncedPlaylists: counts.playlists,
    syncedLikes: counts.likes,
    pushed: result.pushed,
    pulledChanges: result.pulledChanges,
    cursor: result.cursor,
    pendingLocalChanges: await hasPendingMobileLibrarySyncChanges(),
  };
}

export async function pushCloudLibrarySnapshot(
  _snapshot?: CloudLibrarySnapshot,
  options?: { userId?: string },
): Promise<MobileCloudSyncResult> {
  return syncCloudLibrarySnapshot(options);
}

export async function pullCloudLibrarySnapshot(): Promise<CloudLibrarySnapshot> {
  await syncCloudLibrarySnapshot();
  return (await buildCurrentLocalLibrarySyncSource()).snapshot;
}

export async function pushFullCloudLibrarySnapshot(): Promise<void> {
  await syncCloudLibrarySnapshot();
}

export async function restoreCloudLibrary(
  _snapshot?: CloudLibrarySnapshot,
  options: { onLibraryHydrated?: () => void | Promise<void> } = {},
) {
  const result = await syncCloudLibrarySnapshot();
  if (options.onLibraryHydrated) await options.onLibraryHydrated();
  return {
    restoredPlaylists: result.syncedPlaylists,
    restoredLikes: result.syncedLikes,
  };
}

export function hasSnapshotDataExport(snapshot: CloudLibrarySnapshot): boolean {
  return Boolean(
    snapshot &&
      (snapshot.playlists.length > 0 || snapshot.likedSongs.length > 0),
  );
}

export async function readLastSyncedCloudLibrarySnapshot(): Promise<CloudLibrarySnapshot | null> {
  return null;
}

export async function saveLastSyncedCloudLibrarySnapshot(
  _snapshot: CloudLibrarySnapshot,
): Promise<void> {}

export async function clearLastSyncedCloudLibrarySnapshot(): Promise<void> {}
