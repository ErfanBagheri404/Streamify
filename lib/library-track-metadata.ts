// Metadata resolution helpers extracted from the legacy snapshot sync module.
// Sync protocol lives in library-sync-runtime.ts / library-sync-core.ts; this
// module resolves placeholder track metadata after projection.
import { fetchWithRetry, getSoundCloudApiV2Base } from "../components/core/api";
import { pickBestImageUrl, sanitizeImageUrl } from "../components/core/image";
import type { Track } from "../contexts/PlayerContext";
import { buildProviderUrlCandidates, getProviderEndpoints } from "./provider-endpoints";
import { searchAPI } from "../modules/searchAPI";
import { StorageService, type Playlist } from "../utils/storage";

type TrackRef = {
  id: string;
  source: string;
};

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

export type RestoreCloudLibraryOptions = {
  deferTrackMetadataRefresh?: boolean;
  onLibraryHydrated?: () => void | Promise<void>;
  onSoundCloudRestricted?: (count: number) => void;
};
function normalizeString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function looksLikeBareMediaId(value: string, expectedId?: string): boolean {
  const normalized = normalizeString(value);
  if (!normalized) {
    return true;
  }

  if (
    expectedId &&
    normalized.toLowerCase() === normalizeString(expectedId).toLowerCase()
  ) {
    return true;
  }

  return (
    !/\s/.test(normalized) &&
    /^[A-Za-z0-9_-]{10,}$/.test(normalized) &&
    normalized.length <= 64
  );
}

function isPlaceholderTrackTitle(value: string): boolean {
  const normalized = normalizeString(value).toLowerCase();
  return (
    !normalized ||
    normalized === "unknown track" ||
    normalized === "unknown title" ||
    normalized === "untitled"
  );
}

function pickTrackTitle(
  candidates: unknown[],
  expectedId?: string,
  fallback = "Unknown Track",
): string {
  for (const candidate of candidates) {
    const normalized = normalizeString(candidate);
    if (
      isPlaceholderTrackTitle(normalized) ||
      looksLikeBareMediaId(normalized, expectedId)
    ) {
      continue;
    }

    return normalized;
  }

  return fallback;
}

function isPlaceholderArtistName(value: string): boolean {
  const normalized = normalizeString(value).toLowerCase();
  return (
    !normalized ||
    normalized === "unknown artist" ||
    normalized === "youtube" ||
    normalized === "jiosaavn" ||
    normalized === "soundcloud"
  );
}

function pickTrackArtist(
  candidates: unknown[],
  fallback = "Unknown Artist",
): string {
  for (const candidate of candidates) {
    const normalized = normalizeString(candidate);
    if (isPlaceholderArtistName(normalized)) {
      continue;
    }

    return normalized;
  }

  return fallback;
}

function normalizeNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function getTrackSource(track: Partial<Track>): string {
  if (typeof track.source === "string" && track.source.trim()) {
    return track.source.trim().toLowerCase();
  }
  if (track._isJioSaavn) {
    return "jiosaavn";
  }
  if (track._isSoundCloud) {
    return "soundcloud";
  }
  return "youtube";
}

function getTrackRefKey(ref: TrackRef): string {
  return `${ref.source}:${ref.id}`;
}

function getTrackKey(track: Partial<Track>): string {
  return `${getTrackSource(track)}:${normalizeString(track.id)}`;
}

function createTrackRef(track: Partial<Track>): TrackRef | null {
  const id = normalizeString(track.id);
  const source = getTrackSource(track);
  if (!id || !source) {
    return null;
  }
  return { id, source };
}

function dedupeTrackRefs(trackRefs: TrackRef[]): TrackRef[] {
  const seen = new Set<string>();
  const output: TrackRef[] = [];

  for (const trackRef of trackRefs) {
    const normalized = createTrackRef(trackRef);
    if (!normalized) {
      continue;
    }
    const key = getTrackRefKey(normalized);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    output.push(normalized);
  }

  return output;
}

function hasSnapshotData(snapshot: CloudLibrarySnapshot): boolean {
  return snapshot.playlists.length > 0 || snapshot.likedSongs.length > 0;
}

function normalizeTrack(track: Partial<Track>): Track {
  const source = getTrackSource(track);
  const normalizedId = normalizeString(track.id);
  return {
    id: normalizedId,
    title: pickTrackTitle([track.title], normalizedId),
    artist: pickTrackArtist([track.artist], source || "Unknown Artist"),
    artistId: normalizeString(track.artistId) || undefined,
    artistImage: normalizeString(track.artistImage) || undefined,
    artistSource: normalizeString(track.artistSource) || undefined,
    duration: normalizeNumber(track.duration) ?? undefined,
    thumbnail: sanitizeImageUrl(normalizeString(track.thumbnail)) || undefined,
    audioUrl: normalizeString(track.audioUrl) || undefined,
    url: normalizeString(track.url) || undefined,
    source,
    _isSoundCloud: source === "soundcloud" ? true : undefined,
    _isJioSaavn: source === "jiosaavn" ? true : undefined,
  };
}

export function hasPlaceholderTrackMetadata(track: Partial<Track>): boolean {
  const title = normalizeString(track.title);
  const artist = normalizeString(track.artist);
  const source = getTrackSource(track);
  const id = normalizeString(track.id);

  return Boolean(
    !title ||
    title.toLowerCase() === "unknown track" ||
    looksLikeBareMediaId(title, id) ||
    !artist ||
    artist.toLowerCase() === "unknown artist" ||
    artist.toLowerCase() === source.toLowerCase(),
  );
}

export function createPlaceholderTrack(ref: TrackRef): Track {
  return normalizeTrack({
    id: ref.id,
    source: ref.source,
    title: ref.id,
    artist: ref.source,
  });
}

function createRestoredTrackSnapshot(
  ref: TrackRef,
  knownTrack?: Track | null,
): Track {
  const placeholder = createPlaceholderTrack(ref);
  return knownTrack ? mergeTrack(placeholder, knownTrack) : placeholder;
}

function mergeTrack(
  primary: Partial<Track>,
  secondary?: Partial<Track> | null,
): Track {
  const primaryTrack = normalizeTrack(primary);
  const secondaryTrack = secondary ? normalizeTrack(secondary) : null;

  return normalizeTrack({
    ...secondaryTrack,
    ...primaryTrack,
    title: pickTrackTitle(
      [primaryTrack.title, secondaryTrack?.title],
      primaryTrack.id || secondaryTrack?.id,
    ),
    artist: pickTrackArtist(
      [primaryTrack.artist, secondaryTrack?.artist],
      getTrackSource(primaryTrack),
    ),
    artistId:
      normalizeString(primaryTrack.artistId) ||
      normalizeString(secondaryTrack?.artistId),
    artistImage:
      normalizeString(primaryTrack.artistImage) ||
      normalizeString(secondaryTrack?.artistImage),
    artistSource:
      normalizeString(primaryTrack.artistSource) ||
      normalizeString(secondaryTrack?.artistSource),
    thumbnail:
      normalizeString(primaryTrack.thumbnail) ||
      normalizeString(secondaryTrack?.thumbnail),
    audioUrl:
      normalizeString(primaryTrack.audioUrl) ||
      normalizeString(secondaryTrack?.audioUrl),
    url:
      normalizeString(primaryTrack.url) || normalizeString(secondaryTrack?.url),
    duration: primaryTrack.duration ?? secondaryTrack?.duration,
  });
}

function mergeTracks(
  primaryTracks: Track[],
  secondaryTracks: Track[],
): Track[] {
  const secondaryByKey = new Map<string, Track>();
  for (const track of secondaryTracks) {
    if (!normalizeString(track.id)) {
      continue;
    }
    secondaryByKey.set(getTrackKey(track), normalizeTrack(track));
  }

  const merged: Track[] = [];
  const seen = new Set<string>();

  for (const track of primaryTracks) {
    const key = getTrackKey(track);
    if (!normalizeString(track.id) || seen.has(key)) {
      continue;
    }
    seen.add(key);
    merged.push(mergeTrack(track, secondaryByKey.get(key)));
    secondaryByKey.delete(key);
  }

  for (const track of secondaryByKey.values()) {
    const key = getTrackKey(track);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    merged.push(normalizeTrack(track));
  }

  return merged;
}

function mergePlaylist(
  primary: Playlist,
  secondary?: Playlist | null,
): Playlist {
  const mergedTracks = mergeTracks(
    primary.tracks || [],
    secondary?.tracks || [],
  );
  return {
    id: normalizeString(primary.id),
    name:
      normalizeString(primary.name) ||
      normalizeString(secondary?.name) ||
      normalizeString(primary.id),
    description:
      normalizeString(primary.description) ||
      normalizeString(secondary?.description),
    createdAt:
      normalizeString(primary.createdAt) ||
      normalizeString(secondary?.createdAt) ||
      new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    thumbnail:
      normalizeString(primary.thumbnail) ||
      normalizeString(secondary?.thumbnail) ||
      normalizeString(mergedTracks[0]?.thumbnail),
    tracks: mergedTracks,
  };
}

function mergePlaylists(
  primaryPlaylists: Playlist[],
  secondaryPlaylists: Playlist[],
): Playlist[] {
  const secondaryById = new Map<string, Playlist>();
  for (const playlist of secondaryPlaylists) {
    secondaryById.set(normalizeString(playlist.id), playlist);
  }

  const merged: Playlist[] = [];
  const seen = new Set<string>();

  for (const playlist of primaryPlaylists) {
    const id = normalizeString(playlist.id);
    if (!id || seen.has(id)) {
      continue;
    }
    seen.add(id);
    merged.push(mergePlaylist(playlist, secondaryById.get(id)));
    secondaryById.delete(id);
  }

  for (const playlist of secondaryById.values()) {
    const id = normalizeString(playlist.id);
    if (!id || seen.has(id)) {
      continue;
    }
    seen.add(id);
    merged.push(mergePlaylist(playlist));
  }

  return merged;
}

function createCloudLibrarySnapshot(
  playlists: Playlist[],
  likedSongs: Track[],
): CloudLibrarySnapshot {
  return {
    playlists: playlists.map((playlist) => ({
      id: normalizeString(playlist.id),
      name: normalizeString(playlist.name),
      description: normalizeString(playlist.description),
      createdAt:
        normalizeNumber(Date.parse(normalizeString(playlist.createdAt))) ??
        Date.now(),
      songs: dedupeTrackRefs(
        (playlist.tracks || [])
          .map((track) => createTrackRef(track))
          .filter((track): track is TrackRef => Boolean(track)),
      ),
    })),
    likedSongs: dedupeTrackRefs(
      likedSongs
        .map((track) => createTrackRef(track))
        .filter((track): track is TrackRef => Boolean(track)),
    ),
  };
}

function pickBestImage(value: unknown): string | undefined {
  return pickBestImageUrl(value) || undefined;
}

function getJioSaavnRecords(payload: unknown): Record<string, any>[] {
  const queue: unknown[] = [payload];
  const seen = new Set<unknown>();
  const records: Record<string, any>[] = [];

  while (queue.length > 0) {
    const current = queue.shift();
    if (!current || typeof current !== "object" || seen.has(current)) {
      continue;
    }

    seen.add(current);

    if (Array.isArray(current)) {
      queue.push(...current);
      continue;
    }

    const record = current as Record<string, any>;
    if (Object.keys(record).length > 0) {
      records.push(record);
    }

    queue.push(
      record.data,
      record.song,
      record.songs,
      record.results,
      record.more_info,
    );
  }

  return records;
}

function pickJioSaavnTrackRecord(
  records: Record<string, any>[],
  ref: TrackRef,
): Record<string, any> | null {
  const expectedId = normalizeString(ref.id);

  for (const record of records) {
    const candidateId = normalizeString(
      record.id || record.songId || record.songid || record.identifier,
    );
    if (candidateId && candidateId === expectedId) {
      return record;
    }
  }

  for (const record of records) {
    if (
      normalizeString(record.name) ||
      normalizeString(record.title) ||
      normalizeString(record.song)
    ) {
      return record;
    }
  }

  return records[0] || null;
}

function scoreJioSaavnQuality(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }

  if (typeof value === "string") {
    const match = value.match(/(\d+)/);
    if (match) {
      return Number(match[1]);
    }
  }

  return 0;
}

function pickJioSaavnAudioUrl(
  record: Record<string, any> | null,
  knownTrack?: Track | null,
): string | undefined {
  if (!record) {
    return normalizeString(knownTrack?.audioUrl) || undefined;
  }

  const downloadCandidates = [
    record.downloadUrl,
    record.download_url,
    record.downloadLinks,
    record.more_info?.downloadUrl,
    record.more_info?.download_url,
  ].find((value) => Array.isArray(value));

  if (Array.isArray(downloadCandidates)) {
    const best = [...downloadCandidates]
      .map((entry) => (entry && typeof entry === "object" ? entry : {}))
      .sort(
        (left: any, right: any) =>
          scoreJioSaavnQuality(right.quality || right.bitrate || right.kbps) -
          scoreJioSaavnQuality(left.quality || left.bitrate || left.kbps),
      )
      .map(
        (entry: any) =>
          entry.url || entry.link || entry.downloadUrl || entry.download_url,
      )
      .find(Boolean);

    if (best) {
      return normalizeString(best).replace(/^http:/i, "https:") || undefined;
    }
  }

  return (
    normalizeString(
      record.media_url ||
        record.mediaUrl ||
        record.vlink ||
        record.preview_url ||
        record.url,
    ) ||
    normalizeString(knownTrack?.audioUrl) ||
    undefined
  );
}

function pickJioSaavnArtistName(
  record: Record<string, any> | null,
  knownTrack?: Track | null,
): string {
  if (!record) {
    return normalizeString(knownTrack?.artist) || "JioSaavn";
  }

  return (
    normalizeString(
      record.artists?.primary
        ?.map?.((artist: any) => artist?.name)
        ?.filter(Boolean)
        ?.join(", "),
    ) ||
    normalizeString(record.primaryArtists) ||
    normalizeString(record.primary_artists) ||
    normalizeString(record.singers) ||
    normalizeString(record.artist) ||
    normalizeString(knownTrack?.artist) ||
    "JioSaavn"
  );
}

async function fetchJioSaavnPayload(
  ref: TrackRef,
  knownTrack?: Track | null,
): Promise<any | null> {
  const providerEndpoints = await getProviderEndpoints();
  const apiBase = normalizeString(providerEndpoints.providers.jiosaavn.apiBase);
  if (!apiBase) {
    return null;
  }

  const candidates = new Set<string>();
  const addIdCandidates = (value: string) => {
    buildProviderUrlCandidates(apiBase, [
      `/api/songs/${encodeURIComponent(value)}`,
      `/songs/${encodeURIComponent(value)}`,
    ]).forEach((candidate) => candidates.add(candidate));
    buildProviderUrlCandidates(apiBase, ["/api/songs", "/songs"], {
      ids: value,
    }).forEach((candidate) => candidates.add(candidate));
  };
  const addLinkCandidates = (value: string) => {
    buildProviderUrlCandidates(apiBase, ["/api/songs", "/songs"], {
      link: value,
    }).forEach((candidate) => candidates.add(candidate));
  };

  const id = normalizeString(ref.id);
  const urlHint = normalizeString(knownTrack?.url);
  if (id) {
    addIdCandidates(id);
  }
  if (urlHint) {
    addLinkCandidates(urlHint);
    try {
      const parsed = new URL(urlHint);
      const token = parsed.pathname.split("/").filter(Boolean).pop();
      if (token) {
        addIdCandidates(token);
      }
    } catch {
      addIdCandidates(urlHint);
    }
  }

  for (const endpoint of candidates) {
    try {
      return await fetchWithRetry<any>(
        endpoint,
        {
          headers: {
            Accept: "application/json",
          },
        },
        2,
        600,
      );
    } catch {
      continue;
    }
  }

  return null;
}

async function resolveJioSaavnTrack(
  ref: TrackRef,
  knownTrack?: Track | null,
): Promise<Track> {
  try {
    const payload = await fetchJioSaavnPayload(ref, knownTrack);
    if (!payload) {
      throw new Error("Unable to fetch JioSaavn track payload");
    }

    const record = pickJioSaavnTrackRecord(getJioSaavnRecords(payload), ref);
    const primaryArtist = record?.artists?.primary?.[0];
    const image =
      pickBestImage(record?.image) ||
      pickBestImage(record?.images) ||
      pickBestImage(record?.more_info?.image) ||
      pickBestImage(primaryArtist?.image) ||
      knownTrack?.thumbnail;
    const audioUrl = pickJioSaavnAudioUrl(record, knownTrack);

    return mergeTrack(
      {
        id: ref.id,
        source: "jiosaavn",
        title: pickTrackTitle(
          [
            record?.name,
            record?.title,
            record?.song,
            record?.label,
            knownTrack?.title,
          ],
          ref.id,
        ),
        artist: pickJioSaavnArtistName(record, knownTrack),
        artistId:
          normalizeString(primaryArtist?.id) ||
          normalizeString(knownTrack?.artistId) ||
          undefined,
        artistImage:
          pickBestImage(primaryArtist?.image) || knownTrack?.artistImage,
        artistSource: "jiosaavn",
        duration:
          normalizeNumber(record?.duration) ??
          normalizeNumber(record?.more_info?.duration) ??
          knownTrack?.duration,
        thumbnail: image,
        audioUrl: normalizeString(audioUrl) || undefined,
        url:
          normalizeString(record?.url) ||
          normalizeString(record?.permalink_url) ||
          normalizeString(knownTrack?.url) ||
          undefined,
      },
      knownTrack,
    );
  } catch {
    return mergeTrack(
      {
        id: ref.id,
        source: "jiosaavn",
        title: knownTrack?.title || ref.id,
        artist: knownTrack?.artist || "JioSaavn",
      },
      knownTrack,
    );
  }
}

async function resolveYouTubeTrack(
  ref: TrackRef,
  knownTrack?: Track | null,
): Promise<Track> {
  try {
    const result = await searchAPI.getYouTubeVideoInfoWithFallback(ref.id);
    const data = (result?.data || null) as Record<string, unknown> | null;

    if (data?.title) {
      return mergeTrack(
        {
        id:
          normalizeString(data?.videoId) || normalizeString(data?.id) || ref.id,
        source: ref.source,
        title: pickTrackTitle([data?.title, knownTrack?.title], ref.id),
        artist:
          normalizeString(data?.author) ||
          normalizeString(data?.uploader) ||
          knownTrack?.artist,
        duration:
          normalizeNumber(data?.duration) ??
          normalizeNumber(data?.lengthSeconds) ??
          knownTrack?.duration,
        thumbnail:
          sanitizeImageUrl(normalizeString(data?.thumbnailUrl)) ||
          pickBestImage(data?.videoThumbnails) ||
          knownTrack?.thumbnail,
        url:
          normalizeString(data?.url) ||
          knownTrack?.url ||
          `https://www.youtube.com/watch?v=${encodeURIComponent(ref.id)}`,
      },
      knownTrack,
      );
    }
  } catch {}

  try {
    const { fetchBackendRoute } = await import("./backend-api");
    const videoResp = await fetchBackendRoute("/video", {
      searchParams: { id: ref.id, source: "youtube" },
    });
    const videoData: any = videoResp.ok
      ? await videoResp.json().catch(() => null)
      : null;
    if (videoData?.title) {
      return mergeTrack(
        {
          id: videoData.id || ref.id,
          source: ref.source,
          title: videoData.title,
          artist: videoData.artist || videoData.author || "YouTube",
          thumbnail: videoData.thumbnailUrl || videoData.thumbnail || undefined,
          duration:
            typeof videoData.lengthSeconds === "number"
              ? videoData.lengthSeconds
              : typeof videoData.duration === "number"
                ? videoData.duration
                : knownTrack?.duration,
          url: videoData.url || `https://www.youtube.com/watch?v=${encodeURIComponent(ref.id)}`,
        },
        knownTrack,
      );
    }
  } catch {}

  return mergeTrack(
    {
      id: ref.id,
      source: ref.source,
      title: knownTrack?.title || ref.id,
      artist: knownTrack?.artist || "YouTube",
      thumbnail:
        knownTrack?.thumbnail || sanitizeImageUrl(ref.id) || undefined,
    },
    knownTrack,
  );
}

const SOUNDCLOUD_CLIENT_ID = "gqKBMSuBw5rbN9rDRYPqKNvF17ovlObu";
const SOUNDCLOUD_RESTRICTED_MSG =
  "SoundCloud is restricted in your region. Use a VPN to access SoundCloud songs.";

function isSoundCloudRestrictedError(message: string): boolean {
  const lower = message.toLowerCase();
  return (
    lower.includes("restricted") ||
    lower.includes("403") ||
    lower.includes("forbidden") ||
    lower.includes("license") ||
    lower.includes("drm") ||
    lower.includes("encrypted") ||
    lower.includes("not available in your country")
  );
}

async function resolveSoundCloudTrack(
  ref: TrackRef,
  knownTrack?: Track | null,
): Promise<Track> {
  const apiV2Base = getSoundCloudApiV2Base();
  if (!apiV2Base) {
    return mergeTrack(
      {
        id: ref.id,
        source: "soundcloud",
        title: pickTrackTitle([knownTrack?.title], ref.id),
        artist: knownTrack?.artist || "SoundCloud",
      },
      knownTrack,
    );
  }

  try {
    const url = `${apiV2Base}/tracks/${encodeURIComponent(ref.id)}?client_id=${SOUNDCLOUD_CLIENT_ID}`;
    const data = await fetchWithRetry<any>(
      url,
      {
        headers: {
          Accept: "application/json",
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        },
      },
      1,
    );

    if (data && data.title) {
      const artwork = data.artwork_url
        ? data.artwork_url.replace("-large", "-original")
        : data.user?.avatar_url || null;
      // Build resolved track directly — bypass mergeTrack/normalizeTrack
      // which call pickTrackTitle and may strip the real title
      const resolved: Track = {
        id: ref.id,
        source: "soundcloud",
        _isSoundCloud: true,
        title: data.title,
        artist: data.user?.username || "SoundCloud",
        thumbnail: artwork ? sanitizeImageUrl(artwork) : undefined,
        duration:
          typeof data.duration === "number"
            ? Math.round(data.duration / 1000)
            : undefined,
        audioUrl: undefined,
        url: data.permalink_url || undefined,
        artistId: undefined,
        artistImage: undefined,
        artistSource: undefined,
      };
      // Merge knownTrack fields that resolved track doesn't have
      if (knownTrack) {
        if (!resolved.audioUrl && knownTrack.audioUrl)
          resolved.audioUrl = knownTrack.audioUrl;
        if (!resolved.thumbnail && knownTrack.thumbnail)
          resolved.thumbnail = knownTrack.thumbnail;
      }
      return resolved;
    }
  } catch (error: any) {
    const msg = error?.message || String(error);
    if (isSoundCloudRestrictedError(msg)) {
      console.warn("[CloudSync] SoundCloud restricted:", ref.id, msg);
    } else {
      console.warn("[CloudSync] SoundCloud resolve failed:", ref.id, msg);
    }
  }

  // Fallback via app backend (no VPN needed) — HF worker is outside Iran
  // and can reach api-v2.soundcloud.com even when the device cannot.
  try {
    const { fetchBackendRoute } = await import("./backend-api");
    const searchParams: Record<string, string> = {
      id: ref.id,
      source: "soundcloud",
    };
    if (knownTrack?.title) searchParams.title = knownTrack.title;
    if (knownTrack?.artist) searchParams.artist = knownTrack.artist;
    const videoResp = await fetchBackendRoute("/video", { searchParams });
    const videoData: any = videoResp.ok
      ? await videoResp.json().catch(() => null)
      : null;
    if (videoData && !videoData.error && videoData.title) {
      if (videoData.fallbackSource === "jiosaavn") {
        console.warn("[CloudSync] SC backend returned JioSaavn fallback, rejecting:", videoData.title);
      } else {
        const resolved: Track = {
          id: ref.id,
          source: "soundcloud",
          _isSoundCloud: true,
          title: videoData.title || knownTrack?.title || ref.id,
          artist: videoData.artist || videoData.author || knownTrack?.artist || "SoundCloud",
          thumbnail: videoData.thumbnailUrl
            ? sanitizeImageUrl(videoData.thumbnailUrl)
            : knownTrack?.thumbnail || undefined,
          duration:
            typeof videoData.lengthSeconds === "number"
              ? videoData.lengthSeconds
              : typeof videoData.duration === "number"
                ? videoData.duration
                : knownTrack?.duration,
          audioUrl: undefined,
          url: videoData.permalinkUrl || videoData.url || knownTrack?.url || undefined,
          artistId: undefined,
          artistImage: undefined,
          artistSource: undefined,
        } as Track;
        if (knownTrack) {
          if (!resolved.thumbnail && knownTrack.thumbnail)
            resolved.thumbnail = knownTrack.thumbnail;
          if (!resolved.duration && knownTrack.duration)
            resolved.duration = knownTrack.duration;
        }
        console.log("[CloudSync] SC backend fallback succeeded:", ref.id, resolved.title);
        return resolved;
      }
    }
  } catch (e: any) {
    console.warn("[CloudSync] SC backend fallback failed:", ref.id, e?.message || String(e));
  }

  // Last resort — return what we have
  return mergeTrack(
    {
      id: ref.id,
      source: "soundcloud",
      title: knownTrack?.title || ref.id,
      artist: knownTrack?.artist || "SoundCloud",
    },
    knownTrack,
  );
}

async function resolveCloudTrackRef(
  ref: TrackRef,
  knownTrack?: Track | null,
): Promise<Track> {
  if (ref.source === "jiosaavn") {
    return resolveJioSaavnTrack(ref, knownTrack);
  }

  if (ref.source === "youtube" || ref.source === "youtubemusic") {
    return resolveYouTubeTrack(ref, knownTrack);
  }

  if (ref.source === "soundcloud") {
    return resolveSoundCloudTrack(ref, knownTrack);
  }

  return mergeTrack(
    {
      id: ref.id,
      source: ref.source,
      title: pickTrackTitle([knownTrack?.title], ref.id),
      artist: knownTrack?.artist || ref.source,
    },
    knownTrack,
  );
}

function buildKnownTrackMap(tracks: Track[]): Map<string, Track> {
  const knownTracks = new Map<string, Track>();

  for (const track of tracks) {
    if (normalizeString(track.id)) {
      knownTracks.set(getTrackKey(track), normalizeTrack(track));
    }
  }

  return knownTracks;
}

async function mapWithConcurrencyLimit<T, R>(
  items: T[],
  limit: number,
  iterator: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let cursor = 0;

  const worker = async () => {
    while (cursor < items.length) {
      const current = cursor;
      cursor += 1;
      results[current] = await iterator(items[current], current);
    }
  };

  const workers = Array.from({ length: Math.min(limit, items.length) }, () =>
    worker(),
  );

  await Promise.all(workers);
  return results;
}

const METADATA_REFRESH_CONCURRENCY = 5;

export async function refreshStoredLibraryMetadata() {
  const [playlists, likedSongs, knownLocalTracks] = await Promise.all([
    StorageService.loadPlaylists(),
    StorageService.loadLikedSongs(),
    StorageService.loadKnownLibraryTracks(),
  ]);

  const knownTracks = buildKnownTrackMap([
    ...knownLocalTracks,
    ...likedSongs,
    ...playlists.flatMap((playlist) => playlist.tracks || []),
  ]);

  // Only refresh tracks that still need metadata AND whose known copy does not
  // already have usable metadata (title/artist/thumbnail). This avoids
  // hammering the network with a cache-existence check for every known track
  // before any metadata has loaded.
  const resolveIfNeeded = (track: Partial<Track>): TrackRef | null => {
    const ref = createTrackRef(track);
    if (!ref) {
      return null;
    }
    const known = knownTracks.get(getTrackRefKey(ref));
    if (known && !hasPlaceholderTrackMetadata(known)) {
      return null;
    }
    return ref;
  };

  const trackRefsToRefresh = dedupeTrackRefs([
    ...likedSongs
      .map((track) => resolveIfNeeded(track))
      .filter((track): track is TrackRef => Boolean(track)),
    ...playlists.flatMap((playlist) =>
      (playlist.tracks || [])
        .map((track) => resolveIfNeeded(track))
        .filter((track): track is TrackRef => Boolean(track)),
    ),
  ]);

  if (trackRefsToRefresh.length === 0) {
    return { refreshed: 0 };
  }

  const resolvedEntries = await mapWithConcurrencyLimit(
    trackRefsToRefresh,
    METADATA_REFRESH_CONCURRENCY,
    async (trackRef) =>
      [
        getTrackRefKey(trackRef),
        await resolveCloudTrackRef(
          trackRef,
          knownTracks.get(getTrackRefKey(trackRef)) || null,
        ),
      ] as const,
  );

  const resolvedByKey = new Map<string, Track>(resolvedEntries);
  if (resolvedByKey.size === 0) {
    return { refreshed: 0, soundcloudFailed: 0 };
  }

  // Count SoundCloud tracks that still have placeholder metadata
  let soundcloudFailed = 0;
  for (const [key, track] of resolvedByKey) {
    if (
      (track.source === "soundcloud" || track._isSoundCloud) &&
      (!track.title || track.title === track.id)
    ) {
      soundcloudFailed++;
    }
  }

  const nextPlaylists = playlists.map((playlist) => ({
    ...playlist,
    tracks: (playlist.tracks || []).map((track) => {
      const resolved = resolvedByKey.get(getTrackKey(track));
      return resolved ? mergeTrack(resolved, track) : track;
    }),
    updatedAt: new Date().toISOString(),
  }));
  const nextLikedSongs = likedSongs.map((track) => {
    const resolved = resolvedByKey.get(getTrackKey(track));
    return resolved ? mergeTrack(resolved, track) : track;
  });

  await Promise.all([
    StorageService.savePlaylists(nextPlaylists),
    StorageService.saveLikedSongs(nextLikedSongs),
  ]);

  return { refreshed: resolvedByKey.size, soundcloudFailed };
}
