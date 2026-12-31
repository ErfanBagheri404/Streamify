/**
 * Shared Streamify library sync core.
 *
 * This file is intentionally platform-neutral (no DOM, React Native, Supabase
 * or Node imports). It is copied verbatim into:
 *   - streamifyweb-player/client/app/lib/library-sync-core.ts
 *   - Streamify-Desktop/app/app/lib/library-sync-core.ts
 *   - Streamify/lib/library-sync-core.ts
 *
 * The server (Postgres sync_push/sync_pull) is authoritative. Clients keep a
 * confirmed server state plus a durable, ordered outbox of user mutations.
 * UI state is always materialize(serverState, outbox): optimistic locally,
 * convergent after server acknowledgement and cursor pull.
 */

export const LIBRARY_SYNC_CORE_VERSION = 1;

export type TrackRef = {
  id: string;
  source: string;
};

export type PlaylistPatch = {
  name?: string;
  description?: string;
};

export type LibraryEntry = {
  entryId: string;
  trackId: string;
  source: string;
  rank: number;
};

export type LibraryPlaylist = {
  playlistId: string;
  name: string;
  description: string;
  createdAtClient: number;
  updatedAt?: string | null;
  entries: LibraryEntry[];
};

export type LikedRecord = {
  trackId: string;
  source: string;
  liked: boolean;
  updatedAt?: string | null;
};

export type LibraryTombstones = {
  playlists: string[];
  entries: string[];
};

export type LibraryState = {
  playlists: LibraryPlaylist[];
  liked: LikedRecord[];
  tombstones: LibraryTombstones;
};

type MutationBase = {
  id: string;
  deviceId: string;
  clientSeq: number;
  createdAt: string;
};

export type PlaylistCreateMutation = MutationBase & {
  type: "playlist.create";
  playlistId: string;
  name: string;
  description: string;
  createdAtClient: number;
};

export type PlaylistPatchMutation = MutationBase & {
  type: "playlist.patch";
  playlistId: string;
  patch: PlaylistPatch;
};

export type PlaylistDeleteMutation = MutationBase & {
  type: "playlist.delete";
  playlistId: string;
};

export type EntryAddMutation = MutationBase & {
  type: "entry.add";
  playlistId: string;
  entryId: string;
  trackId: string;
  source: string;
  rank: number;
};

export type EntryMoveMutation = MutationBase & {
  type: "entry.move";
  playlistId: string;
  entryId: string;
  rank: number;
};

export type EntryRemoveMutation = MutationBase & {
  type: "entry.remove";
  playlistId: string;
  entryId: string;
};

export type LikedSetMutation = MutationBase & {
  type: "liked.set";
  trackId: string;
  source: string;
  liked: boolean;
};

export type SyncMutation =
  | PlaylistCreateMutation
  | PlaylistPatchMutation
  | PlaylistDeleteMutation
  | EntryAddMutation
  | EntryMoveMutation
  | EntryRemoveMutation
  | LikedSetMutation;

export type MutationType = SyncMutation["type"];

export type PushAck = {
  mutationId: string;
  applied: boolean;
  duplicate: boolean;
  reason: string | null;
  seq: string | null;
};

export type PushResponse = {
  results: PushAck[];
  cursor?: string | null;
};

export type ServerPlaylistEntry = {
  entryId: string;
  trackId: string;
  source: string;
  rank: number;
};

export type ServerPlaylist = {
  playlistId: string;
  name: string;
  description: string;
  createdAtClient: number;
  updatedAt?: string | null;
  entries: ServerPlaylistEntry[];
};

export type ServerLikedTrack = {
  trackId: string;
  source: string;
};

export type ServerChange = {
  seq: string;
  mutationId: string;
  mutation: SyncMutation;
};

export type GoneMarker = {
  entityType: "playlist" | "entry" | "liked";
  entityId: string;
  goneXid: string;
  goneBeforeSeq: string;
};

export type SyncPullResponse = {
  mode: "snapshot" | "delta";
  cursor: string;
  snapshotFloor?: string;
  hasMore: boolean;
  snapshot?: {
    playlists: ServerPlaylist[];
    liked: ServerLikedTrack[];
    tombstones?: {
      playlists?: string[];
      entries?: string[];
    };
  };
  changes?: ServerChange[];
  gone?: GoneMarker[];
  reset?: boolean;
};

export type SyncStore = {
  schemaVersion: number;
  deviceId: string;
  accountId: string | null;
  bootstrappedAccountId: string | null;
  cursor: string;
  nextClientSeq: number;
  serverState: LibraryState;
  outbox: SyncMutation[];
  lastSyncedAt?: string | null;
};

export type UiPlaylist = {
  id: string;
  name: string;
  description?: string;
  createdAt?: number | string;
  songs: Array<{ id: string; source?: string; [key: string]: unknown }>;
};

export type UiLibrary = {
  playlists: UiPlaylist[];
  likedSongs: Array<{ id: string; source?: string; [key: string]: unknown }>;
};

export type DiffOptions = {
  deviceId: string;
  clientSeq: () => number;
  now?: () => number;
  random?: () => number;
  /** When false, missing local items are not turned into removals (safe migration). */
  allowDeletes?: boolean;
  forceDeletePlaylistIds?: Iterable<string>;
  forceUnlikeKeys?: Iterable<string>;
};

export type SyncResult = {
  pushed: number;
  acked: number;
  pulledChanges: number;
  snapshot: boolean;
  cursor: string;
};

const RANK_STEP = 1_000_000;
const RANK_JITTER = 500;
const UUID_BYTE_LENGTH = 16;

function normalizeSource(source: unknown): string {
  const value = typeof source === "string" ? source.trim().toLowerCase() : "";
  return value || "unknown";
}

function normalizeTrackId(id: unknown): string {
  return id == null ? "" : String(id).trim();
}

export function trackKey(trackId: unknown, source: unknown): string {
  return `${normalizeSource(source)}:${normalizeTrackId(trackId)}`;
}

function trackRefKey(track: { id?: unknown; source?: unknown }): string {
  return trackKey(track.id, track.source);
}

function randomByte(random?: () => number): number {
  const value = random ? random() : Math.random();
  return Math.max(0, Math.min(255, Math.floor(value * 256)));
}

function randomBytes(length: number, random?: () => number): Uint8Array {
  const bytes = new Uint8Array(length);
  const cryptoObject =
    typeof globalThis !== "undefined"
      ? (globalThis as { crypto?: { getRandomValues?: (array: Uint8Array) => Uint8Array } }).crypto
      : undefined;
  if (!random && cryptoObject?.getRandomValues) {
    cryptoObject.getRandomValues(bytes);
    return bytes;
  }
  for (let index = 0; index < length; index += 1) {
    bytes[index] = randomByte(random);
  }
  return bytes;
}

/** RFC 9562 UUIDv7 generated at action time. */
export function uuidv7(options: { now?: number; random?: () => number } = {}): string {
  const now = Math.floor(options.now ?? Date.now());
  const bytes = randomBytes(UUID_BYTE_LENGTH, options.random);
  bytes[0] = Math.floor(now / 2 ** 40) & 0xff;
  bytes[1] = Math.floor(now / 2 ** 32) & 0xff;
  bytes[2] = Math.floor(now / 2 ** 24) & 0xff;
  bytes[3] = Math.floor(now / 2 ** 16) & 0xff;
  bytes[4] = Math.floor(now / 2 ** 8) & 0xff;
  bytes[5] = now & 0xff;
  bytes[6] = (bytes[6] & 0x0f) | 0x70;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function isUuidV7(value: unknown): boolean {
  return (
    typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
  );
}

export function freshRank(index: number, random: () => number = Math.random): number {
  const jitter = (random() - 0.5) * 2 * RANK_JITTER;
  return Math.max(1, (index + 1) * RANK_STEP + jitter);
}

export function rankBetween(
  previousRank: number | null | undefined,
  nextRank: number | null | undefined,
  random: () => number = Math.random,
): number {
  const hasPrevious = typeof previousRank === "number" && Number.isFinite(previousRank);
  const hasNext = typeof nextRank === "number" && Number.isFinite(nextRank);
  if (!hasPrevious && !hasNext) {
    return freshRank(0, random);
  }
  if (hasPrevious && !hasNext) {
    return (previousRank as number) + RANK_STEP + (random() - 0.5) * 2 * RANK_JITTER;
  }
  if (!hasPrevious && hasNext) {
    const upper = nextRank as number;
    if (upper <= 0) return upper - RANK_STEP;
    return Math.max(upper - RANK_STEP, 0) + (random() - 0.5) * 2 * (RANK_JITTER * 0.25);
  }
  const low = previousRank as number;
  const high = nextRank as number;
  const gap = high - low;
  if (!Number.isFinite(gap) || gap <= 1e-9) {
    return low + (Math.abs(low) > 1 ? low * 1e-6 : 1e-6);
  }
  // Stay inside the gap with a jittered point. The jitter makes simultaneous
  // inserts at the same slot overwhelmingly unlikely to collide; (rank,id)
  // still gives a total order when they do.
  const jitterWindow = Math.min(gap * 0.2, RANK_JITTER);
  return low + gap / 2 + (random() - 0.5) * 2 * jitterWindow;
}

export function createEmptyState(): LibraryState {
  return {
    playlists: [],
    liked: [],
    tombstones: { playlists: [], entries: [] },
  };
}

export function createInitialStore(deviceId?: string): SyncStore {
  return {
    schemaVersion: LIBRARY_SYNC_CORE_VERSION,
    deviceId: deviceId || uuidv7(),
    accountId: null,
    bootstrappedAccountId: null,
    cursor: "0",
    nextClientSeq: 1,
    serverState: createEmptyState(),
    outbox: [],
    lastSyncedAt: null,
  };
}

export function cloneState(state: LibraryState): LibraryState {
  return JSON.parse(JSON.stringify(state)) as LibraryState;
}

function ensureStateShape(state: Partial<LibraryState> | null | undefined): LibraryState {
  const empty = createEmptyState();
  if (!state || typeof state !== "object") return empty;
  return {
    playlists: Array.isArray(state.playlists) ? state.playlists : [],
    liked: Array.isArray(state.liked) ? state.liked : [],
    tombstones: {
      playlists: Array.isArray(state.tombstones?.playlists)
        ? state.tombstones!.playlists
        : [],
      entries: Array.isArray(state.tombstones?.entries)
        ? state.tombstones!.entries
        : [],
    },
  };
}

export function sortEntries(entries: LibraryEntry[]): LibraryEntry[] {
  return [...entries].sort((left, right) => {
    if (left.rank !== right.rank) return left.rank - right.rank;
    return left.entryId.localeCompare(right.entryId);
  });
}

function addTombstone(list: string[], value: string): void {
  if (value && !list.includes(value)) list.push(value);
}

function findPlaylist(state: LibraryState, playlistId: string): LibraryPlaylist | undefined {
  return state.playlists.find((playlist) => playlist.playlistId === playlistId);
}

/**
 * Apply one mutation to a state in place using the authoritative rules.
 * Returns false when the mutation is a delete-wins no-op (or invalid), so the
 * server can acknowledge it without appending a change-log row.
 */
export function applyMutationInPlace(state: LibraryState, mutation: SyncMutation): boolean {
  if (!mutation || typeof mutation !== "object") return false;
  switch (mutation.type) {
    case "playlist.create": {
      if (!mutation.playlistId) return false;
      if (state.tombstones.playlists.includes(mutation.playlistId)) return false;
      const existing = findPlaylist(state, mutation.playlistId);
      if (existing) {
        existing.name = mutation.name;
        existing.description = mutation.description;
        return true;
      }
      state.playlists.push({
        playlistId: mutation.playlistId,
        name: mutation.name,
        description: mutation.description,
        createdAtClient: Number.isFinite(mutation.createdAtClient)
          ? mutation.createdAtClient
          : Date.parse(mutation.createdAt) || Date.now(),
        updatedAt: mutation.createdAt,
        entries: [],
      });
      return true;
    }
    case "playlist.patch": {
      if (state.tombstones.playlists.includes(mutation.playlistId)) return false;
      const playlist = findPlaylist(state, mutation.playlistId);
      if (!playlist) return false;
      const patch = mutation.patch || {};
      if (typeof patch.name === "string") playlist.name = patch.name;
      if (typeof patch.description === "string") playlist.description = patch.description;
      playlist.updatedAt = mutation.createdAt;
      return true;
    }
    case "playlist.delete": {
      if (!mutation.playlistId) return false;
      addTombstone(state.tombstones.playlists, mutation.playlistId);
      state.playlists = state.playlists.filter(
        (playlist) => playlist.playlistId !== mutation.playlistId,
      );
      return true;
    }
    case "entry.add": {
      if (
        !mutation.playlistId ||
        !mutation.entryId ||
        state.tombstones.playlists.includes(mutation.playlistId) ||
        state.tombstones.entries.includes(mutation.entryId)
      ) {
        return false;
      }
      const playlist = findPlaylist(state, mutation.playlistId);
      if (!playlist) return false;
      if (playlist.entries.some((entry) => entry.entryId === mutation.entryId)) return false;
      playlist.entries.push({
        entryId: mutation.entryId,
        trackId: normalizeTrackId(mutation.trackId),
        source: normalizeSource(mutation.source),
        rank: Number.isFinite(mutation.rank) ? mutation.rank : freshRank(playlist.entries.length),
      });
      return true;
    }
    case "entry.move": {
      if (
        state.tombstones.playlists.includes(mutation.playlistId) ||
        state.tombstones.entries.includes(mutation.entryId)
      ) {
        return false;
      }
      const playlist = findPlaylist(state, mutation.playlistId);
      if (!playlist) return false;
      const entry = playlist.entries.find((item) => item.entryId === mutation.entryId);
      if (!entry) return false;
      if (!Number.isFinite(mutation.rank)) return false;
      entry.rank = mutation.rank;
      return true;
    }
    case "entry.remove": {
      if (!mutation.entryId) return false;
      addTombstone(state.tombstones.entries, mutation.entryId);
      const playlist = findPlaylist(state, mutation.playlistId);
      if (playlist) {
        playlist.entries = playlist.entries.filter((entry) => entry.entryId !== mutation.entryId);
      }
      return true;
    }
    case "liked.set": {
      const trackId = normalizeTrackId(mutation.trackId);
      if (!trackId) return false;
      const source = normalizeSource(mutation.source);
      const existing = state.liked.find(
        (record) => trackKey(record.trackId, record.source) === trackKey(trackId, source),
      );
      if (existing) {
        existing.liked = Boolean(mutation.liked);
        existing.updatedAt = mutation.createdAt;
      } else {
        state.liked.push({
          trackId,
          source,
          liked: Boolean(mutation.liked),
          updatedAt: mutation.createdAt,
        });
      }
      return true;
    }
    default:
      return false;
  }
}

export function materializeState(serverState: LibraryState, outbox: SyncMutation[]): LibraryState {
  const state = cloneState(ensureStateShape(serverState));
  for (const mutation of outbox) {
    applyMutationInPlace(state, mutation);
  }
  return state;
}

export function visiblePlaylists(state: LibraryState): LibraryPlaylist[] {
  return state.playlists
    .filter((playlist) => !state.tombstones.playlists.includes(playlist.playlistId))
    .map((playlist) => ({
      ...playlist,
      entries: sortEntries(
        playlist.entries.filter(
          (entry) => !state.tombstones.entries.includes(entry.entryId),
        ),
      ),
    }));
}

export function likedTrackRefs(state: LibraryState): TrackRef[] {
  return state.liked
    .filter((record) => record.liked)
    .map((record) => ({ id: record.trackId, source: record.source }));
}

export function uiFromState(state: LibraryState): UiLibrary {
  return {
    playlists: visiblePlaylists(state).map((playlist) => ({
      id: playlist.playlistId,
      name: playlist.name,
      description: playlist.description,
      createdAt: playlist.createdAtClient,
      songs: playlist.entries.map((entry) => ({ id: entry.trackId, source: entry.source })),
    })),
    likedSongs: likedTrackRefs(state).map((ref) => ({ id: ref.id, source: ref.source })),
  };
}

export function stateFromSnapshot(snapshot: NonNullable<SyncPullResponse["snapshot"]>): LibraryState {
  const state = createEmptyState();
  const tombstonePlaylists = snapshot.tombstones?.playlists ?? [];
  const tombstoneEntries = snapshot.tombstones?.entries ?? [];
  state.tombstones.playlists = Array.from(new Set(tombstonePlaylists));
  state.tombstones.entries = Array.from(new Set(tombstoneEntries));
  for (const playlist of snapshot.playlists ?? []) {
    if (!playlist?.playlistId || state.tombstones.playlists.includes(playlist.playlistId)) {
      continue;
    }
    state.playlists.push({
      playlistId: playlist.playlistId,
      name: playlist.name || "",
      description: playlist.description || "",
      createdAtClient: Number.isFinite(playlist.createdAtClient)
        ? playlist.createdAtClient
        : 0,
      updatedAt: playlist.updatedAt ?? null,
      entries: (playlist.entries ?? [])
        .filter(
          (entry) =>
            entry?.entryId &&
            !state.tombstones.entries.includes(entry.entryId),
        )
        .map((entry) => ({
          entryId: entry.entryId,
          trackId: normalizeTrackId(entry.trackId),
          source: normalizeSource(entry.source),
          rank: Number.isFinite(entry.rank) ? entry.rank : 0,
        })),
    });
  }
  for (const liked of snapshot.liked ?? []) {
    if (!liked?.trackId) continue;
    state.liked.push({
      trackId: normalizeTrackId(liked.trackId),
      source: normalizeSource(liked.source),
      liked: true,
    });
  }
  return state;
}

function compareSeq(leftValue: string, rightValue: string): number {
  const left = String(leftValue ?? "0").replace(/^0+(?=\d)/, "") || "0";
  const right = String(rightValue ?? "0").replace(/^0+(?=\d)/, "") || "0";
  if (left.length !== right.length) return left.length - right.length;
  return left < right ? -1 : left > right ? 1 : 0;
}

export function applyServerChanges(state: LibraryState, changes: ServerChange[]): LibraryState {
  const next = cloneState(ensureStateShape(state));
  const ordered = [...changes].sort((a, b) => compareSeq(a.seq, b.seq));
  for (const change of ordered) {
    if (change?.mutation) {
      applyMutationInPlace(next, change.mutation);
    }
  }
  return next;
}

function toMillis(value: unknown, fallback: number): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function makeBase(options: DiffOptions, nowMs: number, random: () => number): MutationBase {
  const createdAt = new Date(nowMs).toISOString();
  return {
    id: uuidv7({ now: nowMs, random }),
    deviceId: options.deviceId,
    clientSeq: options.clientSeq(),
    createdAt,
  };
}

function normalizeUiSong(song: { id?: unknown; source?: unknown }): TrackRef | null {
  const id = normalizeTrackId(song?.id);
  if (!id) return null;
  return { id, source: normalizeSource(song?.source) };
}

/**
 * Convert a UI-level change into idempotent per-operation mutations.
 * Playlist song identity is matched by (trackId, source) to retain entry rows;
 * reorders emit entry.move mutations; only changed fields are patched.
 */
export function diffUiChangeToMutations(
  previousUi: UiLibrary,
  nextUi: UiLibrary,
  currentState: LibraryState,
  options: DiffOptions,
): SyncMutation[] {
  const random = options.random || Math.random;
  const now = options.now || Date.now;
  const mutations: SyncMutation[] = [];
  const allowDeletes = options.allowDeletes !== false;
  const forceDeletePlaylistIds = new Set(options.forceDeletePlaylistIds || []);
  const forceUnlikeKeys = new Set(options.forceUnlikeKeys || []);
  const state = cloneState(ensureStateShape(currentState));

  const visible = visiblePlaylists(state);
  const prevById = new Map<string, UiPlaylist>();
  for (const playlist of previousUi.playlists || []) {
    if (playlist?.id) prevById.set(String(playlist.id), playlist);
  }
  const nextPlaylistIds = new Set<string>();
  const nextPlaylists = [...(nextUi.playlists || [])];
  for (const rawPlaylist of nextPlaylists) {
    if (rawPlaylist?.id) nextPlaylistIds.add(String(rawPlaylist.id));
  }

  // First handle playlist creates/patches, then entry diffs, then deletes.
  for (const rawPlaylist of nextPlaylists) {
    const playlistId = rawPlaylist?.id ? String(rawPlaylist.id) : "";
    if (!playlistId) continue;
    const nextName = String(rawPlaylist.name ?? "").trim();
    const nextDescription = String(rawPlaylist.description ?? "").trim();
    const previous = prevById.get(playlistId);
    const serverPlaylist = visible.find((playlist) => playlist.playlistId === playlistId);

    if (!previous && !serverPlaylist) {
      const nowMs = now();
      mutations.push({
        ...makeBase(options, nowMs, random),
        type: "playlist.create",
        playlistId,
        name: nextName,
        description: nextDescription,
        createdAtClient: toMillis(rawPlaylist.createdAt, nowMs),
      });
      continue;
    }

    if (serverPlaylist) {
      const baseline = previous || {
        id: serverPlaylist.playlistId,
        name: serverPlaylist.name,
        description: serverPlaylist.description,
        songs: [],
      };
      const patch: PlaylistPatch = {};
      if (nextName !== String(baseline.name ?? "").trim()) patch.name = nextName;
      if (nextDescription !== String(baseline.description ?? "").trim()) {
        patch.description = nextDescription;
      }
      if (Object.keys(patch).length > 0) {
        const nowMs = now();
        mutations.push({
          ...makeBase(options, nowMs, random),
          type: "playlist.patch",
          playlistId,
          patch,
        });
      }
    }
  }

  for (const rawPlaylist of nextPlaylists) {
    const playlistId = rawPlaylist?.id ? String(rawPlaylist.id) : "";
    if (!playlistId) continue;
    const nextSongs = (rawPlaylist.songs || [])
      .map((song) => normalizeUiSong(song))
      .filter((song): song is TrackRef => Boolean(song));
    const previous = prevById.get(playlistId);
    const serverPlaylist = visible.find((playlist) => playlist.playlistId === playlistId);

    if (!serverPlaylist) {
      // Newly created playlist (or a playlist that exists only as pending
      // create in currentState's materialized state? currentState includes
      // outbox, so it is already visible there).
      let lastRank: number | null = null;
      let newIndex = 0;
      for (const song of nextSongs) {
        const nowMs = now();
        const rank = rankBetween(lastRank, null, random);
        lastRank = rank;
        mutations.push({
          ...makeBase(options, nowMs, random),
          type: "entry.add",
          playlistId,
          entryId: uuidv7({ now: nowMs, random }),
          trackId: song.id,
          source: song.source,
          rank,
        });
        newIndex += 1;
      }
      void newIndex;
      continue;
    }

    const existingEntries = sortEntries(serverPlaylist.entries);
    const entriesByKey = new Map<string, LibraryEntry[]>();
    for (const entry of existingEntries) {
      const key = trackKey(entry.trackId, entry.source);
      const bucket = entriesByKey.get(key) || [];
      bucket.push(entry);
      entriesByKey.set(key, bucket);
    }

    type Desired = {
      entryId: string;
      trackId: string;
      source: string;
      rank: number | null;
      isNew: boolean;
    };
    const desired: Desired[] = [];
    const matchedEntryIds = new Set<string>();
    for (const song of nextSongs) {
      const key = trackKey(song.id, song.source);
      const bucket = entriesByKey.get(key);
      const existing = bucket && bucket.length > 0 ? bucket.shift() : undefined;
      if (existing) {
        matchedEntryIds.add(existing.entryId);
        desired.push({
          entryId: existing.entryId,
          trackId: song.id,
          source: song.source,
          rank: existing.rank,
          isNew: false,
        });
      } else {
        desired.push({
          entryId: "",
          trackId: song.id,
          source: song.source,
          rank: null,
          isNew: true,
        });
      }
    }

    const removedEntries = existingEntries.filter(
      (entry) => !matchedEntryIds.has(entry.entryId),
    );
    if (allowDeletes) {
      for (const entry of removedEntries) {
        const nowMs = now();
        mutations.push({
          ...makeBase(options, nowMs, random),
          type: "entry.remove",
          playlistId,
          entryId: entry.entryId,
        });
      }
    }

    const keptPreviousOrder = existingEntries
      .filter((entry) => matchedEntryIds.has(entry.entryId))
      .map((entry) => entry.entryId);
    const desiredExistingOrder = desired
      .filter((item) => !item.isNew)
      .map((item) => item.entryId);
    const orderChanged =
      keptPreviousOrder.length === desiredExistingOrder.length &&
      keptPreviousOrder.some((entryId, index) => entryId !== desiredExistingOrder[index]);

    for (const item of desired) {
      if (item.isNew) {
        const nowMs = now();
        item.entryId = uuidv7({ now: nowMs, random });
      }
    }

    if (orderChanged) {
      desired.forEach((item, index) => {
        const rank = freshRank(index, random);
        const nowMs = now();
        if (item.isNew) {
          mutations.push({
            ...makeBase(options, nowMs, random),
            type: "entry.add",
            playlistId,
            entryId: item.entryId,
            trackId: item.trackId,
            source: item.source,
            rank,
          });
        } else {
          mutations.push({
            ...makeBase(options, nowMs, random),
            type: "entry.move",
            playlistId,
            entryId: item.entryId,
            rank,
          });
        }
      });
    } else {
      let previousRank: number | null = null;
      for (let index = 0; index < desired.length; index += 1) {
        const item = desired[index];
        if (!item.isNew) {
          previousRank = item.rank;
          continue;
        }
        let nextExistingRank: number | null = null;
        for (let lookahead = index + 1; lookahead < desired.length; lookahead += 1) {
          const candidate = desired[lookahead];
          if (!candidate.isNew && candidate.rank != null) {
            nextExistingRank = candidate.rank;
            break;
          }
        }
        const rank = rankBetween(previousRank, nextExistingRank, random);
        const nowMs = now();
        mutations.push({
          ...makeBase(options, nowMs, random),
          type: "entry.add",
          playlistId,
          entryId: item.entryId,
          trackId: item.trackId,
          source: item.source,
          rank,
        });
        previousRank = rank;
      }
    }
  }

  for (const playlist of visible) {
    if (nextPlaylistIds.has(playlist.playlistId)) continue;
    if (!previousByIdHas(previousUi, playlist.playlistId)) continue;
    if (allowDeletes || forceDeletePlaylistIds.has(playlist.playlistId)) {
      const nowMs = now();
      mutations.push({
        ...makeBase(options, nowMs, random),
        type: "playlist.delete",
        playlistId: playlist.playlistId,
      });
    }
  }

  const prevLikedKeys = new Set<string>();
  for (const song of previousUi.likedSongs || []) {
    const ref = normalizeUiSong(song);
    if (ref) prevLikedKeys.add(trackKey(ref.id, ref.source));
  }
  const nextLikedByKey = new Map<string, TrackRef>();
  for (const song of nextUi.likedSongs || []) {
    const ref = normalizeUiSong(song);
    if (ref) nextLikedByKey.set(trackKey(ref.id, ref.source), ref);
  }
  for (const [key, ref] of nextLikedByKey) {
    if (!prevLikedKeys.has(key)) {
      const nowMs = now();
      mutations.push({
        ...makeBase(options, nowMs, random),
        type: "liked.set",
        trackId: ref.id,
        source: ref.source,
        liked: true,
      });
    }
  }
  for (const key of prevLikedKeys) {
    if (nextLikedByKey.has(key)) continue;
    if (!allowDeletes && !forceUnlikeKeys.has(key)) continue;
    const [sourcePart, ...idParts] = key.split(":");
    const id = idParts.join(":");
    const nowMs = now();
    mutations.push({
      ...makeBase(options, nowMs, random),
      type: "liked.set",
      trackId: id,
      source: sourcePart,
      liked: false,
    });
  }

  return mutations;
}

function previousByIdHas(ui: UiLibrary, playlistId: string): boolean {
  return (ui.playlists || []).some((playlist) => String(playlist?.id ?? "") === playlistId);
}

export function parseCursorNumber(cursor: string | number | null | undefined): number {
  const parsed = Number(cursor ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function applySyncPull(
  store: SyncStore,
  response: SyncPullResponse,
): { store: SyncStore; appliedChanges: number; snapshot: boolean } {
  const next: SyncStore = {
    ...store,
    serverState: cloneState(ensureStateShape(store.serverState)),
    outbox: [...store.outbox],
  };
  let appliedChanges = 0;
  let snapshot = false;
  if (response.mode === "snapshot" || response.snapshot) {
    if (response.snapshot) {
      next.serverState = stateFromSnapshot(response.snapshot);
      snapshot = true;
      appliedChanges = next.serverState.playlists.length;
    }
  } else if (Array.isArray(response.changes)) {
    next.serverState = applyServerChanges(next.serverState, response.changes);
    appliedChanges = response.changes.length;
  }
  if (response.gone?.length) {
    for (const marker of response.gone) {
      if (marker.entityType === "playlist") {
        addTombstone(next.serverState.tombstones.playlists, marker.entityId);
        next.serverState.playlists = next.serverState.playlists.filter(
          (playlist) => playlist.playlistId !== marker.entityId,
        );
      } else if (marker.entityType === "entry") {
        addTombstone(next.serverState.tombstones.entries, marker.entityId);
      }
    }
  }
  next.cursor = String(response.cursor ?? next.cursor);
  next.lastSyncedAt = new Date().toISOString();
  return { store: next, appliedChanges, snapshot };
}

export function acknowledgeOutbox(
  store: SyncStore,
  acks: PushAck[],
): SyncStore {
  const ackedIds = new Set(
    acks.filter((ack) => ack && ack.mutationId).map((ack) => ack.mutationId),
  );
  if (ackedIds.size === 0) return store;
  return {
    ...store,
    outbox: store.outbox.filter((mutation) => !ackedIds.has(mutation.id)),
  };
}

export function normalizeStore(raw: unknown, fallbackDeviceId?: string): SyncStore {
  const base = createInitialStore(fallbackDeviceId);
  if (!raw || typeof raw !== "object") return base;
  const candidate = raw as Partial<SyncStore>;
  return {
    schemaVersion: LIBRARY_SYNC_CORE_VERSION,
    deviceId:
      typeof candidate.deviceId === "string" && candidate.deviceId
        ? candidate.deviceId
        : base.deviceId,
    accountId:
      typeof candidate.accountId === "string" && candidate.accountId
        ? candidate.accountId
        : null,
    bootstrappedAccountId:
      typeof candidate.bootstrappedAccountId === "string"
        ? candidate.bootstrappedAccountId
        : null,
    cursor: typeof candidate.cursor === "string" ? candidate.cursor : String(candidate.cursor ?? "0"),
    nextClientSeq:
      typeof candidate.nextClientSeq === "number" && Number.isFinite(candidate.nextClientSeq)
        ? candidate.nextClientSeq
        : 1,
    serverState: ensureStateShape(candidate.serverState),
    outbox: Array.isArray(candidate.outbox) ? candidate.outbox : [],
    lastSyncedAt: typeof candidate.lastSyncedAt === "string" ? candidate.lastSyncedAt : null,
  };
}

export function snapshotFromState(state: LibraryState): NonNullable<SyncPullResponse["snapshot"]> {
  return {
    playlists: visiblePlaylists(state).map((playlist) => ({
      playlistId: playlist.playlistId,
      name: playlist.name,
      description: playlist.description,
      createdAtClient: playlist.createdAtClient,
      updatedAt: playlist.updatedAt ?? null,
      entries: playlist.entries.map((entry) => ({
        entryId: entry.entryId,
        trackId: entry.trackId,
        source: entry.source,
        rank: entry.rank,
      })),
    })),
    liked: likedTrackRefs(state).map((ref) => ({ trackId: ref.id, source: ref.source })),
    tombstones: {
      playlists: [...state.tombstones.playlists],
      entries: [...state.tombstones.entries],
    },
  };
}
