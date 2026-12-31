/* Run: node tests/cloud-library-sync-regression.cjs
 *
 * Regression for the mobile cloud-library compatibility wrapper after the
 * operation-sync migration: it must delegate to the durable outbox runtime,
 * never write/delete whole library tables, and still work when the local
 * library is empty. Core convergence/idempotency tests live in
 * tests/library-sync-protocol.cjs and tests/library-sync-postgres.cjs.
 */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");

const root = path.resolve(__dirname, "..");
const failures = [];
let checks = 0;

async function check(name, fn) {
  checks += 1;
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (error) {
    failures.push({ name, error });
    console.log(`FAIL ${name}: ${error && error.stack}`);
  }
}

const readRepoFile = (rel) => fs.readFileSync(path.join(root, rel), "utf8");

// ---- stub runtime + Supabase client + StorageService -----------------------

const runtime = {
  accountId: null,
  initCalls: [],
  syncCalls: 0,
  counts: { playlists: 1, likes: 2 },
  pending: false,
  result: { pushed: 2, pulledChanges: 3, cursor: "42" },
  async initializeMobileLibrarySync(userId) {
    runtime.initCalls.push(userId);
    runtime.accountId = userId;
  },
  async syncMobileLibraryNow() {
    runtime.syncCalls += 1;
    return runtime.result;
  },
  async getMobileLibrarySyncAccountId() {
    return runtime.accountId;
  },
  async getMobileMaterializedLibraryCounts() {
    return { ...runtime.counts };
  },
  async hasPendingMobileLibrarySyncChanges() {
    return runtime.pending;
  },
};

let authUser = { id: "user-1" };
const supabase = {
  auth: {
    getUser: async () => ({ data: { user: authUser }, error: null }),
  },
  from() {
    throw new Error("legacy whole-table Supabase writes must not be used");
  },
};
const storage = { playlists: [], likedSongs: [] };
const StorageService = {
  async loadPlaylists() {
    return storage.playlists;
  },
  async loadLikedSongs() {
    return storage.likedSongs;
  },
};
const metadata = {
  hasPlaceholderTrackMetadata: () => false,
  refreshStoredLibraryMetadata: async () => {},
};

const stubs = {
  "../utils/storage": { StorageService },
  "./supabase/client": { getSupabaseClient: () => supabase },
  "./library-track-metadata": metadata,
  "./library-sync-runtime": runtime,
};

const js = ts.transpileModule(readRepoFile("lib/cloud-library-sync.ts"), {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2020,
    esModuleInterop: true,
  },
}).outputText;

const moduleUnderTest = { exports: {} };
new Function("require", "module", "exports", js)(
  (id) => {
    if (Object.prototype.hasOwnProperty.call(stubs, id)) {
      return stubs[id];
    }
    throw new Error(`unexpected import: ${id}`);
  },
  moduleUnderTest,
  moduleUnderTest.exports,
);
const wrapper = moduleUnderTest.exports;

function track(id, source = "youtube") {
  return { id, source, title: `Track ${id}` };
}

async function main() {
  await check("syncCloudLibrarySnapshot initializes account and delegates to runtime", async () => {
    runtime.accountId = null;
    runtime.initCalls = [];
    runtime.syncCalls = 0;
    runtime.pending = true;
    authUser = { id: "user-1" };
    const result = await wrapper.syncCloudLibrarySnapshot();
    assert.deepEqual(runtime.initCalls, ["user-1"]);
    assert.equal(runtime.syncCalls, 1);
    assert.deepEqual(result, {
      source: "cloud",
      syncedPlaylists: 1,
      syncedLikes: 2,
      pushed: 2,
      pulledChanges: 3,
      cursor: "42",
      pendingLocalChanges: true,
    });

    await wrapper.syncCloudLibrarySnapshot();
    assert.deepEqual(runtime.initCalls, ["user-1"], "same user is not reinitialized");
    assert.equal(runtime.syncCalls, 2);
  });

  await check("account switch reinitializes for the new user; signed-out skips init", async () => {
    runtime.accountId = "user-1";
    runtime.initCalls = [];
    authUser = { id: "user-2" };
    await wrapper.syncCloudLibrarySnapshot();
    assert.deepEqual(runtime.initCalls, ["user-2"]);

    runtime.initCalls = [];
    authUser = null;
    const result = await wrapper.syncCloudLibrarySnapshot();
    assert.deepEqual(runtime.initCalls, []);
    assert.equal(typeof result.cursor, "string");
  });

  await check("empty library still syncs (no old early-return skip)", async () => {
    authUser = { id: "user-1" };
    runtime.accountId = "user-1";
    runtime.counts = { playlists: 0, likes: 0 };
    runtime.syncCalls = 0;
    await wrapper.pushFullCloudLibrarySnapshot();
    assert.equal(runtime.syncCalls, 1);
    const result = await wrapper.syncCloudLibrarySnapshot();
    assert.equal(result.source, "empty");
    runtime.counts = { playlists: 1, likes: 2 };
  });

  await check("restoreCloudLibrary syncs then calls onLibraryHydrated", async () => {
    authUser = { id: "user-1" };
    runtime.accountId = "user-1";
    let hydrated = 0;
    const before = runtime.syncCalls;
    const result = await wrapper.restoreCloudLibrary(undefined, {
      onLibraryHydrated: () => {
        hydrated += 1;
      },
    });
    assert.equal(runtime.syncCalls, before + 1);
    assert.equal(hydrated, 1);
    assert.deepEqual(result, { restoredPlaylists: 1, restoredLikes: 2 });
  });

  await check("snapshot export normalizes local library and delegates pull", async () => {
    authUser = { id: "user-1" };
    runtime.accountId = "user-1";
    storage.playlists = [
      {
        id: "p1",
        name: "Mix",
        description: "Desc",
        createdAt: "2026-01-02T03:04:05Z",
        tracks: [track("s1", "YouTube"), { id: "", source: "youtube" }, track("s2", "SoundCloud")],
      },
      { id: "p2", name: "Empty", createdAt: "2026-01-03T00:00:00Z", tracks: [] },
    ];
    storage.likedSongs = [track("l1", "YOUTUBE"), { id: "  " }];
    const source = await wrapper.buildCurrentLocalLibrarySyncSource();
    assert.equal(source.playlists.length, 2);
    assert.equal(source.likedSongs.length, 2);
    assert.deepEqual(source.snapshot, {
      playlists: [
        {
          id: "p1",
          name: "Mix",
          description: "Desc",
          createdAt: Date.parse("2026-01-02T03:04:05Z"),
          songs: [
            { id: "s1", source: "youtube" },
            { id: "s2", source: "soundcloud" },
          ],
        },
        {
          id: "p2",
          name: "Empty",
          description: "",
          createdAt: Date.parse("2026-01-03T00:00:00Z"),
          songs: [],
        },
      ],
      likedSongs: [{ id: "l1", source: "youtube" }],
    });
    const pulled = await wrapper.pullCloudLibrarySnapshot();
    assert.deepEqual(pulled, source.snapshot);
  });

  await check("snapshot helpers and metadata re-exports stay compatible", async () => {
    const empty = { playlists: [], likedSongs: [] };
    assert.equal(wrapper.hasSnapshotDataExport(empty), false);
    assert.equal(
      wrapper.hasSnapshotDataExport({ playlists: [{ id: "p" }], likedSongs: [] }),
      true,
    );
    assert.equal(wrapper.hasPlaceholderTrackMetadata, metadata.hasPlaceholderTrackMetadata);
    assert.equal(wrapper.refreshStoredLibraryMetadata, metadata.refreshStoredLibraryMetadata);
    assert.equal(await wrapper.readLastSyncedCloudLibrarySnapshot(), null);
    await wrapper.saveLastSyncedCloudLibrarySnapshot({ playlists: [], likedSongs: [] });
    await wrapper.clearLastSyncedCloudLibrarySnapshot();
  });

  console.log(`\n${checks - failures.length}/${checks} checks passed`);
  if (failures.length > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
