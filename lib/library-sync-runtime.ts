/**
 * Mobile runtime for the shared library sync core.
 *
 * AsyncStorage is the UI's local truth (existing playlist/liked keys) and also
 * holds the durable sync store (server state + outbox + cursor). User writes
 * are captured as mutations before any network request; RPC push/pull run only
 * through the transport and never full-replace arrays.
 */
import AsyncStorage from "@react-native-async-storage/async-storage";
import { DeviceEventEmitter } from "react-native";
import { getSupabaseClient } from "./supabase/client";
import {
  acknowledgeOutbox,
  applySyncPull,
  createEmptyState,
  createInitialStore,
  diffUiChangeToMutations,
  materializeState,
  normalizeStore,
  trackKey,
  uiFromState,
  uuidv7,
  visiblePlaylists,
  type LibraryState,
  type PushResponse,
  type SyncMutation,
  type SyncPullResponse,
  type SyncResult,
  type SyncStore,
  type UiLibrary,
  type UiPlaylist,
} from "./library-sync-core";

const SYNC_STORE_KEY = "@streamify_library_sync_store_v1";
const LEGACY_PLAYLISTS_KEY = "@playlists";
const LEGACY_LIKED_KEY = "@liked_songs";
const LEGACY_UPDATED_EVENT = "streamify-library-updated";
const MAX_PUSH_BATCH = 100;
const MAX_SYNC_PAGES = 60;

type SongLike = {
  id: string;
  source?: string;
  title?: string;
  artist?: string;
  [key: string]: unknown;
};

type PersistedMobileStore = SyncStore & {
  metadata: Record<string, SongLike>;
};

export type MobileLibrarySyncTransport = {
  push(deviceId: string, mutations: SyncMutation[]): Promise<PushResponse>;
  pull(cursor: string): Promise<SyncPullResponse>;
};

let transportOverride: MobileLibrarySyncTransport | null = null;
let cache: PersistedMobileStore | null = null;
let captureSuppressed = 0;
let opQueue: Promise<unknown> = Promise.resolve();

export function setMobileLibrarySyncTransport(
  transport: MobileLibrarySyncTransport | null,
): void {
  transportOverride = transport;
}

export function resetMobileLibrarySyncRuntimeForTests(): void {
  cache = null;
  transportOverride = null;
  captureSuppressed = 0;
  opQueue = Promise.resolve();
}

export function runWithMobileLibrarySyncCaptureSuppressed<T>(fn: () => T): T {
  captureSuppressed += 1;
  try {
    return fn();
  } finally {
    captureSuppressed -= 1;
  }
}

function defaultTransport(): MobileLibrarySyncTransport {
  const getClient = () => {
    const client = getSupabaseClient();
    if (!client) throw new Error("Cloud sync is not configured.");
    return client;
  };
  return {
    async push(deviceId, mutations) {
      const { data, error } = await (getClient() as any).rpc("sync_push", {
        p_device_id: deviceId,
        p_mutations: mutations,
      });
      if (error) throw new Error(error.message || "Library sync push failed");
      return data as PushResponse;
    },
    async pull(cursor) {
      const { data, error } = await (getClient() as any).rpc("sync_pull", {
        p_cursor: cursor,
      });
      if (error) throw new Error(error.message || "Library sync pull failed");
      return data as SyncPullResponse;
    },
  };
}

function getTransport(): MobileLibrarySyncTransport {
  return transportOverride || defaultTransport();
}

function parseJson<T>(raw: string | null, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

async function loadStore(): Promise<PersistedMobileStore> {
  if (cache) return cache;
  const fallback = createInitialStore(uuidv7());
  let persisted: PersistedMobileStore = { ...fallback, metadata: {} };
  try {
    const raw = await AsyncStorage.getItem(SYNC_STORE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const normalized = normalizeStore(parsed, fallback.deviceId);
      const metadata =
        parsed && typeof parsed.metadata === "object" && !Array.isArray(parsed.metadata)
          ? (parsed.metadata as Record<string, SongLike>)
          : {};
      persisted = { ...normalized, metadata };
    }
  } catch {
    persisted = { ...fallback, metadata: {} };
  }
  cache = persisted;
  return persisted;
}

async function saveStore(store: PersistedMobileStore): Promise<void> {
  cache = store;
  await AsyncStorage.setItem(SYNC_STORE_KEY, JSON.stringify(store));
}

function enqueueExclusive<T>(fn: () => Promise<T>): Promise<T> {
  const run = opQueue.then(fn, fn);
  opQueue = run.then(
    () => {},
    () => {},
  );
  return run;
}

function mapRawTrack(song: unknown): SongLike | null {
  if (!song || typeof song !== "object") return null;
  const record = song as Record<string, unknown>;
  const id = record.id == null ? "" : String(record.id).trim();
  if (!id) return null;
  const source =
    typeof record.source === "string" && record.source.trim()
      ? record.source.trim()
      : "unknown";
  return { ...(record as SongLike), id, source };
}

function rawPlaylistsToUi(rawPlaylists: unknown[]): UiPlaylist[] {
  const output: UiPlaylist[] = [];
  for (const item of rawPlaylists) {
    if (!item || typeof item !== "object") continue;
    const playlist = item as Record<string, unknown>;
    const id = playlist.id == null ? "" : String(playlist.id);
    if (!id) continue;
    const rawTracks = Array.isArray(playlist.tracks) ? playlist.tracks : [];
    const songs = rawTracks
      .map(mapRawTrack)
      .filter((track): track is SongLike => Boolean(track))
      .map((track) => ({ id: track.id, source: track.source }));
    output.push({
      id,
      name: typeof playlist.name === "string" ? playlist.name : "",
      description:
        typeof playlist.description === "string" ? playlist.description : "",
      createdAt:
        typeof playlist.createdAt === "string" || typeof playlist.createdAt === "number"
          ? playlist.createdAt
          : Date.now(),
      songs,
    });
  }
  return output;
}

function rawLikedToUi(rawLiked: unknown[]): UiLibrary["likedSongs"] {
  return rawLiked
    .map(mapRawTrack)
    .filter((track): track is SongLike => Boolean(track))
    .map((track) => ({ id: track.id, source: track.source }));
}

async function readLegacyUi(): Promise<UiLibrary> {
  const [rawPlaylists, rawLiked] = await Promise.all([
    AsyncStorage.getItem(LEGACY_PLAYLISTS_KEY),
    AsyncStorage.getItem(LEGACY_LIKED_KEY),
  ]);
  return {
    playlists: rawPlaylistsToUi(parseJson<unknown[]>(rawPlaylists, [])),
    likedSongs: rawLikedToUi(parseJson<unknown[]>(rawLiked, [])),
  };
}

function collectSongsFromPlaylists(playlists: unknown[]): SongLike[] {
  const songs: SongLike[] = [];
  for (const item of playlists) {
    if (!item || typeof item !== "object") continue;
    const tracks = (item as Record<string, unknown>).tracks;
    if (!Array.isArray(tracks)) continue;
    for (const track of tracks) {
      const mapped = mapRawTrack(track);
      if (mapped) songs.push(mapped);
    }
  }
  return songs;
}

function rememberSongs(store: PersistedMobileStore, songs: SongLike[]): boolean {
  let changed = false;
  for (const song of songs) {
    const key = trackKey(song.id, song.source);
    store.metadata[key] = {
      ...(store.metadata[key] || {}),
      ...song,
      id: song.id,
      source: song.source || "unknown",
    };
    changed = true;
  }
  return changed;
}

async function appendUiChange(previousUi: UiLibrary, nextUi: UiLibrary): Promise<void> {
  const store = await loadStore();
  if (!store.accountId) return;
  const currentState = materializeState(store.serverState, store.outbox);
  let seq = store.nextClientSeq;
  const mutations = diffUiChangeToMutations(previousUi, nextUi, currentState, {
    deviceId: store.deviceId,
    clientSeq: () => seq++,
    allowDeletes: true,
  });
  if (mutations.length === 0) return;
  store.nextClientSeq = seq;
  store.outbox = [...store.outbox, ...mutations];
  await saveStore(store);
}

/** Durable capture for StorageService.savePlaylists (after AsyncStorage write). */
export async function captureMobilePlaylistsWrite(
  previousPlaylists: unknown[],
  nextPlaylists: unknown[],
): Promise<void> {
  await enqueueExclusive(async () => {
    const store = await loadStore();
    const changed = rememberSongs(store, collectSongsFromPlaylists(nextPlaylists));
    if (changed) await saveStore(store);
    if (captureSuppressed > 0 || !store.accountId) return;
    const rawLiked = parseJson<unknown[]>(
      await AsyncStorage.getItem(LEGACY_LIKED_KEY),
      [],
    );
    const likedUi = rawLikedToUi(Array.isArray(rawLiked) ? rawLiked : []);
    try {
      const previousUi: UiLibrary = {
        playlists: rawPlaylistsToUi(previousPlaylists),
        likedSongs: likedUi,
      };
      const nextUi: UiLibrary = {
        playlists: rawPlaylistsToUi(nextPlaylists),
        likedSongs: likedUi,
      };
      await appendUiChange(previousUi, nextUi);
    } catch (error) {
      console.error("Failed to enqueue mobile playlist change:", error);
    }
  });
}

/** Durable capture for StorageService.saveLikedSongs (after AsyncStorage write). */
export async function captureMobileLikedSongsWrite(
  previousLiked: unknown[],
  nextLiked: unknown[],
): Promise<void> {
  await enqueueExclusive(async () => {
    const store = await loadStore();
    const nextSongs = (nextLiked as unknown[])
      .map(mapRawTrack)
      .filter((track): track is SongLike => Boolean(track));
    const changed = rememberSongs(store, nextSongs);
    if (changed) await saveStore(store);
    if (captureSuppressed > 0 || !store.accountId) return;
    const rawPlaylists = parseJson<unknown[]>(
      await AsyncStorage.getItem(LEGACY_PLAYLISTS_KEY),
      [],
    );
    const playlistsUi = rawPlaylistsToUi(
      Array.isArray(rawPlaylists) ? rawPlaylists : [],
    );
    try {
      const previousUi: UiLibrary = {
        playlists: playlistsUi,
        likedSongs: rawLikedToUi(previousLiked),
      };
      const nextUi: UiLibrary = {
        playlists: playlistsUi,
        likedSongs: rawLikedToUi(nextLiked),
      };
      await appendUiChange(previousUi, nextUi);
    } catch (error) {
      console.error("Failed to enqueue mobile liked change:", error);
    }
  });
}

async function writeLegacyUi(state: LibraryState): Promise<void> {
  const store = await loadStore();
  const existingRaw = parseJson<unknown[]>(
    await AsyncStorage.getItem(LEGACY_PLAYLISTS_KEY),
    [],
  );
  const existingById = new Map<string, Record<string, unknown>>();
  for (const item of Array.isArray(existingRaw) ? existingRaw : []) {
    if (item && typeof item === "object") {
      const record = item as Record<string, unknown>;
      if (record.id != null) existingById.set(String(record.id), record);
    }
  }
  const trackFor = (trackId: string, source: string, fallback?: Partial<SongLike>) => {
    const key = trackKey(trackId, source);
    const known = store.metadata[key] || fallback;
    return {
      ...(known || {}),
      id: trackId,
      source,
      title:
        known && typeof known.title === "string" && known.title.trim()
          ? known.title
          : trackId,
      artist:
        known && typeof known.artist === "string" && known.artist.trim()
          ? known.artist
          : source,
    };
  };
  const projectedPlaylists = visiblePlaylists(state).map((playlist) => {
    const existing = existingById.get(playlist.playlistId) || {};
    const existingTracks = Array.isArray(existing.tracks) ? existing.tracks : [];
    const existingByKey = new Map<string, SongLike>();
    for (const track of existingTracks) {
      const mapped = mapRawTrack(track);
      if (mapped) existingByKey.set(trackKey(mapped.id, mapped.source), mapped);
    }
    const tracks = playlist.entries.map((entry) =>
      trackFor(
        entry.trackId,
        entry.source,
        existingByKey.get(trackKey(entry.trackId, entry.source)),
      ),
    );
    const createdAt = new Date(
      playlist.createdAtClient || Date.now(),
    ).toISOString();
    return {
      ...existing,
      id: playlist.playlistId,
      name: playlist.name,
      description: playlist.description,
      createdAt:
        typeof existing.createdAt === "string" ? existing.createdAt : createdAt,
      updatedAt: playlist.updatedAt || new Date().toISOString(),
      tracks,
      thumbnail:
        typeof existing.thumbnail === "string"
          ? existing.thumbnail
          : (tracks[0] as { thumbnail?: string } | undefined)?.thumbnail,
    };
  });
  const likedSongs = state.liked
    .filter((record) => record.liked)
    .map((record) => trackFor(record.trackId, record.source));
  await AsyncStorage.setItem(LEGACY_PLAYLISTS_KEY, JSON.stringify(projectedPlaylists));
  await AsyncStorage.setItem(LEGACY_LIKED_KEY, JSON.stringify(likedSongs));
}

const projectionListeners = new Set<() => void>();
let projectionEmitDepth = 0;

export function isMobileLibraryProjectionEventActive(): boolean {
  return projectionEmitDepth > 0;
}

export function subscribeMobileLibrarySyncProjection(
  listener: () => void,
): () => void {
  projectionListeners.add(listener);
  return () => {
    projectionListeners.delete(listener);
  };
}

async function projectMaterializedState(): Promise<void> {
  const store = await loadStore();
  const state = materializeState(store.serverState, store.outbox);
  await writeLegacyUi(state);
  projectionEmitDepth += 1;
  try {
    DeviceEventEmitter.emit(LEGACY_UPDATED_EVENT);
  } catch {
  } finally {
    projectionEmitDepth -= 1;
  }
  for (const listener of projectionListeners) {
    try {
      listener();
    } catch {}
  }
}

async function pullAll(
  store: PersistedMobileStore,
  ackedIds: string[],
): Promise<{ store: PersistedMobileStore; pulledChanges: number; snapshot: boolean }> {
  let current = store;
  let pulledChanges = 0;
  let snapshot = false;
  let acknowledged = false;
  const ackList = ackedIds.map((mutationId) => ({
    mutationId,
    applied: true,
    duplicate: false,
    reason: null,
    seq: null,
  }));
  for (let page = 0; page < MAX_SYNC_PAGES; page += 1) {
    const response = await getTransport().pull(current.cursor);
    const applied = applySyncPull(current, response);
    let nextStore: PersistedMobileStore = {
      ...current,
      ...applied.store,
      metadata: current.metadata,
    };
    if (!acknowledged && ackList.length > 0) {
      nextStore = { ...nextStore, ...acknowledgeOutbox(nextStore, ackList) };
      acknowledged = true;
    }
    current = nextStore;
    pulledChanges += applied.appliedChanges;
    snapshot = snapshot || applied.snapshot;
    await saveStore(current);
    if (!response.hasMore) break;
  }
  return { store: current, pulledChanges, snapshot };
}

async function runSyncUnlocked(): Promise<SyncResult> {
  const initial = await loadStore();
  if (!initial.accountId) {
    return {
      pushed: 0,
      acked: 0,
      pulledChanges: 0,
      snapshot: false,
      cursor: initial.cursor,
    };
  }
  let store = initial;
  let pushed = 0;
  let acked = 0;
  const ackedIds: string[] = [];
  const pushedIds = new Set<string>();

  for (let batchIndex = 0; batchIndex < MAX_SYNC_PAGES; batchIndex += 1) {
    const pending = store.outbox.filter((mutation) => !pushedIds.has(mutation.id));
    if (pending.length === 0) break;
    const batch = pending.slice(0, MAX_PUSH_BATCH);
    const response = await getTransport().push(store.deviceId, batch);
    if (!response || !Array.isArray(response.results)) {
      throw new Error("Library sync push returned an invalid acknowledgement");
    }
    if (response.results.length !== batch.length) {
      throw new Error("Library sync push returned incomplete acknowledgements");
    }
    for (const mutation of batch) pushedIds.add(mutation.id);
    pushed += batch.length;
    for (const ack of response.results) {
      if (ack?.mutationId && batch.some((m) => m.id === ack.mutationId)) {
        ackedIds.push(ack.mutationId);
        acked += 1;
      }
    }
  }

  if (pushed > 0 && ackedIds.length === 0) {
    throw new Error("Library sync push did not acknowledge any mutation");
  }

  const pulled = await pullAll(store, ackedIds);
  store = pulled.store;
  if (ackedIds.length > 0 && store.outbox.some((m) => ackedIds.includes(m.id))) {
    store = {
      ...store,
      ...acknowledgeOutbox(
        store,
        ackedIds.map((mutationId) => ({
          mutationId,
          applied: true,
          duplicate: false,
          reason: null,
          seq: null,
        })),
      ),
    };
    await saveStore(store);
  }
  store.lastSyncedAt = new Date().toISOString();
  await saveStore(store);
  await projectMaterializedState();
  return {
    pushed,
    acked,
    pulledChanges: pulled.pulledChanges,
    snapshot: pulled.snapshot,
    cursor: store.cursor,
  };
}

export function syncMobileLibraryNow(): Promise<SyncResult> {
  return enqueueExclusive(runSyncUnlocked);
}

async function initializeUnlocked(userId: string): Promise<SyncResult> {
  const store = await loadStore();
  if (store.accountId !== userId) {
    store.accountId = userId;
    store.bootstrappedAccountId = null;
    store.cursor = "0";
    store.serverState = createEmptyState();
    store.outbox = [];
    store.lastSyncedAt = null;
    await saveStore(store);
  }
  let current = store;
  const pulled = await pullAll(current, []);
  current = pulled.store;

  if (current.bootstrappedAccountId !== userId) {
    const legacyUi = await readLegacyUi();
    // Also remember metadata from raw legacy playlist tracks.
    const rawPlaylists = parseJson<unknown[]>(
      await AsyncStorage.getItem(LEGACY_PLAYLISTS_KEY),
      [],
    );
    const rawLiked = parseJson<unknown[]>(
      await AsyncStorage.getItem(LEGACY_LIKED_KEY),
      [],
    );
    const legacySongs = [
      ...collectSongsFromPlaylists(Array.isArray(rawPlaylists) ? rawPlaylists : []),
      ...(Array.isArray(rawLiked) ? rawLiked : [])
        .map(mapRawTrack)
        .filter((track): track is SongLike => Boolean(track)),
    ];
    rememberSongs(current, legacySongs);
    const currentState = materializeState(current.serverState, current.outbox);
    let seq = current.nextClientSeq;
    const mutations = diffUiChangeToMutations(
      uiFromState(currentState),
      legacyUi,
      currentState,
      {
        deviceId: current.deviceId,
        clientSeq: () => seq++,
        allowDeletes: false,
      },
    );
    current.nextClientSeq = seq;
    current.outbox = [...current.outbox, ...mutations];
    current.bootstrappedAccountId = userId;
    await saveStore(current);
  }

  const result = await runSyncUnlocked();
  return {
    ...result,
    pulledChanges: pulled.pulledChanges + result.pulledChanges,
    snapshot: pulled.snapshot || result.snapshot,
  };
}

export function initializeMobileLibrarySync(userId: string): Promise<SyncResult> {
  return enqueueExclusive(() => initializeUnlocked(userId));
}

export async function clearMobileLibrarySyncSession(): Promise<void> {
  const store = await loadStore();
  store.accountId = null;
  store.bootstrappedAccountId = null;
  store.cursor = "0";
  store.serverState = createEmptyState();
  store.outbox = [];
  store.lastSyncedAt = null;
  await saveStore(store);
}

export async function getMobileLibrarySyncAccountId(): Promise<string | null> {
  return (await loadStore()).accountId;
}

export function hasPendingMobileLibrarySyncChanges(): Promise<boolean> {
  return loadStore().then((store) => Boolean(store.accountId) && store.outbox.length > 0);
}

export async function getMobileMaterializedLibraryCounts(): Promise<{
  playlists: number;
  likes: number;
}> {
  const store = await loadStore();
  const state = materializeState(store.serverState, store.outbox);
  return {
    playlists: visiblePlaylists(state).length,
    likes: state.liked.filter((record) => record.liked).length,
  };
}

export async function getMobileSyncDebugStateForTests(): Promise<{
  store: PersistedMobileStore;
  materialized: LibraryState;
}> {
  const store = await loadStore();
  return {
    store: JSON.parse(JSON.stringify(store)) as PersistedMobileStore,
    materialized: materializeState(store.serverState, store.outbox),
  };
}
