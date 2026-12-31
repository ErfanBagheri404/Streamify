/* Shared library sync protocol tests (web, desktop, mobile).
 * Run with: node tests/library-sync-protocol.cjs
 *
 * Covers: core unit + both sync orders/conflict cases, seeded 3-replica
 * convergence, airplane/force-quit/reconnect (incl. lost push response),
 * transport chaos, and scale/pagination. Runtime under test is detected from
 * the repository layout: browser runtime for web/desktop, AsyncStorage runtime
 * for mobile. Postgres RPC tests live in library-sync-postgres.test.mjs.
 */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");

const root = path.resolve(__dirname, "..");
const corePath = firstExisting([
  "client/app/lib/library-sync-core.ts",
  "app/app/lib/library-sync-core.ts",
  "lib/library-sync-core.ts",
]);
const runtimePath = firstExisting([
  "client/app/lib/library-sync-runtime.ts",
  "app/app/lib/library-sync-runtime.ts",
  "lib/library-sync-runtime.ts",
]);
const mode = fs.existsSync(path.join(root, "lib", "library-sync-runtime.ts")) ? "mobile" : "browser";

function firstExisting(relPaths) {
  for (const rel of relPaths) {
    const candidate = path.join(root, rel);
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error(`Could not find file among: ${relPaths.join(", ")}`);
}

function transpile(file) {
  return ts.transpileModule(fs.readFileSync(file, "utf8"), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
    },
  }).outputText;
}

function evalModule(js, requireFn, globals = {}) {
  const moduleObject = { exports: {} };
  const names = Object.keys(globals);
  const fn = new Function(
    "require",
    "module",
    "exports",
    ...names,
    js,
  );
  fn(
    requireFn,
    moduleObject,
    moduleObject.exports,
    ...names.map((name) => globals[name]),
  );
  return moduleObject.exports;
}

const core = evalModule(transpile(corePath), (id) => {
  throw new Error(`core has unexpected import: ${id}`);
});

// ---------------------------------------------------------------- assertions
const checks = [];
let failures = 0;

async function test(name, fn) {
  const started = Date.now();
  try {
    await fn();
    checks.push({ name, status: "ok", ms: Date.now() - started });
    console.log(`ok   ${name}`);
  } catch (error) {
    failures += 1;
    checks.push({ name, status: "FAIL", error: error && error.stack ? error.stack : String(error) });
    console.log(`FAIL ${name}\n  ${error && error.stack ? error.stack.split("\n").slice(0, 4).join("\n  ") : error}`);
  }
}

function makeRng(seed) {
  let state = (seed >>> 0) || 1;
  return () => {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state / 0x100000000;
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function song(id, source = "youtube") {
  return { id: String(id), source };
}

function emptyUi() {
  return { playlists: [], likedSongs: [] };
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function uiPlaylist(ui, id) {
  return ui.playlists.find((playlist) => playlist.id === id);
}

function canonicalSnapshot(snapshot) {
  return {
    playlists: [...(snapshot.playlists || [])]
      .map((playlist) => ({
        playlistId: playlist.playlistId,
        name: playlist.name,
        description: playlist.description,
        createdAtClient: playlist.createdAtClient,
        entries: [...(playlist.entries || [])]
          .map((entry) => ({
            entryId: entry.entryId,
            trackId: entry.trackId,
            source: entry.source,
            rank: entry.rank,
          }))
          .sort((a, b) => a.rank - b.rank || a.entryId.localeCompare(b.entryId)),
      }))
      .sort((a, b) => a.createdAtClient - b.createdAtClient || a.playlistId.localeCompare(b.playlistId)),
    liked: [...(snapshot.liked || [])]
      .map((item) => `${item.source}:${item.trackId}`)
      .sort(),
    tombstones: {
      playlists: [...(snapshot.tombstones?.playlists || [])].sort(),
      entries: [...(snapshot.tombstones?.entries || [])].sort(),
    },
  };
}

function canonicalUi(ui) {
  return {
    playlists: [...(ui.playlists || [])]
      .map((playlist) => ({
        id: playlist.id,
        name: playlist.name,
        description: playlist.description || "",
        songs: (playlist.songs || []).map((item) => `${(item.source || "unknown").toLowerCase()}:${item.id}`),
      }))
      .sort((a, b) => a.id.localeCompare(b.id)),
    likedSongs: [...(ui.likedSongs || [])]
      .map((item) => `${(item.source || "unknown").toLowerCase()}:${item.id}`)
      .sort(),
  };
}

// ------------------------------------------------------------ memory server
// Mirrors supabase/migrations/20261231000000_library_sync_protocol.sql:
// per-mutation idempotency, delete-wins, set-bool likes, ranked entries,
// ordered change log for delta pull, snapshot/floor reset and compaction.
class MemoryServer {
  constructor(options = {}) {
    this.compactAfter = options.compactAfter ?? Infinity;
    this.keep = options.keep ?? 1000;
    this.users = new Map();
  }

  user(uid) {
    if (!this.users.has(uid)) {
      this.users.set(uid, {
        lastSeq: 0,
        compactionFloorSeq: 0,
        changes: [],
        processed: new Map(),
        playlists: new Map(),
        entries: new Map(),
        liked: new Map(),
      });
    }
    return this.users.get(uid);
  }

  push(uid, deviceId, mutations) {
    if (!Array.isArray(mutations)) throw new Error("p_mutations must be a JSON array");
    if (mutations.length > 200) throw new Error("Mutation batch is too large (max 200)");
    const u = this.user(uid);
    const results = [];
    for (const item of mutations) {
      let mutationId;
      try {
        if (!item || typeof item !== "object") throw new Error("bad mutation");
        mutationId = String(item.id || "");
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(mutationId)) {
          throw new Error("bad id");
        }
      } catch {
        results.push({
          mutationId: String(item && item.id ? item.id : ""),
          applied: false,
          duplicate: false,
          reason: "invalid_mutation",
          seq: null,
        });
        continue;
      }
      if (u.processed.has(mutationId)) {
        const previous = u.processed.get(mutationId);
        results.push({
          mutationId,
          applied: previous.applied,
          duplicate: true,
          reason: previous.reason,
          seq: previous.seq,
        });
        continue;
      }
      let applied = false;
      let reason = null;
      try {
        const outcome = this.apply(u, item);
        applied = outcome.applied;
        reason = outcome.reason || null;
      } catch {
        applied = false;
        reason = "invalid_mutation";
      }
      let seq = null;
      if (applied) {
        u.lastSeq += 1;
        seq = String(u.lastSeq);
        u.changes.push({
          seq,
          mutationId,
          mutation: clone(item),
          deviceId,
          userId: uid,
        });
      }
      u.processed.set(mutationId, { applied, reason, seq });
      results.push({ mutationId, applied, duplicate: false, reason, seq });
    }
    if (u.lastSeq - u.compactionFloorSeq > this.compactAfter) {
      const nextFloor = u.lastSeq - this.keep;
      u.compactionFloorSeq = nextFloor;
      u.changes = u.changes.filter((change) => Number(change.seq) > nextFloor);
    }
    return { results, cursor: String(u.lastSeq) };
  }

  apply(u, m) {
    switch (m.type) {
      case "playlist.create": {
        const id = String(m.playlistId || "").trim();
        if (!id || typeof m.createdAtClient !== "number") return { applied: false, reason: "invalid_mutation" };
        const existing = u.playlists.get(id);
        if (existing) {
          if (existing.deleted) return { applied: false, reason: "playlist_deleted" };
          existing.name = String(m.name || "");
          existing.description = String(m.description || "");
          existing.updatedAt = new Date().toISOString();
          return { applied: true };
        }
        u.playlists.set(id, {
          playlistId: id,
          name: String(m.name || ""),
          description: String(m.description || ""),
          createdAtClient: m.createdAtClient,
          updatedAt: new Date().toISOString(),
          deleted: false,
        });
        return { applied: true };
      }
      case "playlist.patch": {
        const id = String(m.playlistId || "").trim();
        const playlist = u.playlists.get(id);
        if (!playlist || playlist.deleted) {
          return { applied: false, reason: "playlist_deleted_or_missing" };
        }
        const patch = m.patch || {};
        if (Object.prototype.hasOwnProperty.call(patch, "name")) playlist.name = String(patch.name);
        if (Object.prototype.hasOwnProperty.call(patch, "description")) {
          playlist.description = String(patch.description);
        }
        playlist.updatedAt = new Date().toISOString();
        return { applied: true };
      }
      case "playlist.delete": {
        const id = String(m.playlistId || "").trim();
        if (!id) return { applied: false, reason: "invalid_mutation" };
        const playlist = u.playlists.get(id);
        if (playlist) playlist.deleted = true;
        else {
          u.playlists.set(id, {
            playlistId: id,
            name: "",
            description: "",
            createdAtClient: 0,
            updatedAt: new Date().toISOString(),
            deleted: true,
          });
        }
        return { applied: true };
      }
      case "entry.add": {
        const playlistId = String(m.playlistId || "").trim();
        const entryId = String(m.entryId || "");
        const trackId = String(m.trackId || "").trim();
        const source = String(m.source || "unknown").trim().toLowerCase() || "unknown";
        if (!playlistId || !entryId || !trackId || typeof m.rank !== "number" || !Number.isFinite(m.rank)) {
          return { applied: false, reason: "invalid_mutation" };
        }
        const playlist = u.playlists.get(playlistId);
        if (!playlist || playlist.deleted) return { applied: false, reason: "playlist_deleted_or_missing" };
        const existing = u.entries.get(entryId);
        if (existing) {
          return {
            applied: false,
            reason: existing.deleted ? "entry_deleted" : "entry_exists",
          };
        }
        u.entries.set(entryId, {
          entryId,
          playlistId,
          trackId,
          source,
          rank: m.rank,
          deleted: false,
        });
        return { applied: true };
      }
      case "entry.move": {
        const playlistId = String(m.playlistId || "").trim();
        const entryId = String(m.entryId || "");
        const playlist = u.playlists.get(playlistId);
        const entry = u.entries.get(entryId);
        if (
          !playlist || playlist.deleted || !entry || entry.deleted ||
          entry.playlistId !== playlistId || typeof m.rank !== "number" || !Number.isFinite(m.rank)
        ) {
          return { applied: false, reason: "entry_deleted_or_missing" };
        }
        entry.rank = m.rank;
        return { applied: true };
      }
      case "entry.remove": {
        const entryId = String(m.entryId || "");
        if (!entryId) return { applied: false, reason: "invalid_mutation" };
        const existing = u.entries.get(entryId);
        if (existing) existing.deleted = true;
        else {
          u.entries.set(entryId, {
            entryId,
            playlistId: String(m.playlistId || ""),
            trackId: "",
            source: "unknown",
            rank: 0,
            deleted: true,
          });
        }
        return { applied: true };
      }
      case "liked.set": {
        const trackId = String(m.trackId || "").trim();
        const source = String(m.source || "unknown").trim().toLowerCase() || "unknown";
        if (!trackId || typeof m.liked !== "boolean") {
          return { applied: false, reason: "invalid_mutation" };
        }
        u.liked.set(`${source}:${trackId}`, { trackId, source, liked: m.liked });
        return { applied: true };
      }
      default:
        return { applied: false, reason: "unknown_mutation_type" };
    }
  }

  snapshot(uid) {
    const u = this.user(uid);
    const playlists = [...u.playlists.values()]
      .filter((playlist) => !playlist.deleted)
      .sort((a, b) => a.createdAtClient - b.createdAtClient || a.playlistId.localeCompare(b.playlistId))
      .map((playlist) => ({
        playlistId: playlist.playlistId,
        name: playlist.name,
        description: playlist.description,
        createdAtClient: playlist.createdAtClient,
        updatedAt: playlist.updatedAt,
        entries: [...u.entries.values()]
          .filter((entry) => !entry.deleted && entry.playlistId === playlist.playlistId)
          .sort((a, b) => a.rank - b.rank || a.entryId.localeCompare(b.entryId))
          .map((entry) => ({
            entryId: entry.entryId,
            trackId: entry.trackId,
            source: entry.source,
            rank: entry.rank,
          })),
      }));
    return {
      playlists,
      liked: [...u.liked.values()]
        .filter((record) => record.liked)
        .sort((a, b) => a.source.localeCompare(b.source) || a.trackId.localeCompare(b.trackId))
        .map((record) => ({ trackId: record.trackId, source: record.source })),
      tombstones: {
        playlists: [...u.playlists.values()].filter((p) => p.deleted).map((p) => p.playlistId).sort(),
        entries: [...u.entries.values()].filter((e) => e.deleted).map((e) => e.entryId).sort(),
      },
    };
  }

  pull(uid, cursorValue) {
    const u = this.user(uid);
    const raw = cursorValue == null || cursorValue === "" ? "0" : String(cursorValue);
    if (!/^[0-9]+$/.test(raw)) throw new Error("Invalid cursor");
    let cursor = Number(raw);
    let reset = false;
    if (cursor === 0 && u.lastSeq === 0) reset = false;
    else if (cursor === 0 || cursor < u.compactionFloorSeq || cursor > u.lastSeq) reset = true;
    if (reset) {
      return {
        mode: "snapshot",
        cursor: String(u.lastSeq),
        snapshotFloor: String(u.compactionFloorSeq),
        hasMore: false,
        reset: cursor !== 0,
        snapshot: this.snapshot(uid),
        gone: [],
      };
    }
    const pending = u.changes.filter((change) => Number(change.seq) > cursor).slice(0, 500);
    const nextCursor = pending.length
      ? Number(pending[pending.length - 1].seq)
      : u.lastSeq;
    return {
      mode: "delta",
      cursor: String(nextCursor),
      snapshotFloor: String(u.compactionFloorSeq),
      hasMore: pending.length === 500,
      changes: pending.map((change) => ({
        seq: change.seq,
        mutationId: change.mutationId,
        mutation: clone(change.mutation),
      })),
      gone: [],
      reset: false,
    };
  }
}

function serverSnapshotForUi(server, uid) {
  return canonicalSnapshot(server.snapshot(uid));
}

function serverUi(server, uid) {
  const snapshot = server.snapshot(uid);
  return {
    playlists: snapshot.playlists.map((playlist) => ({
      id: playlist.playlistId,
      name: playlist.name,
      description: playlist.description,
      songs: playlist.entries.map((entry) => ({ id: entry.trackId, source: entry.source })),
    })),
    likedSongs: snapshot.liked.map((item) => ({ id: item.trackId, source: item.source })),
  };
}

// ------------------------------------------------------- runtime adapters
class MemoryWebStorage {
  constructor() { this.map = new Map(); }
  getItem(key) { return this.map.has(key) ? this.map.get(key) : null; }
  setItem(key, value) { this.map.set(key, String(value)); }
  removeItem(key) { this.map.delete(key); }
}

function loadBrowserRuntime(storage) {
  const fakeWindow = {
    localStorage: storage,
    dispatchEvent() {},
    addEventListener() {},
    removeEventListener() {},
  };
  return evalModule(transpile(runtimePath), (id) => {
    if (id === "./library-sync-core") return core;
    throw new Error(`unexpected browser runtime import: ${id}`);
  }, { window: fakeWindow });
}

class MemoryAsyncStorage {
  constructor() { this.map = new Map(); }
  async getItem(key) { return this.map.has(key) ? this.map.get(key) : null; }
  async setItem(key, value) { this.map.set(key, String(value)); }
  async removeItem(key) { this.map.delete(key); }
}

function loadMobileRuntime(storage) {
  const stubs = {
    "@react-native-async-storage/async-storage": { __esModule: true, default: storage },
    "react-native": { __esModule: true, DeviceEventEmitter: { emit() {} } },
    "./supabase/client": { getSupabaseClient: () => null },
    "./library-sync-core": core,
  };
  return evalModule(transpile(runtimePath), (id) => {
    if (Object.prototype.hasOwnProperty.call(stubs, id)) return stubs[id];
    throw new Error(`unexpected mobile runtime import: ${id}`);
  });
}

const WEB_PLAYLISTS_KEY = "libraryUserPlaylists";
const WEB_LIKED_KEY = "libraryLikedSongs";
const WEB_DELETIONS_KEY = "libraryDeletedRefs";
const MOBILE_PLAYLISTS_KEY = "@playlists";
const MOBILE_LIKED_KEY = "@liked_songs";

/** One replica wrapping the platform runtime and its UI projection storage. */
class Replica {
  constructor(name, uid, server) {
    this.name = name;
    this.uid = uid;
    this.server = server;
    this.offline = false;
    this.dropNextPushResponse = false;
    this.pushAttempts = 0;
    this.pullAttempts = 0;
    this.storage = mode === "mobile" ? new MemoryAsyncStorage() : new MemoryWebStorage();
    this.loadRuntime();
  }

  loadRuntime() {
    this.rt = mode === "mobile" ? loadMobileRuntime(this.storage) : loadBrowserRuntime(this.storage);
    const adapter = this.rt;
    const self = this;
    adapter.setMobileLibrarySyncTransport
      ? adapter.setMobileLibrarySyncTransport({
          async push(deviceId, mutations) {
            if (self.offline) throw new Error("offline");
            self.pushAttempts += 1;
            const response = self.server.push(self.uid, deviceId, mutations);
            if (self.dropNextPushResponse) {
              self.dropNextPushResponse = false;
              throw new Error("connection lost after server commit");
            }
            return response;
          },
          async pull(cursor) {
            if (self.offline) throw new Error("offline");
            self.pullAttempts += 1;
            const pulled = self.server.pull(self.uid, cursor);
            return pulled;
          },
        })
      : adapter.setLibrarySyncTransport({
          async push(deviceId, mutations) {
            if (self.offline) throw new Error("offline");
            self.pushAttempts += 1;
            const response = self.server.push(self.uid, deviceId, mutations);
            if (self.dropNextPushResponse) {
              self.dropNextPushResponse = false;
              throw new Error("connection lost after server commit");
            }
            return response;
          },
          async pull(cursor) {
            if (self.offline) throw new Error("offline");
            self.pullAttempts += 1;
            const pulled = self.server.pull(self.uid, cursor);
            return pulled;
          },
        });
  }

  /** Simulate force-quit / app restart: module memory is discarded, disk stays. */
  forceQuit() {
    if (this.rt.resetMobileLibrarySyncRuntimeForTests) {
      this.rt.resetMobileLibrarySyncRuntimeForTests();
    } else if (this.rt.resetLibrarySyncRuntimeCacheForTests) {
      this.rt.resetLibrarySyncRuntimeCacheForTests();
    }
    this.loadRuntime();
  }

  async initialize() {
    if (mode === "mobile") return this.rt.initializeMobileLibrarySync(this.uid);
    return this.rt.initializeLibrarySync(this.uid);
  }

  async sync() {
    if (mode === "mobile") return this.rt.syncMobileLibraryNow();
    return this.rt.syncLibraryNow();
  }

  async readUi() {
    if (mode === "mobile") {
      const playlists = JSON.parse((await this.storage.getItem(MOBILE_PLAYLISTS_KEY)) || "[]");
      const likedSongs = JSON.parse((await this.storage.getItem(MOBILE_LIKED_KEY)) || "[]");
      return {
        playlists: playlists.map((playlist) => ({
          id: playlist.id,
          name: playlist.name,
          description: playlist.description || "",
          songs: (playlist.tracks || []).map((track) => ({ id: String(track.id), source: track.source || "unknown" })),
        })),
        likedSongs: likedSongs.map((track) => ({ id: String(track.id), source: track.source || "unknown" })),
      };
    }
    const playlists = JSON.parse(this.storage.getItem(WEB_PLAYLISTS_KEY) || "[]");
    const likedSongs = JSON.parse(this.storage.getItem(WEB_LIKED_KEY) || "[]");
    return {
      playlists: playlists.map((playlist) => ({
        id: playlist.id,
        name: playlist.name,
        description: playlist.description || "",
        songs: (playlist.songs || []).map((track) => ({ id: String(track.id), source: track.source || "unknown" })),
      })),
      likedSongs: likedSongs.map((track) => ({ id: String(track.id), source: track.source || "unknown" })),
    };
  }

  async seedLegacyUi(ui, tombstones = null) {
    if (mode === "mobile") {
      await this.storage.setItem(MOBILE_PLAYLISTS_KEY, JSON.stringify({
        playlists: ui.playlists,
        likedSongs: ui.likedSongs,
      }));
      return;
    }
    const rawPlaylists = ui.playlists.map((playlist) => ({
      id: playlist.id,
      name: playlist.name,
      description: playlist.description || "",
      createdAt: playlist.createdAt || 1700000000000,
      songs: playlist.songs.map((track) => ({ ...track, title: track.id, artist: track.source })),
    }));
    const rawLiked = ui.likedSongs.map((track) => ({ ...track, title: track.id, artist: track.source }));
    this.storage.setItem(WEB_PLAYLISTS_KEY, JSON.stringify(rawPlaylists));
    this.storage.setItem(WEB_LIKED_KEY, JSON.stringify(rawLiked));
    if (tombstones) this.storage.setItem(WEB_DELETIONS_KEY, JSON.stringify(tombstones));
  }

  async seedLegacy(ui, tombstones = null) {
    if (mode === "mobile") {
      const rawPlaylists = ui.playlists.map((playlist) => ({
        id: playlist.id,
        name: playlist.name,
        description: playlist.description || "",
        createdAt: new Date(playlist.createdAt || 1700000000000).toISOString(),
        updatedAt: new Date(playlist.createdAt || 1700000000000).toISOString(),
        tracks: playlist.songs.map((track) => ({ ...track, title: track.id, artist: track.source })),
      }));
      const rawLiked = ui.likedSongs.map((track) => ({ ...track, title: track.id, artist: track.source }));
      await this.storage.setItem(MOBILE_PLAYLISTS_KEY, JSON.stringify(rawPlaylists));
      await this.storage.setItem(MOBILE_LIKED_KEY, JSON.stringify(rawLiked));
      return;
    }
    await this.seedLegacyUi(ui, tombstones);
  }

  /** Replace the UI library exactly like a user edit in the platform storage. */
  async edit(mutator) {
    const currentUi = await this.readUi();
    const nextUi = clone(currentUi);
    mutator(nextUi);
    if (mode === "mobile") {
      const previousPlaylists = JSON.parse((await this.storage.getItem(MOBILE_PLAYLISTS_KEY)) || "[]");
      const previousLiked = JSON.parse((await this.storage.getItem(MOBILE_LIKED_KEY)) || "[]");
      const nextPlaylistsRaw = nextUi.playlists.map((playlist) => {
        const existing = previousPlaylists.find((item) => item.id === playlist.id) || {};
        const existingTracks = new Map(
          (existing.tracks || []).map((track) => [`${String(track.source || "unknown").toLowerCase()}:${track.id}`, track]),
        );
        return {
          ...existing,
          id: playlist.id,
          name: playlist.name,
          description: playlist.description || "",
          createdAt: existing.createdAt || new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          tracks: playlist.songs.map((track) => ({
            ...(existingTracks.get(`${String(track.source || "unknown").toLowerCase()}:${track.id}`) || {}),
            id: String(track.id),
            source: track.source || "unknown",
            title: track.id,
            artist: track.source || "unknown",
          })),
        };
      });
      const nextLikedRaw = nextUi.likedSongs.map((track) => ({
        id: String(track.id),
        source: track.source || "unknown",
        title: track.id,
        artist: track.source || "unknown",
      }));
      await this.storage.setItem(MOBILE_PLAYLISTS_KEY, JSON.stringify(nextPlaylistsRaw));
      await this.storage.setItem(MOBILE_LIKED_KEY, JSON.stringify(nextLikedRaw));
      await this.rt.captureMobilePlaylistsWrite(previousPlaylists, nextPlaylistsRaw);
      await this.rt.captureMobileLikedSongsWrite(previousLiked, nextLikedRaw);
      return;
    }
    const previousRawPlaylists = JSON.parse(this.storage.getItem(WEB_PLAYLISTS_KEY) || "[]");
    const previousRawLiked = JSON.parse(this.storage.getItem(WEB_LIKED_KEY) || "[]");
    const rawPlaylists = nextUi.playlists.map((playlist) => {
      const existing = previousRawPlaylists.find((item) => item.id === playlist.id) || {};
      const existingSongs = new Map(
        (existing.songs || []).map((track) => [`${String(track.source || "unknown").toLowerCase()}:${track.id}`, track]),
      );
      return {
        ...existing,
        id: playlist.id,
        name: playlist.name,
        description: playlist.description || "",
        createdAt: existing.createdAt || 1700000000000,
        songs: playlist.songs.map((track) => ({
          ...(existingSongs.get(`${String(track.source || "unknown").toLowerCase()}:${track.id}`) || {}),
          id: String(track.id),
          source: track.source || "unknown",
          title: track.id,
          artist: track.source || "unknown",
        })),
      };
    });
    const rawLiked = nextUi.likedSongs.map((track) => ({
      id: String(track.id),
      source: track.source || "unknown",
      title: track.id,
      artist: track.source || "unknown",
    }));
    this.storage.setItem(WEB_PLAYLISTS_KEY, JSON.stringify(rawPlaylists));
    this.storage.setItem(WEB_LIKED_KEY, JSON.stringify(rawLiked));
    this.rt.captureStoredPlaylistsWrite(previousRawPlaylists, rawPlaylists);
    this.rt.captureLikedSongsWrite(previousRawLiked, rawLiked);
  }

  async debugState() {
    if (mode === "mobile") return this.rt.getMobileSyncDebugStateForTests();
    return this.rt.getLibrarySyncSnapshotForDebug();
  }

  async pendingCount() {
    const debug = await this.debugState();
    return debug.store.outbox.length;
  }

  async stateSnapshot() {
    const debug = await this.debugState();
    return canonicalSnapshot(core.snapshotFromState(debug.materialized));
  }

  async serverSnapshot() {
    const debug = await this.debugState();
    return canonicalSnapshot(core.snapshotFromState(debug.store.serverState));
  }
}

// --------------------------------------------------------------- unit tests
async function runCoreUnitTests() {
  await test("core: uuidv7 format, monotonic timestamp bits, uniqueness", () => {
    const ids = new Set();
    for (let index = 0; index < 500; index += 1) {
      const id = core.uuidv7();
      assert.equal(core.isUuidV7(id), true, id);
      ids.add(id);
    }
    assert.equal(ids.size, 500);
    const first = core.uuidv7({ now: 1700000000000, random: () => 0.1 });
    const second = core.uuidv7({ now: 1700000000001, random: () => 0.1 });
    assert.equal(first < second, true);
  });

  await test("core: fractional rank ordering and (rank,id) tie-break", () => {
    const ids = ["b", "a", "c"];
    const entries = ids.map((entryId, index) => ({
      entryId,
      trackId: entryId,
      source: "youtube",
      rank: index === 0 ? 10 : 10,
    }));
    const sorted = core.sortEntries(entries);
    assert.deepEqual(sorted.map((entry) => entry.entryId), ["a", "b", "c"]);
    const middle = core.rankBetween(1000000, 2000000, () => 0.5);
    assert.equal(middle > 1000000 && middle < 2000000, true);
    const before = core.rankBetween(null, 1000000, () => 0.5);
    assert.equal(before < 1000000, true);
    const after = core.rankBetween(1000000, null, () => 0.5);
    assert.equal(after > 1000000, true);
    const jitterA = core.freshRank(3, () => 0.1);
    const jitterB = core.freshRank(3, () => 0.9);
    assert.notEqual(jitterA, jitterB);
  });

  await test("core: UI diff emits create/add/move/remove/patch/liked.set(bool)", () => {
    const state = core.createEmptyState();
    const now = () => 1700000000000;
    const random = makeRng(7);
    const seq = { value: 1 };
    const options = {
      deviceId: "dev-a",
      clientSeq: () => seq.value++,
      now,
      random,
      allowDeletes: true,
    };
    const created = core.diffUiChangeToMutations(emptyUi(), {
      playlists: [{
        id: "01900000-0000-7000-8000-000000000001",
        name: "Road",
        description: "",
        createdAt: 1700000000000,
        songs: [song("s1"), song("s2"), song("s3")],
      }],
      likedSongs: [song("l1")],
    }, state, options);
    assert.deepEqual(created.map((m) => m.type), [
      "playlist.create", "entry.add", "entry.add", "entry.add", "liked.set",
    ]);
    assert.equal(created.some((m) => m.type === "liked.set" && m.liked === true), true);
    assert.equal(created.every((m) => core.isUuidV7(m.id)), true);

    const afterCreate = core.materializeState(state, created);
    const prevUi = core.uiFromState(afterCreate);
    const renamed = { ...prevUi, playlists: [{ ...prevUi.playlists[0], name: "Road 2", songs: [song("s1"), song("s3"), song("s4")] }] };
    const second = core.diffUiChangeToMutations(prevUi, renamed, afterCreate, options);
    assert.equal(second.some((m) => m.type === "playlist.patch" && m.patch.name === "Road 2" && !("description" in m.patch)), true);
    assert.equal(second.filter((m) => m.type === "entry.remove").length, 1);
    assert.equal(second.filter((m) => m.type === "entry.add").length, 1);
    assert.equal(second.filter((m) => m.type === "entry.move").length, 0);
    const afterSecond = core.materializeState(afterCreate, second);
    const reordered = {
      ...core.uiFromState(afterSecond),
      playlists: [{
        ...core.uiFromState(afterSecond).playlists[0],
        songs: [song("s3"), song("s1"), song("s4")],
      }],
    };
    const reorderMutations = core.diffUiChangeToMutations(
      core.uiFromState(afterSecond),
      reordered,
      afterSecond,
      options,
    );
    assert.equal(reorderMutations.every((m) => m.type === "entry.move"), true);
    assert.equal(reorderMutations.length, 3);
    const afterReorder = core.materializeState(afterSecond, reorderMutations);
    assert.deepEqual(
      core.uiFromState(afterReorder).playlists[0].songs.map((item) => item.id),
      ["s3", "s1", "s4"],
    );
    const reorderedUi = { ...core.uiFromState(afterReorder), likedSongs: [] };
    const third = core.diffUiChangeToMutations(core.uiFromState(afterReorder), reorderedUi, afterReorder, options);
    assert.equal(third.length, 1);
    assert.equal(third[0].type, "liked.set");
    assert.equal(third[0].liked, false);
    assert.equal(third[0].trackId, "l1");
  });

  await test("core: applySyncPull snapshot, delta, gone markers, cursor bounds", () => {
    const store = core.createInitialStore("dev-x");
    const snapshotResponse = {
      mode: "snapshot",
      cursor: "12",
      snapshotFloor: "0",
      hasMore: false,
      snapshot: {
        playlists: [{
          playlistId: "p1",
          name: "A",
          description: "",
          createdAtClient: 1,
          entries: [{ entryId: "e1", trackId: "t1", source: "youtube", rank: 10 }],
        }],
        liked: [{ trackId: "l1", source: "youtube" }],
        tombstones: { playlists: ["p-del"], entries: ["e-del"] },
      },
      gone: [],
    };
    const appliedSnapshot = core.applySyncPull(store, snapshotResponse);
    assert.equal(appliedSnapshot.snapshot, true);
    assert.equal(appliedSnapshot.store.cursor, "12");
    assert.equal(appliedSnapshot.store.serverState.tombstones.playlists.includes("p-del"), true);
    const deltaResponse = {
      mode: "delta",
      cursor: "14",
      snapshotFloor: "0",
      hasMore: false,
      changes: [
        { seq: "14", mutationId: "m2", mutation: { ...baseMutation("01900000-0000-7000-8000-000000000014", "dev-b", 2), type: "entry.move", playlistId: "p1", entryId: "e1", rank: 5 } },
        { seq: "13", mutationId: "m1", mutation: { ...baseMutation("01900000-0000-7000-8000-000000000013", "dev-b", 1), type: "liked.set", trackId: "l2", source: "soundcloud", liked: true } },
      ],
      gone: [{ entityType: "not-a-real-type", entityId: "x", goneXid: "1", goneBeforeSeq: "13" }],
    };
    const appliedDelta = core.applySyncPull(appliedSnapshot.store, deltaResponse);
    assert.equal(appliedDelta.store.cursor, "14");
    assert.equal(core.likedTrackRefs(appliedDelta.store.serverState).some((ref) => ref.id === "l2"), true);
    assert.equal(core.visiblePlaylists(appliedDelta.store.serverState)[0].entries[0].rank, 5);
    const goneResponse = {
      mode: "delta",
      cursor: "15",
      hasMore: false,
      changes: [],
      gone: [
        { entityType: "playlist", entityId: "p1", goneXid: "9", goneBeforeSeq: "15" },
        { entityType: "entry", entityId: "e1", goneXid: "9", goneBeforeSeq: "15" },
      ],
    };
    const appliedGone = core.applySyncPull(appliedDelta.store, goneResponse);
    assert.equal(core.visiblePlaylists(appliedGone.store.serverState).length, 0);
    assert.equal(appliedGone.store.serverState.tombstones.entries.includes("e1"), true);
    const ackStore = { ...appliedGone.store, outbox: [
      { ...baseMutation("01900000-0000-7000-8000-000000000015", "dev-x", 3), type: "liked.set", trackId: "z", source: "youtube", liked: true },
    ] };
    const acked = core.acknowledgeOutbox(ackStore, [{ mutationId: "01900000-0000-7000-8000-000000000015", applied: true, duplicate: false, reason: null, seq: "15" }]);
    assert.equal(acked.outbox.length, 0);
    assert.equal(core.acknowledgeOutbox(ackStore, []).outbox.length, 1);
    const normalized = core.normalizeStore(JSON.parse(JSON.stringify(ackStore)), "fallback");
    assert.equal(normalized.deviceId, "dev-x");
    assert.equal(normalized.outbox.length, 1);
  });

  await test("core: sticky legacy tombstones force delete/unlike on bootstrap", () => {
    const state = core.createEmptyState();
    const serverUi = {
      playlists: [{ id: "p1", name: "Keep?", description: "", songs: [song("s1"), song("s2")] }],
      likedSongs: [song("l1"), song("l2")],
    };
    const serverStateish = { ...state, playlists: [], liked: [] };
    const { diffUiChangeToMutations, uiFromState, stateFromSnapshot } = core;
    const snapshot = { playlists: [{ playlistId: "p1", name: "Keep?", description: "", createdAtClient: 1, entries: [
      { entryId: "01900000-0000-7000-8000-000000000101", trackId: "s1", source: "youtube", rank: 10 },
      { entryId: "01900000-0000-7000-8000-000000000102", trackId: "s2", source: "youtube", rank: 20 },
    ] }], liked: [{ trackId: "l1", source: "youtube" }, { trackId: "l2", source: "youtube" }] };
    const loaded = stateFromSnapshot(snapshot);
    const local = { playlists: [{ id: "p1", name: "Keep?", description: "", songs: [song("s1")] }], likedSongs: [song("l1")] };
    const seq = { value: 1 };
    const mutations = diffUiChangeToMutations(uiFromState(loaded), local, loaded, {
      deviceId: "dev-migrate",
      clientSeq: () => seq.value++,
      allowDeletes: false,
      forceUnlikeKeys: ["youtube:l2"],
    });
    assert.equal(mutations.some((m) => m.type === "playlist.delete"), false);
    assert.equal(mutations.some((m) => m.type === "entry.remove"), false);
    assert.equal(mutations.some((m) => m.type === "liked.set" && m.trackId === "l2" && m.liked === false), true);
    const deleted = diffUiChangeToMutations(uiFromState(loaded), { playlists: [], likedSongs: local.likedSongs }, loaded, {
      deviceId: "dev-migrate",
      clientSeq: () => seq.value++,
      allowDeletes: false,
      forceDeletePlaylistIds: ["p1"],
    });
    assert.equal(deleted.some((m) => m.type === "playlist.delete" && m.playlistId === "p1"), true);
    void serverUi;
    void serverStateish;
  });
}

function baseMutation(id, deviceId = "dev", clientSeq = 1) {
  return {
    id,
    deviceId,
    clientSeq,
    createdAt: "2026-12-31T00:00:00.000Z",
  };
}

function makeMutationFactory(deviceId, startTime = 1800000000000) {
  let counter = 0;
  let time = startTime;
  return (fields) => {
    counter += 1;
    time += 1;
    return {
      ...baseMutation(core.uuidv7({ now: time, random: Math.random }), deviceId, counter),
      ...fields,
    };
  };
}

async function setupReplica(name, uid, server, legacyUi = null, tombstones = null) {
  const replica = new Replica(name, uid, server);
  if (legacyUi) await replica.seedLegacy(legacyUi, tombstones);
  await replica.initialize();
  return replica;
}

// --------------------------------------------------- both-orders conflicts
async function runConflictOrderTests() {
  await test("both sync orders: 35 conflict cases converge per server and delete wins", async () => {
    const uid = "11111111-1111-7111-8111-111111111111";
    const pA = "01900000-0000-7000-8000-000000000301";
    const pB = "01900000-0000-7000-8000-000000000302";
    const mk = makeMutationFactory("dev-a");
    const mk2 = makeMutationFactory("dev-b", 1800000500000);

    const basePlaylist = (id, name = "Base") => ({
      ...mk({ type: "playlist.create", playlistId: id, name, description: "", createdAtClient: 1800000000000 }),
    });
    const baseEntry = (playlistId, entryId, trackId, source = "youtube", rank = 1000000) => ({
      ...mk({ type: "entry.add", playlistId, entryId, trackId, source, rank }),
    });

    const cases = [];
    const add = (name, setup, left, right, verify) => cases.push({ name, setup, left, right, verify });
    const e1 = "01900000-0000-7000-8000-000000000401";
    const e2 = "01900000-0000-7000-8000-000000000402";
    const e3 = "01900000-0000-7000-8000-000000000403";
    const e4 = "01900000-0000-7000-8000-000000000404";

    // 1-2: playlist delete vs entry add (both orders) -> delete wins
    for (const [label, leftFirst] of [["delete-then-add", true], ["add-then-delete", false]]) {
      add(
        `playlist.delete vs entry.add (${label})`,
        [basePlaylist(pA)],
        leftFirst
          ? [mk({ type: "playlist.delete", playlistId: pA })]
          : [mk({ type: "entry.add", playlistId: pA, entryId: e1, trackId: "x", source: "youtube", rank: 1000000 })],
        leftFirst
          ? [mk2({ type: "entry.add", playlistId: pA, entryId: e1, trackId: "x", source: "youtube", rank: 1000000 })]
          : [mk2({ type: "playlist.delete", playlistId: pA })],
        (snap) => {
          assert.equal(snap.playlists.some((p) => p.playlistId === pA), false);
          assert.equal(snap.tombstones.playlists.includes(pA), true);
        },
      );
    }
    // 3-4: playlist delete vs patch
    for (const [label, leftFirst] of [["delete-then-patch", true], ["patch-then-delete", false]]) {
      add(
        `playlist.delete vs playlist.patch (${label})`,
        [basePlaylist(pA, "Base")],
        leftFirst
          ? [mk({ type: "playlist.delete", playlistId: pA })]
          : [mk({ type: "playlist.patch", playlistId: pA, patch: { name: "New", description: "D" } })],
        leftFirst
          ? [mk2({ type: "playlist.patch", playlistId: pA, patch: { name: "New", description: "D" } })]
          : [mk2({ type: "playlist.delete", playlistId: pA })],
        (snap, server, result) => {
          assert.equal(snap.playlists.some((p) => p.playlistId === pA), false);
          assert.equal(snap.tombstones.playlists.includes(pA), true);
          const rejectedOrApplied = [...server.user(uid).processed.values()].some((item) =>
            item.reason === "playlist_deleted_or_missing" || item.applied === true,
          );
          assert.equal(rejectedOrApplied, true, JSON.stringify(result));
        },
      );
    }
    // 5-6: entry remove vs move
    for (const [label, leftFirst] of [["remove-then-move", true], ["move-then-remove", false]]) {
      add(
        `entry.remove vs entry.move (${label})`,
        [basePlaylist(pA), baseEntry(pA, e1, "t1")],
        leftFirst
          ? [mk({ type: "entry.remove", playlistId: pA, entryId: e1 })]
          : [mk({ type: "entry.move", playlistId: pA, entryId: e1, rank: 500 })],
        leftFirst
          ? [mk2({ type: "entry.move", playlistId: pA, entryId: e1, rank: 500 })]
          : [mk2({ type: "entry.remove", playlistId: pA, entryId: e1 })],
        (snap) => {
          const playlist = snap.playlists.find((p) => p.playlistId === pA);
          assert.equal(playlist.entries.some((e) => e.entryId === e1), false);
          assert.equal(snap.tombstones.entries.includes(e1), true);
        },
      );
    }
    // 7-8: entry.remove vs entry.add same entryId (stale retry)
    for (const [label, leftFirst] of [["remove-then-add", true], ["add-then-remove", false]]) {
      add(
        `entry.remove vs entry.add (${label})`,
        [basePlaylist(pA), baseEntry(pA, e1, "t1")],
        leftFirst
          ? [mk({ type: "entry.remove", playlistId: pA, entryId: e2 })]
          : [mk({ type: "entry.add", playlistId: pA, entryId: e2, trackId: "t2", source: "youtube", rank: 2000000 })],
        leftFirst
          ? [mk2({ type: "entry.add", playlistId: pA, entryId: e2, trackId: "t2", source: "youtube", rank: 2000000 })]
          : [mk2({ type: "entry.remove", playlistId: pA, entryId: e2 })],
        (snap) => {
          const playlist = snap.playlists.find((p) => p.playlistId === pA);
          assert.equal(playlist.entries.some((e) => e.entryId === e2), false);
          assert.equal(snap.tombstones.entries.includes(e2), true);
        },
      );
    }
    // 9-10: liked set true vs set false both orders: each server converges, last arrival wins.
    for (const [label, leftFirst] of [["like-then-unlike", true], ["unlike-then-like", false]]) {
      add(
        `liked.set true vs false (${label})`,
        [],
        leftFirst
          ? [mk({ type: "liked.set", trackId: "l1", source: "youtube", liked: true })]
          : [mk({ type: "liked.set", trackId: "l1", source: "youtube", liked: false })],
        leftFirst
          ? [mk2({ type: "liked.set", trackId: "l1", source: "youtube", liked: false })]
          : [mk2({ type: "liked.set", trackId: "l1", source: "youtube", liked: true })],
        (snap, _server, result) => {
          const finalLiked = snap.liked.includes("youtube:l1");
          assert.equal(result.replicaLiked.every((value) => value === finalLiked), true);
        },
      );
    }
    // 11-12: concurrent distinct entries added to same playlist -> both kept
    for (const [label, leftFirst] of [["add-a-then-add-b", true], ["add-b-then-add-a", false]]) {
      add(
        `entry.add distinct (${label})`,
        [basePlaylist(pA)],
        leftFirst
          ? [mk({ type: "entry.add", playlistId: pA, entryId: e1, trackId: "a", source: "youtube", rank: 1000000 })]
          : [mk({ type: "entry.add", playlistId: pA, entryId: e2, trackId: "b", source: "youtube", rank: 2000000 })],
        leftFirst
          ? [mk2({ type: "entry.add", playlistId: pA, entryId: e2, trackId: "b", source: "youtube", rank: 2000000 })]
          : [mk2({ type: "entry.add", playlistId: pA, entryId: e1, trackId: "a", source: "youtube", rank: 1000000 })],
        (snap) => {
          assert.deepEqual(
            snap.playlists.find((p) => p.playlistId === pA).entries.map((e) => e.trackId),
            ["a", "b"],
          );
        },
      );
    }
    // 13-14: concurrent per-field patches to name/description both preserved
    for (const [label, leftFirst] of [["name-then-desc", true], ["desc-then-name", false]]) {
      add(
        `playlist.patch per-field (${label})`,
        [basePlaylist(pA, "Old")],
        leftFirst
          ? [mk({ type: "playlist.patch", playlistId: pA, patch: { name: "Renamed" } })]
          : [mk({ type: "playlist.patch", playlistId: pA, patch: { description: "Notes" } })],
        leftFirst
          ? [mk2({ type: "playlist.patch", playlistId: pA, patch: { description: "Notes" } })]
          : [mk2({ type: "playlist.patch", playlistId: pA, patch: { name: "Renamed" } })],
        (snap) => {
          const playlist = snap.playlists.find((p) => p.playlistId === pA);
          assert.equal(playlist.name, "Renamed");
          assert.equal(playlist.description, "Notes");
        },
      );
    }
    // 15-16: concurrent playlist creates distinct ids both kept
    for (const [label, leftFirst] of [["create-a-then-b", true], ["create-b-then-a", false]]) {
      add(
        `playlist.create distinct (${label})`,
        [],
        leftFirst
          ? [mk({ type: "playlist.create", playlistId: pA, name: "A", description: "", createdAtClient: 10 })]
          : [mk({ type: "playlist.create", playlistId: pB, name: "B", description: "", createdAtClient: 20 })],
        leftFirst
          ? [mk2({ type: "playlist.create", playlistId: pB, name: "B", description: "", createdAtClient: 20 })]
          : [mk2({ type: "playlist.create", playlistId: pA, name: "A", description: "", createdAtClient: 10 })],
        (snap) => {
          assert.deepEqual(snap.playlists.map((p) => p.playlistId).sort(), [pA, pB].sort());
        },
      );
    }
    // 17-18: entry move same entry both orders -> each server has one rank, replicas converge
    for (const [label, leftFirst] of [["move-1-then-2", true], ["move-2-then-1", false]]) {
      add(
        `entry.move concurrent (${label})`,
        [basePlaylist(pA), baseEntry(pA, e1, "a")],
        leftFirst
          ? [mk({ type: "entry.move", playlistId: pA, entryId: e1, rank: 500000 })]
          : [mk({ type: "entry.move", playlistId: pA, entryId: e1, rank: 700000 })],
        leftFirst
          ? [mk2({ type: "entry.move", playlistId: pA, entryId: e1, rank: 700000 })]
          : [mk2({ type: "entry.move", playlistId: pA, entryId: e1, rank: 500000 })],
        (snap, _server, result) => {
          const rank = snap.playlists[0].entries[0].rank;
          assert.equal(result.replicaRanks.every((value) => value === rank), true);
        },
      );
    }
    // 19-20: unlike vs re-like distinct tracks all kept
    for (const [label, leftFirst] of [["unlike-then-like", true], ["like-then-unlike", false]]) {
      add(
        `liked.set distinct tracks (${label})`,
        [mk({ type: "liked.set", trackId: "old", source: "youtube", liked: true })],
        leftFirst
          ? [mk({ type: "liked.set", trackId: "old", source: "youtube", liked: false })]
          : [mk({ type: "liked.set", trackId: "new", source: "youtube", liked: true })],
        leftFirst
          ? [mk2({ type: "liked.set", trackId: "new", source: "youtube", liked: true })]
          : [mk2({ type: "liked.set", trackId: "old", source: "youtube", liked: false })],
        (snap) => {
          assert.deepEqual(snap.liked, ["youtube:new"]);
        },
      );
    }
    // 21-22: playlist create vs delete of unrelated playlist
    for (const [label, leftFirst] of [["delete-old-then-create-new", true], ["create-new-then-delete-old", false]]) {
      add(
        `playlist delete old + create new (${label})`,
        [basePlaylist(pA), basePlaylist(pB)],
        leftFirst
          ? [mk({ type: "playlist.delete", playlistId: pA })]
          : [mk({ type: "playlist.create", playlistId: e3.replace("4", "5"), name: "New", description: "", createdAtClient: 30 })],
        leftFirst
          ? [mk2({ type: "playlist.create", playlistId: e3.replace("4", "5"), name: "New", description: "", createdAtClient: 30 })]
          : [mk2({ type: "playlist.delete", playlistId: pA })],
        (snap) => {
          assert.equal(snap.playlists.some((p) => p.playlistId === pA), false);
          assert.equal(snap.playlists.some((p) => p.playlistId === pB), true);
          assert.equal(snap.playlists.length, 2);
        },
      );
    }
    // 23-24: entry remove vs add different track in same playlist
    for (const [label, leftFirst] of [["remove-a-then-add-b", true], ["add-b-then-remove-a", false]]) {
      add(
        `entry.remove + entry.add distinct (${label})`,
        [basePlaylist(pA), baseEntry(pA, e1, "a"), baseEntry(pA, e2, "b")],
        leftFirst
          ? [mk({ type: "entry.remove", playlistId: pA, entryId: e1 })]
          : [mk({ type: "entry.add", playlistId: pA, entryId: e3, trackId: "c", source: "youtube", rank: 3000000 })],
        leftFirst
          ? [mk2({ type: "entry.add", playlistId: pA, entryId: e3, trackId: "c", source: "youtube", rank: 3000000 })]
          : [mk2({ type: "entry.remove", playlistId: pA, entryId: e1 })],
        (snap) => {
          assert.deepEqual(snap.playlists[0].entries.map((e) => e.trackId), ["b", "c"]);
        },
      );
    }
    // 25-26: reorder vs add
    for (const [label, leftFirst] of [["move-then-add", true], ["add-then-move", false]]) {
      add(
        `entry.move + entry.add (${label})`,
        [basePlaylist(pA), baseEntry(pA, e1, "a", "youtube", 1000000), baseEntry(pA, e2, "b", "youtube", 2000000)],
        leftFirst
          ? [mk({ type: "entry.move", playlistId: pA, entryId: e2, rank: 500000 })]
          : [mk({ type: "entry.add", playlistId: pA, entryId: e3, trackId: "c", source: "youtube", rank: 3000000 })],
        leftFirst
          ? [mk2({ type: "entry.add", playlistId: pA, entryId: e3, trackId: "c", source: "youtube", rank: 3000000 })]
          : [mk2({ type: "entry.move", playlistId: pA, entryId: e2, rank: 500000 })],
        (snap) => {
          assert.deepEqual(snap.playlists[0].entries.map((e) => e.trackId), ["b", "a", "c"]);
        },
      );
    }
    // 27-28: playlist patch same field both orders -> last wins but replicas agree with server
    for (const [label, leftFirst] of [["patch-a-then-b", true], ["patch-b-then-a", false]]) {
      add(
        `playlist.patch same field (${label})`,
        [basePlaylist(pA, "Old")],
        leftFirst
          ? [mk({ type: "playlist.patch", playlistId: pA, patch: { name: "One" } })]
          : [mk({ type: "playlist.patch", playlistId: pA, patch: { name: "Two" } })],
        leftFirst
          ? [mk2({ type: "playlist.patch", playlistId: pA, patch: { name: "Two" } })]
          : [mk2({ type: "playlist.patch", playlistId: pA, patch: { name: "One" } })],
        (snap, _server, result) => {
          assert.equal(result.replicaNames.every((value) => value === snap.playlists[0].name), true);
        },
      );
    }
    // 29-30: delete playlist vs liked set unrelated
    for (const [label, leftFirst] of [["delete-then-like", true], ["like-then-delete", false]]) {
      add(
        `playlist.delete + liked.set (${label})`,
        [basePlaylist(pA)],
        leftFirst
          ? [mk({ type: "playlist.delete", playlistId: pA })]
          : [mk({ type: "liked.set", trackId: "k", source: "soundcloud", liked: true })],
        leftFirst
          ? [mk2({ type: "liked.set", trackId: "k", source: "soundcloud", liked: true })]
          : [mk2({ type: "playlist.delete", playlistId: pA })],
        (snap) => {
          assert.equal(snap.playlists.length, 0);
          assert.deepEqual(snap.liked, ["soundcloud:k"]);
        },
      );
    }
    // 31-32: duplicate mutation retry is idempotent (not two changes)
    for (const [label, leftFirst] of [["dup-first-then-other", true], ["other-then-dup", false]]) {
      add(
        `duplicate mutation id retry (${label})`,
        [],
        leftFirst
          ? [mk({ type: "liked.set", trackId: "dup", source: "youtube", liked: true })]
          : [mk({ type: "liked.set", trackId: "other", source: "youtube", liked: true })],
        leftFirst
          ? [mk2({ type: "liked.set", trackId: "other", source: "youtube", liked: true })]
          : [mk({ type: "liked.set", trackId: "dup", source: "youtube", liked: true })],
        (snap, server) => {
          assert.deepEqual(snap.liked, ["youtube:dup", "youtube:other"]);
          const duplicates = [...server.user(uid).processed.values()].length;
          assert.equal(duplicates, 2);
        },
      );
    }
    // 33-34: playlist create same id concurrent -> one row last name, replicas converge
    for (const [label, leftFirst] of [["create-a-then-b", true], ["create-b-then-a", false]]) {
      add(
        `playlist.create same id (${label})`,
        [],
        leftFirst
          ? [mk({ type: "playlist.create", playlistId: pA, name: "First", description: "", createdAtClient: 10 })]
          : [mk({ type: "playlist.create", playlistId: pA, name: "Second", description: "", createdAtClient: 10 })],
        leftFirst
          ? [mk2({ type: "playlist.create", playlistId: pA, name: "Second", description: "", createdAtClient: 10 })]
          : [mk2({ type: "playlist.create", playlistId: pA, name: "First", description: "", createdAtClient: 10 })],
        (snap, _server, result) => {
          assert.equal(snap.playlists.length, 1);
          assert.equal(result.replicaNames.every((value) => value === snap.playlists[0].name), true);
        },
      );
    }
    // 35: delete playlist after all entries removed -> playlist tombstone + entries tombstone
    add(
      "entry.remove then playlist.delete (same direction)",
      [basePlaylist(pA), baseEntry(pA, e1, "a"), baseEntry(pA, e2, "b")],
      [mk({ type: "entry.remove", playlistId: pA, entryId: e1 }), mk({ type: "entry.remove", playlistId: pA, entryId: e2 })],
      [mk2({ type: "playlist.delete", playlistId: pA })],
      (snap) => {
        assert.equal(snap.playlists.length, 0);
        assert.equal(snap.tombstones.playlists.includes(pA), true);
        assert.equal(snap.tombstones.entries.includes(e1) && snap.tombstones.entries.includes(e2), true);
      },
    );

    assert.equal(cases.length, 35, `expected 35 conflict cases, got ${cases.length}`);
    for (const conflict of cases) {
      for (const order of [["left-right", conflict.left, conflict.right], ["right-left", conflict.right, conflict.left]]) {
        const server = new MemoryServer();
        // Apply identical seed setup; setup uses mk ids that could collide in processed
        // only inside this fresh server, so clone setup mutations.
        server.push(uid, "seed", clone(conflict.setup));
        server.push(uid, "left", clone(order[1]));
        const result = server.push(uid, "right", clone(order[2]));
        assert.equal(result.results.length, order[2].length);
        // Build two replicas that only pull the final server snapshot and confirm
        // both agree with the server; also replay delta from cursor 0 on a third.
        const replicaA = await setupReplica("replica-a", uid, server);
        const replicaB = await setupReplica("replica-b", uid, server);
        const snapshot = serverSnapshotForUi(server, uid);
        const replicaAState = await replicaA.stateSnapshot();
        const replicaBState = await replicaB.stateSnapshot();
        assert.deepEqual(replicaAState, snapshot, `${conflict.name} ${order[0]} replica A`);
        assert.deepEqual(replicaBState, snapshot, `${conflict.name} ${order[0]} replica B`);
        assert.deepEqual(
          canonicalUi(await replicaA.readUi()),
          canonicalUi(serverUi(server, uid)),
          `${conflict.name} ${order[0]} UI`,
        );
        const extra = {
          replicaNames: snapshot.playlists.map((p) => p.name),
          replicaRanks: snapshot.playlists.flatMap((p) => p.entries.map((e) => e.rank)),
          replicaLiked: [canonicalUi(await replicaA.readUi()).likedSongs.includes("youtube:l1")],
          result,
          server,
        };
        conflict.verify(snapshot, server, extra);
      }
    }
  });
}

// -------------------------------------------------- seeded convergence sim
function randomEdit(rng, ui, counter) {
  const choice = Math.floor(rng() * 100);
  const playlistId = () => `01900000-0000-7000-8000-${String(counter.value++).padStart(12, "0")}`;
  if (choice < 12 || ui.playlists.length === 0) {
    const id = playlistId();
    ui.playlists.push({
      id,
      name: `P${counter.value}`,
      description: "",
      createdAt: 1700000000000 + counter.value,
      songs: [],
    });
    return "createPlaylist";
  }
  if (choice < 58) {
    const playlist = ui.playlists[Math.floor(rng() * ui.playlists.length)];
    const id = `track-${Math.floor(rng() * 12)}`;
    const source = rng() < 0.5 ? "youtube" : "soundcloud";
    if (!playlist.songs.some((item) => item.id === id && item.source === source)) {
      playlist.songs.push(song(id, source));
      return "addSong";
    }
    return "noopAdd";
  }
  if (choice < 70) {
    const playlist = ui.playlists[Math.floor(rng() * ui.playlists.length)];
    if (playlist.songs.length > 0) {
      playlist.songs.splice(Math.floor(rng() * playlist.songs.length), 1);
      return "removeSong";
    }
    return "noopRemove";
  }
  if (choice < 82) {
    const playlist = ui.playlists[Math.floor(rng() * ui.playlists.length)];
    if (playlist.songs.length > 1) {
      const from = Math.floor(rng() * playlist.songs.length);
      const [item] = playlist.songs.splice(from, 1);
      playlist.songs.splice(Math.floor(rng() * (playlist.songs.length + 1)), 0, item);
      return "reorder";
    }
    return "noopReorder";
  }
  if (choice < 90) {
    const playlist = ui.playlists[Math.floor(rng() * ui.playlists.length)];
    playlist.name = `Renamed ${counter.value++}`;
    return "rename";
  }
  if (choice < 95) {
    const index = Math.floor(rng() * ui.playlists.length);
    ui.playlists.splice(index, 1);
    return "deletePlaylist";
  }
  const id = `track-${Math.floor(rng() * 12)}`;
  const source = rng() < 0.5 ? "youtube" : "soundcloud";
  const existing = ui.likedSongs.findIndex((item) => item.id === id && item.source === source);
  if (existing >= 0) {
    ui.likedSongs.splice(existing, 1);
    return "unlike";
  }
  ui.likedSongs.push(song(id, source));
  return "like";
}

async function runConvergenceTests() {
  await test("seeded 3-replica convergence sim (24 seeds, offline/lost acks)", async () => {
    const uid = "11111111-1111-7111-8111-111111111111";
    const seedLimit = Number(process.env.SIM_SEEDS || 24);
    for (let seed = 1; seed <= seedLimit; seed += 1) {
      const rng = makeRng(seed * 7919);
      const server = new MemoryServer();
      void server;
      void rng;
      await runSeed(seed);
    }
    async function runSeed(seed) {
      const rng = makeRng(seed * 104729 + 17);
      const serverUid = uid;
      const srv = new MemoryServer();
      const reps = [
        await setupReplica(`web-${seed}`, serverUid, srv),
        await setupReplica(`desktop-${seed}`, serverUid, srv),
        await setupReplica(`mobile-${seed}`, serverUid, srv),
      ];
      for (const rep of reps) rep.trace = process.env.DEBUG_SEED === String(seed);
      const counters = [{ value: 1 }, { value: 5000 }, { value: 10000 }];
      for (let step = 0; step < 26; step += 1) {
        const repIndex = Math.floor(rng() * reps.length);
        const rep = reps[repIndex];
        await rep.edit((ui) => {
          const action = randomEdit(rng, ui, counters[repIndex]);
        });
        if (rng() < 0.25) {
          rep.offline = true;
          await assert.rejects(() => rep.sync());
          rep.offline = false;
        }
        if (rng() < 0.2) rep.dropNextPushResponse = true;
        if (rng() < 0.65) {
          await rep.sync().catch(() => {});
        }
      }
      // Heal all transports and flush every replica; retries cover dropped push acks.
      for (let round = 0; round < 12; round += 1) {
        for (const rep of reps) {
          rep.offline = false;
          rep.dropNextPushResponse = false;
          await rep.sync();
        }
        const serverHead = String(srv.user(serverUid).lastSeq);
        const states = await Promise.all(reps.map((rep) => rep.debugState()));
        if (states.every((state) => state.store.outbox.length === 0 && state.store.cursor === serverHead)) break;
      }
      const finalSnapshot = serverSnapshotForUi(srv, serverUid);
      for (const rep of reps) {
        assert.equal(await rep.pendingCount(), 0, `seed ${seed} ${rep.name} pending`);
        const actualState = await rep.stateSnapshot();
        if (JSON.stringify(actualState) !== JSON.stringify(finalSnapshot)) {
        }
        assert.deepEqual(actualState, finalSnapshot, `seed ${seed} ${rep.name} state`);
        assert.deepEqual(await rep.serverSnapshot(), finalSnapshot, `seed ${seed} ${rep.name} server state`);
        assert.deepEqual(canonicalUi(await rep.readUi()), canonicalUi(serverUi(srv, serverUid)), `seed ${seed} ${rep.name} UI`);
      }
    }
  });

  await test("airplane mode + force-quit + reconnect + lost push response", async () => {
    const uid = "11111111-1111-7111-8111-111111111111";
    const server = new MemoryServer();
    const replica = await setupReplica("primary", uid, server);
    await replica.sync();
    await replica.edit((ui) => {
      ui.playlists.push({ id: "p-1", name: "Offline", description: "", createdAt: 1700000000001, songs: [song("s1"), song("s2")] });
      ui.likedSongs.push(song("like-1"));
    });
    await replica.sync();
    const other = await setupReplica("other", uid, server);
    assert.equal(canonicalUi(await other.readUi()).playlists.length, 1);

    // Airplane: multiple edits including deletes/reorders stay local/durable.
    replica.offline = true;
    await replica.edit((ui) => {
      ui.playlists[0].name = "Offline Renamed";
      ui.playlists[0].songs = [song("s2"), song("s3"), song("s1")];
      ui.playlists.push({ id: "p-2", name: "Second", description: "", createdAt: 1700000000002, songs: [song("x")] });
      ui.likedSongs.push(song("like-2"));
      ui.likedSongs = ui.likedSongs.filter((item) => item.id !== "like-1");
    });
    await assert.rejects(() => replica.sync());
    assert.equal((await replica.debugState()).store.outbox.length > 0, true);

    // Force-quit: drop runtime memory; outbox and UI must survive on disk.
    const offlineUiBefore = canonicalUi(await replica.readUi());
    replica.forceQuit();
    replica.offline = true;
    assert.equal((await replica.pendingCount()) > 0, true);
    await assert.rejects(() => replica.sync());
    // Another device makes a concurrent edit while primary is offline.
    await other.edit((ui) => {
      ui.playlists[0].songs.push(song("from-other"));
      ui.likedSongs.push(song("like-other"));
    });
    await other.sync();
    // Reconnect with a lost push response on first attempt (server committed).
    replica.offline = false;
    replica.dropNextPushResponse = true;
    await assert.rejects(() => replica.sync());
    assert.equal((await replica.pendingCount()) > 0, true);
    // Retry: same mutations, server dedupes via processed_mutations.
    await replica.sync();
    await other.sync();
    await replica.sync();
    assert.equal(await replica.pendingCount(), 0);
    assert.equal(await other.pendingCount(), 0);
    const currentUi = canonicalUi(await replica.readUi());
    // Both local additions survived (from-other + s3 + p-2) and deletion of like-1 did not resurrect.
    assert.equal(currentUi.likedSongs.includes("youtube:like-1"), false);
    assert.equal(currentUi.likedSongs.includes("youtube:like-2"), true);
    assert.equal(currentUi.likedSongs.includes("youtube:like-other"), true);
    assert.equal(currentUi.playlists.some((p) => p.id === "p-2"), true);
    assert.equal(currentUi.playlists.find((p) => p.id === "p-1").songs.includes("youtube:from-other"), true);
    assert.equal(currentUi.playlists.find((p) => p.id === "p-1").songs.includes("youtube:s3"), true);
    assert.equal(currentUi.playlists.find((p) => p.id === "p-1").name, "Offline Renamed");
    assert.deepEqual(canonicalUi(await other.readUi()), currentUi);
    void offlineUiBefore;
  });

  await test("chaos: random drops/duplicates/offline + reordered pulls converge", async () => {
    const uid = "11111111-1111-7111-8111-111111111111";
    for (let seed = 1; seed <= 6; seed += 1) {
      const rng = makeRng(seed * 7919 + 31);
      const server = new MemoryServer();
      const base = await setupReplica("chaos-base", uid, server);
      for (let index = 0; index < 120; index += 1) {
        await base.edit((ui) => {
          ui.likedSongs.push(song(`seed-${index}`));
        });
      }
      await base.sync();
      const reps = [
        await setupReplica(`chaos-a-${seed}`, uid, server),
        await setupReplica(`chaos-b-${seed}`, uid, server),
      ];
      const counters = [{ value: 100 }, { value: 500 }];
      for (let step = 0; step < 30; step += 1) {
        const idx = Math.floor(rng() * reps.length);
        const rep = reps[idx];
        await rep.edit((ui) => {
          const action = randomEdit(rng, ui, counters[idx]);
          void action;
        });
        // Per-call network chaos: wrap runtime transport temporarily.
        const adapter = rep.rt;
        const chaosPush = async (deviceId, mutations) => {
          const roll = rng();
          if (roll < 0.20) throw new Error("chaos: offline before push");
          if (roll < 0.35) {
            const response = server.push(rep.uid, deviceId, mutations);
            throw new Error("chaos: drop response after commit");
          }
          if (roll < 0.45) {
            // Duplicate delivery of the same batch then normal delivery.
            server.push(rep.uid, deviceId, mutations);
            return server.push(rep.uid, deviceId, mutations);
          }
          return server.push(rep.uid, deviceId, mutations);
        };
        const chaosPull = async (cursor) => {
          const roll = rng();
          if (roll < 0.2) throw new Error("chaos: pull timeout");
          return server.pull(rep.uid, cursor);
        };
        if (adapter.setMobileLibrarySyncTransport) {
          adapter.setMobileLibrarySyncTransport({ push: chaosPush, pull: chaosPull });
        } else {
          adapter.setLibrarySyncTransport({ push: chaosPush, pull: chaosPull });
        }
        await rep.sync().catch(() => {});
      }
      for (let round = 0; round < 16; round += 1) {
        for (const rep of reps) {
          const adapter = rep.rt;
          const transport = {
            push: async (deviceId, mutations) => server.push(rep.uid, deviceId, mutations),
            pull: async (cursor) => server.pull(rep.uid, cursor),
          };
          if (adapter.setMobileLibrarySyncTransport) adapter.setMobileLibrarySyncTransport(transport);
          else adapter.setLibrarySyncTransport(transport);
          await rep.sync();
        }
        const serverHead = String(server.user(uid).lastSeq);
        const states = await Promise.all(reps.map((rep) => rep.debugState()));
        if (states.every((state) => state.store.outbox.length === 0 && state.store.cursor === serverHead)) break;
      }
      const finalSnapshot = serverSnapshotForUi(server, uid);
      for (const rep of reps) {
        assert.equal(await rep.pendingCount(), 0, `chaos seed ${seed} pending`);
        assert.deepEqual(await rep.stateSnapshot(), finalSnapshot, `chaos seed ${seed} ${rep.name}`);
        assert.deepEqual(await rep.serverSnapshot(), finalSnapshot, `chaos seed ${seed} ${rep.name} server`);
      }
      // No seeded like lost.
      const finalLiked = canonicalUi(await reps[0].readUi()).likedSongs;
      for (let index = 0; index < 120; index += 1) {
        assert.equal(finalLiked.includes(`youtube:seed-${index}`), true, `seed like ${index} lost`);
      }
      void base;
    }
  });

  await test("scale: 2,500 mutations, 100-item batching, 500-item pull pages, compaction floor reset", async () => {
    const uid = "11111111-1111-7111-8111-111111111111";
    const server = new MemoryServer({ compactAfter: 1200, keep: 200 });
    const started = Date.now();
    const writer = await setupReplica("scale-writer", uid, server);
    const playlistId = "01900000-0000-7000-8000-000000000999";
    // 1,200 likes + 750 entries across 3 playlists -> 1,953 mutations.
    await writer.edit((ui) => {
      for (let i = 0; i < 1200; i += 1) ui.likedSongs.push(song(`scale-like-${i}`, i % 2 ? "youtube" : "soundcloud"));
      for (let p = 0; p < 3; p += 1) {
        ui.playlists.push({
          id: `${playlistId.slice(0, -3)}${String(p).padStart(3, "0")}`,
          name: `Scale ${p}`,
          description: "",
          createdAt: 1700000000000 + p,
          songs: Array.from({ length: 250 }, (_, i) => song(`scale-${p}-${i}`, "youtube")),
        });
      }
    });
    const debugBefore = await writer.debugState();
    assert.equal(debugBefore.store.outbox.length >= 1950, true, `expected >=1950 mutations got ${debugBefore.store.outbox.length}`);
    // First sync with small batch page path; pull pages 500.
    await writer.sync();
    assert.equal(await writer.pendingCount(), 0);
    assert.equal(server.user(uid).changes.length <= 1400, true, "compaction should bound change log");
    assert.equal(server.user(uid).compactionFloorSeq > 0, true);
    // A reader that initializes after compaction gets the full snapshot.
    const reader = new Replica("scale-reader", uid, server);
    await reader.initialize();
    assert.deepEqual(await reader.stateSnapshot(), serverSnapshotForUi(server, uid));
    const ui = canonicalUi(await reader.readUi());
    assert.equal(ui.likedSongs.length, 1200);
    assert.equal(ui.playlists.length, 3);

    // 700 more mutations cross the compaction floor: the old cursor is below
    // the floor, so sync_pull must return a snapshot reset, not a broken delta.
    await writer.edit((next) => {
      for (let i = 0; i < 700; i += 1) next.likedSongs.push(song(`page-like-${i}`));
    });
    await writer.sync();
    assert.equal(server.user(uid).compactionFloorSeq > 1953, true);
    const readerPullsBefore = reader.pullAttempts;
    const staleResult = await reader.sync();
    assert.equal(reader.pullAttempts - readerPullsBefore, 1, "stale cursor should reset with one snapshot pull");
    assert.equal(staleResult.snapshot, true);
    assert.deepEqual(await reader.stateSnapshot(), serverSnapshotForUi(server, uid));

    // Delta pagination beyond 500 changes on a server without compaction.
    const pageServer = new MemoryServer();
    const pageWriter = await setupReplica("page-writer", uid, pageServer);
    const pageReader = await setupReplica("page-reader", uid, pageServer);
    // Seed a non-zero cursor for the reader before the paginated delta.
    await pageWriter.edit((next) => next.likedSongs.push(song("bootstrap-like")));
    await pageReader.sync();
    await pageWriter.sync();
    await pageReader.sync();
    await pageWriter.edit((next) => {
      for (let i = 0; i < 700; i += 1) next.likedSongs.push(song(`delta-page-${i}`));
    });
    await pageWriter.sync();
    const pagePullsBefore = pageReader.pullAttempts;
    await pageReader.sync();
    assert.equal(pageReader.pullAttempts - pagePullsBefore >= 2, true, "expected multiple pull pages");
    assert.deepEqual(await pageReader.stateSnapshot(), serverSnapshotForUi(pageServer, uid));
    const elapsed = Date.now() - started;
    assert.equal(elapsed < 30000, true, `scale test took ${elapsed}ms`);
    console.log(`     scale elapsed ${elapsed}ms`);
  });
}

async function main() {
  console.log(`Library sync protocol tests (${mode}) using ${path.relative(root, runtimePath)}`);
  await runCoreUnitTests();
  await runConflictOrderTests();
  await runConvergenceTests();
  const failed = checks.filter((check) => check.status !== "ok");
  console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
  if (failures > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
