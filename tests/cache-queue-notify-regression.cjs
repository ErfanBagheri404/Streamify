/* Run: node tests/cache-queue-notify-regression.cjs
 * Covers the cache-queue system notification added for issue #94:
 *   - copy for both locales (progress / cooldown / finished)
 *   - the post gate (text-diff + throttle + force transition bypass)
 *   - counter arithmetic and its clamps
 *   - PlayerContext wiring: one gated entry point, settings-off dismiss,
 *     locale read from a live ref, and per-run seeding
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const { test } = require('node:test');

const root = path.resolve(__dirname, '..');

function load(file) {
  const src = fs.readFileSync(path.join(root, file), 'utf8');
  const context = { exports: {}, console };
  vm.runInNewContext(
    ts.transpileModule(src, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    }).outputText,
    context,
  );
  return context.exports;
}

const notify = load('modules/cacheQueueNotify.ts');

/* ---------------- copy ---------------- */

test('en copy reports remaining count, cooldown, and completion', () => {
  const progress = notify.cacheQueueNotifyCopy({
    total: 40, remaining: 12, cooldownSeconds: 0, language: 'en',
  });
  assert.equal(progress.title, 'Caching liked songs');
  assert.equal(progress.body, '12 of 40 remaining');

  const cooldown = notify.cacheQueueNotifyCopy({
    total: 40, remaining: 12, cooldownSeconds: 180, language: 'en',
  });
  assert.match(cooldown.body, /batch cooldown/);

  const done = notify.cacheQueueNotifyCopy({
    total: 40, remaining: 0, cooldownSeconds: 0, language: 'en',
  });
  assert.equal(done.body, 'All songs cached');
});

test('fa copy is real Persian, not English passthrough', () => {
  const progress = notify.cacheQueueNotifyCopy({
    total: 40, remaining: 12, cooldownSeconds: 0, language: 'fa',
  });
  assert.equal(progress.title, 'در حال ذخیره‌سازی آهنگ‌های لایک‌شده');
  assert.match(progress.body, /باقی مانده/);
  assert.doesNotMatch(progress.body, /[A-Za-z]{3,}/);

  const done = notify.cacheQueueNotifyCopy({
    total: 40, remaining: 0, cooldownSeconds: 0, language: 'fa',
  });
  assert.equal(done.body, 'همه آهنگ‌ها ذخیره شدند');
});

test('cooldown copy never claims a remaining count (states are exclusive)', () => {
  const cooldown = notify.cacheQueueNotifyCopy({
    total: 40, remaining: 12, cooldownSeconds: 180, language: 'en',
  });
  assert.doesNotMatch(cooldown.body, /remaining/);
});

test('a finished run never shows "0 of 40 remaining"', () => {
  // Guard against the notification dismissing with progress-looking copy.
  const done = notify.cacheQueueNotifyCopy({
    total: 40, remaining: 0, cooldownSeconds: 0, language: 'en',
  });
  assert.doesNotMatch(done.body, /0 of/);
});

/* ---------------- cooldown formatting ---------------- */

test('formatCooldown keeps sub-minute values in seconds and rounds up', () => {
  assert.equal(notify.formatCooldown(0), '0s');
  assert.equal(notify.formatCooldown(45), '45s');
  assert.equal(notify.formatCooldown(61), '1m 1s');
  assert.equal(notify.formatCooldown(180), '3m');
});

/* ---------------- post gate ---------------- */

test('identical copy never reposts, even when forced', () => {
  const input = {
    next: '12 of 40 remaining', last: '12 of 40 remaining',
    lastPostedAt: 0, now: 999_999,
  };
  assert.equal(notify.shouldPostCacheNotification(input), false);
  assert.equal(notify.shouldPostCacheNotification({ ...input, force: true }), false);
});

test('first post lands immediately regardless of timestamp', () => {
  assert.equal(notify.shouldPostCacheNotification({
    next: '13 of 40 remaining', last: null, lastPostedAt: null, now: 5,
  }), true);
});

test('changed copy inside the throttle window is dropped', () => {
  assert.equal(notify.shouldPostCacheNotification({
    next: '12 of 40 remaining', last: '13 of 40 remaining',
    lastPostedAt: 10_000, now: 10_000 + notify.NOTIFY_MIN_INTERVAL_MS - 1,
  }), false);
});

test('the cooldown transition is not swallowed by the throttle', () => {
  // Entering a cooldown lands ~8s after the previous post (inter-track
  // delay); without force the "resuming in" line would silently vanish.
  const entered = notify.shouldPostCacheNotification({
    next: 'Resuming in 3m (batch cooldown)', last: '12 of 40 remaining',
    lastPostedAt: 10_000, now: 18_000, force: true,
  });
  assert.equal(entered, true);

  // Leaving it must land too, or the shade keeps the stale countdown.
  const exited = notify.shouldPostCacheNotification({
    next: '12 of 40 remaining', last: 'Resuming in 3m (batch cooldown)',
    lastPostedAt: 18_000, now: 20_000, force: true,
  });
  assert.equal(exited, true);
});

test('force never bypasses the text-diff requirement', () => {
  assert.equal(notify.shouldPostCacheNotification({
    next: '12 of 40 remaining', last: '12 of 40 remaining',
    lastPostedAt: 10_000, now: 20_000, force: true,
  }), false);
});

test('posts resume on their own once the throttle window elapses', () => {
  assert.equal(notify.shouldPostCacheNotification({
    next: '11 of 40 remaining', last: '12 of 40 remaining',
    lastPostedAt: 10_000,
    now: 10_000 + notify.NOTIFY_MIN_INTERVAL_MS,
  }), true);
});

/* ---------------- counters ---------------- */

test('remaining is total minus seeded cache minus this run', () => {
  const r = notify.cacheQueueCounters({ total: 40, finishedInRun: 10, alreadyCachedBeforeRun: 6 });
  assert.equal(r.total, 40);
  assert.equal(r.remaining, 24);
});

test('counters clamp instead of going negative', () => {
  const over = notify.cacheQueueCounters({ total: 5, finishedInRun: 50, alreadyCachedBeforeRun: 0 });
  assert.equal(over.total, 5);
  assert.equal(over.remaining, 0);
  // NaN / undefined from a broken caller must not produce NaN copy.
  const nan = notify.cacheQueueCounters({ total: undefined, finishedInRun: undefined, alreadyCachedBeforeRun: undefined });
  assert.equal(nan.total, 0);
  assert.equal(nan.remaining, 0);
});

test('an all-already-cached library reports zero remaining, no negative', () => {
  const r = notify.cacheQueueCounters({ total: 40, finishedInRun: 0, alreadyCachedBeforeRun: 40 });
  assert.equal(r.total, 40);
  assert.equal(r.remaining, 0);
});

/* ---------------- PlayerContext wiring ----------------
 * These read the real source. They exist because a green unit test on the
 * pure module says nothing about whether the queue ever calls it, or
 * whether the button that used to start caching is actually gone. */

const pc = fs.readFileSync(path.join(root, 'contexts/PlayerContext.tsx'), 'utf8');
const library = fs.readFileSync(path.join(root, 'components/screens/LibraryScreen.tsx'), 'utf8');

test('every notification post goes through the gated entry point', () => {
  // Raw calls from the queue would bypass the settings-off gate.
  const raw = pc.match(/void updateCacheNotification\(/g) || [];
  assert.equal(raw.length, 1, 'updateCacheNotification must only be called from postCacheNotification');
  assert.match(pc, /const postCacheNotification = useCallback\(/);
});

test('the entry point refuses to post once auto-caching is off', () => {
  const start = pc.indexOf('const postCacheNotification = useCallback(');
  assert.ok(start > -1, 'postCacheNotification missing');
  const end = pc.indexOf('\n  );', start);
  assert.ok(end > start, 'postCacheNotification end not found');
  const body = pc.slice(start, end);
  // The queue captures this callback, so reading `settings` here freezes the
  // switch at first render. A live ref makes a mid-run toggle take effect.
  assert.match(body, /if \(!cacheNotifyEnabledRef\.current\) \{/,
    'post must bail when the user turned auto-caching off');
  assert.doesNotMatch(body, /settings\.autoCacheLikedSongs/,
    'captured settings would freeze the auto-cache switch');
  assert.match(pc, /cacheNotifyEnabledRef\.current = settings\.autoCacheLikedSongs/,
    'the ref must follow the setting');
});

test('the queue dismisses the notification when it stops', () => {
  // Drain/abort path: finally must clear it or the shade keeps a stale
  // "caching" notice after the work ended.
  const start = pc.indexOf('const processLikedSongsCacheQueue');
  const depEnd = pc.indexOf('}, [resolveTrackStreamUrl', start);
  assert.ok(start > -1 && depEnd > start, 'queue callback seam missing');
  const queue = pc.slice(start, depEnd);
  const fin = queue.lastIndexOf('} finally {');
  assert.match(queue.slice(fin), /void dismissCacheNotification\(\);/);
});

test('settings-off toggles the notification away', () => {
  // The toggle effect, not the gate inside postCacheNotification.
  const start = pc.indexOf('const processLikedSongsCacheQueue');
  const depEnd = pc.indexOf('}, [resolveTrackStreamUrl', start);
  const idx = pc.indexOf('if (!settings.autoCacheLikedSongs) {', depEnd);
  assert.ok(idx > -1, 'settings-off branch missing');
  assert.match(pc.slice(idx, idx + 500), /dismissCacheNotification/);
});

test('queue reads locale from a live ref, not a captured settings object', () => {
  // The queue callback's deps do not include settings, so any settings read
  // inside it is frozen at first render. Locale travels through a ref.
  const start = pc.indexOf('const processLikedSongsCacheQueue');
  const depEnd = pc.indexOf('}, [resolveTrackStreamUrl', start);
  const queue = pc.slice(start, depEnd);
  assert.doesNotMatch(queue, /language: settings\.language/,
    'captured settings would freeze the notification locale');
  assert.doesNotMatch(queue, /settings\.language/);

  const postStart = pc.indexOf('const postCacheNotification = useCallback(');
  // The deps close on their own line. Do not key off the setting name: the
  // callback no longer depends on it, by design.
  const postEnd = pc.indexOf('\n  );', postStart);
  assert.ok(postEnd > postStart, 'postCacheNotification end not found');
  const post = pc.slice(postStart, postEnd);
  assert.match(post, /language: cacheNotifyLanguageRef\.current/,
    'the entry point must read locale from the ref');
  assert.match(pc, /cacheNotifyLanguageRef\.current = settings\.language/);
});

test('the run announces itself only after real cache work is found', () => {
  // The queue is polled every 130s; an empty scan must not post a sticky
  // notice that describes work which never starts.
  const start = pc.indexOf('const processLikedSongsCacheQueue');
  const end = pc.indexOf('}, [resolveTrackStreamUrl', start);
  const body = pc.slice(start, end);
  const seed = body.indexOf('if (!cacheRunSeededRef.current) {');
  assert.ok(seed > -1, 'seed block missing');
  const seedEnd = body.indexOf('\n    }', seed);
  const seedBlock = body.slice(seed, seedEnd > -1 ? seedEnd : body.length);
  assert.doesNotMatch(seedBlock, /postCacheNotification\(0, true\);/,
    'an empty scan must not announce a run');
  const noTrack = body.indexOf('if (!nextTrackToCache) {');
  const stream = body.indexOf('await resolveTrackStreamUrl(nextTrackToCache)');
  const announce = body.indexOf('if (!announcedRun) {');
  assert.ok(noTrack > -1 && stream > noTrack && announce > stream,
    'announce only after a track survived the scan and stream resolution');
  const afterStream = body.slice(stream, announce);
  const failedGuard = afterStream.search(
    /if \(!streamUrl \|\| streamUrl\.startsWith\("file:\/\/"\)\) \{[\s\S]*?continue;\s*\}/,
  );
  const abortedGuard = afterStream.search(
    /if \(controller\.signal\.aborted\) \{[\s\S]*?continue;\s*\}/,
  );
  assert.ok(failedGuard > -1 && abortedGuard > failedGuard,
    'failed and aborted resolutions must both skip before announcing');
  assert.match(body.slice(announce, announce + 120), /announcedRun = true;[\s\S]*postCacheNotification\(0, true\);/);
  const progressPost = body.indexOf('postCacheNotification(0, false);');
  assert.ok(progressPost > announce, 'entry post must come before the per-track post');
});

test('dismiss clears the native notification even after a JS reload', () => {
  const notifier = fs.readFileSync(path.join(root, 'modules/cacheQueueNotifier.ts'), 'utf8');
  const start = notifier.indexOf('export function dismissCacheNotification');
  const end = notifier.indexOf('/** Test seam', start);
  assert.ok(start > -1 && end > start, 'dismiss function seam missing');
  const body = notifier.slice(start, end);
  const code = notifier
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '');
  assert.doesNotMatch(code, /\bshown\b/,
    'module state resets after reload; it must not gate the native dismiss');
  assert.match(body,
    /try \{\s*await Notifications\.dismissNotificationAsync\(CACHE_NOTIFICATION_ID\);\s*await Notifications\.cancelScheduledNotificationAsync\(CACHE_NOTIFICATION_ID\);/,
    'a reload must unconditionally clear both the shade and queued notice');
  assert.doesNotMatch(code, /\bnotificationMayExist\b/,
    'no JS-memory liveness flag may skip the native dismiss');
  assert.doesNotMatch(body.slice(body.indexOf('async () => {'), body.indexOf('try {')),
    /\b(if|return)\b/,
    'dismiss must not bail out before asking the OS to clear');
});

test('posts and dismissals are serialized so a stale dismiss cannot win', () => {
  const notifier = fs.readFileSync(path.join(root, 'modules/cacheQueueNotifier.ts'), 'utf8');
  // Both entry points must go through one ordered queue. Otherwise a dismiss
  // can start first, a new run can post, and the dismiss's cancel lands last.
  const serialized = notifier.match(/return enqueueNotificationOperation\(async \(\) => \{/g) || [];
  assert.equal(serialized.length, 2,
    'update and dismiss must both run on the notification queue');
  assert.match(notifier, /const run = notificationOperation\.then\(operation, operation\);/,
    'operations must preserve call order');
});

test('counters are seeded once per run, then reset on exit', () => {
  const idx = pc.indexOf('const processLikedSongsCacheQueue');
  const end = pc.indexOf('}, [resolveTrackStreamUrl', idx);
  const body = pc.slice(idx, end);
  assert.match(body, /if \(!cacheRunSeededRef\.current\) \{/, 'seed guard missing');
  assert.match(body, /cacheRunFinishedRef\.current \+= 1;/, 'no per-track progress');
  const finallyIdx = body.lastIndexOf('} finally {');
  assert.match(body.slice(finallyIdx), /cacheRunSeededRef\.current = false;/,
    'a stale seed would corrupt the next run');
});

/* ---------------- issue #94 acceptance ---------------- */

test('the Library no longer renders a manual cache-download button', () => {
  assert.doesNotMatch(library, /startCacheQueue/,
    'Library must not offer a manual download button');
  assert.doesNotMatch(library, /cloud-download-outline/);
});

test('auto-caching defaults to on (issue #94 makes the queue automatic)', () => {
  const settings = fs.readFileSync(path.join(root, 'lib/app-settings.ts'), 'utf8');
  assert.match(settings, /autoCacheLikedSongs: true,/);
  assert.doesNotMatch(settings, /autoCacheLikedSongs: false,/);
});

test('android declares POST_NOTIFICATIONS and the plugin is configured', () => {
  const app = fs.readFileSync(path.join(root, 'app.json'), 'utf8');
  assert.match(app, /POST_NOTIFICATIONS/);
  assert.match(app, /"expo-notifications"/);
});

test('the notification module never throws into the cache loop', () => {
  // Permission denied / dev client without notifications must not stop caching:
  // every exit path of updateCacheNotification has to swallow, not rethrow.
  const src = fs.readFileSync(path.join(root, 'modules/cacheQueueNotifier.ts'), 'utf8');
  const start = src.indexOf('export function updateCacheNotification');
  const end = src.indexOf('export function dismissCacheNotification', start);
  const body = src.slice(start, end);
  assert.ok(start > -1 && end > start, 'updateCacheNotification seam missing');
  assert.match(body, /catch \(error\)/, 'a rejected notification promise would break the queue');
  assert.doesNotMatch(body, /throw /, 'rethrowing would propagate into the cache queue');
  assert.match(body, /await ensureCacheNotificationPermission\(\)/);
  // Same rule for the dismiss path.
  const dstart = end;
  const dend = src.indexOf('Test seam', dstart);
  const dbody = src.slice(dstart, dend > -1 ? dend : src.length);
  assert.doesNotMatch(dbody, /throw /, 'dismiss must not throw either');
});

/* ---------------- resume-on-open acceptance ---------------- */

const queueBody = (() => {
  const start = pc.indexOf('const processLikedSongsCacheQueue');
  const end = pc.indexOf('}, [resolveTrackStreamUrl', start);
  return start > -1 && end > start ? pc.slice(start, end) : '';
})();

test('opening the app restarts the queue once liked songs are hydrated', () => {
  // The library loads asynchronously; the queue must fire when the list lands,
  // not only when the phone comes back to the foreground.
  const idx = pc.indexOf('const hasMissingMetadata = likedSongs.some(');
  assert.ok(idx > -1, 'metadata gate missing');
  const tail = pc.slice(idx, idx + 900);
  assert.match(tail, /void processLikedSongsCacheQueue\(\);/,
    'the likedSongs effect never starts the queue');
  assert.match(tail, /!hasMissingMetadata/,
    'the queue must wait for real metadata before downloading');
});

test('returning to the foreground resumes the queue', () => {
  const start = pc.indexOf("AppState.addEventListener(\"change\"");
  assert.ok(start > -1, 'no AppState listener');
  const body = pc.slice(start, start + 400);
  assert.match(body, /nextAppState === "active"/);
  assert.match(body, /void processLikedSongsCacheQueue\(\);/);
});

test('a drained queue is retried on a slow interval, not a tight loop', () => {
  const m = pc.match(/setInterval\(\(\) => \{\s*void processLikedSongsCacheQueue\(\);\s*\}, (\d+_?\d*)\)/);
  assert.ok(m, 'no retry interval around the queue');
  const ms = Number(m[1].replace(/_/g, ''));
  assert.ok(ms >= 60_000, `retry interval too aggressive: ${ms}ms`);
});

test('the queue never spends metered data on background caching', () => {
  assert.match(queueBody, /getCachedNetwork\(\)/);
  assert.match(queueBody, /net === "cellular" \|\| net === "unknown"/);
});

test('the queue yields while a track is playing', () => {
  assert.match(queueBody, /while \(isPlayingRef\.current\)/);
  // It must re-check the stop flag inside the wait, or a stopped queue would
  // keep sleeping forever.
  assert.match(queueBody, /if \(!isCacheQueueProcessingRef\.current\)/);
});

test('already-cached tracks are never re-downloaded', () => {
  assert.match(queueBody, /r\.info\.isFullyCached \|\| r\.info\.isDownloading/);
  assert.match(queueBody, /attemptedTrackIds\.add\(r\.track\.id\)/);
});

test('the scan is batched and yields between batches', () => {
  assert.match(queueBody, /const SCAN_BATCH = 10;/);
  assert.match(queueBody, /setTimeout\(\(\) => resolve\(\), 400\)/);
});

test('a finished track is enforced against the storage budget', () => {
  assert.match(queueBody, /enforceAudioCacheBudget\(/);
  assert.match(queueBody, /settings\.audioCacheCapMb/);
});
