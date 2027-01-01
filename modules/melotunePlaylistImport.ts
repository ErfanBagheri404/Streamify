/**
 * melotunePlaylistImport.ts
 *
 * TypeScript port of Melotune's external playlist parser, page fetcher and
 * track matcher (Harshshah6/SaavnMp3-Android).
 *
 * MIT License
 * Copyright (c) 2024 Harsh S Shah
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 *
 * See THIRD_PARTY_NOTICES.md for the upstream source and license text.
 *
 * The parsers are pure and network-free so they can be exercised under Node;
 * network I/O is isolated in fetchPlaylistFromUrl and accepts an optional
 * fetch implementation. No unofficial JioSaavn API is used here: matched
 * seeds are resolved by Streamify's own YouTube Music search.
 */

export type MelotuneSource =
  | "spotify"
  | "applemusic"
  | "youtubemusic"
  | "amazonmusic"
  | "csv_or_text"
  | "generic";

export interface ImportedTrackSeed {
  title: string;
  artist: string;
}

export interface ParsedExternalPlaylist {
  title: string;
  source: MelotuneSource;
  coverUrl: string | null;
  tracks: ImportedTrackSeed[];
}

export const MELOTUNE_SOURCE_LABELS: Record<MelotuneSource, string> = {
  spotify: "Spotify",
  applemusic: "Apple Music",
  youtubemusic: "YouTube Music",
  amazonmusic: "Amazon Music",
  csv_or_text: "Playlist File / Text",
  generic: "Playlist Link",
};

export class PlaylistImportBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PlaylistImportBlockedError";
  }
}

export interface MelotuneFetchOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface MatchCandidate {
  id: string;
  title: string;
  artist?: string;
  duration?: number;
  thumbnail?: string;
}

export interface MatchProgress {
  processed: number;
  matched: number;
  total: number;
  currentTrack: string;
}

export interface MatchedTrack {
  seed: ImportedTrackSeed;
  candidate: MatchCandidate;
  score: number;
}

export interface TrackMatchResult {
  matches: MatchedTrack[];
  unmatched: ImportedTrackSeed[];
}

const DEFAULT_TIMEOUT_MS = 20000;
const MIN_MATCH_SCORE = 25;
const DEFAULT_MATCH_CONCURRENCY = 4;

const DESKTOP_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

function isRecord(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function safeJsonParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

// ---- URL / source detection ------------------------------------------------

export function extractFirstHttpUrl(input: string): string | null {
  const match = String(input || "").match(/https?:\/\/[^\s<>"')]+/i);
  if (!match) return null;
  return match[0].replace(/[.,;]+$/, "");
}

export function detectSource(urlOrText: string): MelotuneSource {
  const url = extractFirstHttpUrl(urlOrText);
  if (!url) return "csv_or_text";
  let host = "";
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return "generic";
  }
  if (host.includes("spotify.") || host.includes("spoti.fi")) return "spotify";
  if (host.includes("music.apple.com")) return "applemusic";
  if (host.includes("youtube.com") || host.includes("youtu.be")) {
    return "youtubemusic";
  }
  if (host.includes("amazon.") || host.includes("amzn.to")) {
    return "amazonmusic";
  }
  return "generic";
}

export function extractSpotifyEntity(
  url: string,
): [string, string] | null {
  let path = "";
  try {
    path = new URL(url).pathname;
  } catch {
    return null;
  }
  const match = path.match(/\/(playlist|album|track)\/([A-Za-z0-9]+)/);
  return match ? [match[1], match[2]] : null;
}

export function extractYouTubePlaylistId(url: string): string | null {
  let query = "";
  try {
    query = new URL(url).search;
  } catch {
    const raw = String(url || "");
    const qIndex = raw.indexOf("?");
    query = qIndex >= 0 ? raw.slice(qIndex) : "";
  }
  const rawQuery = query.replace(/^\?/, "");
  for (const part of rawQuery.split("&")) {
    if (part.toLowerCase().startsWith("list=")) {
      const value = part.slice(5);
      if (value.trim()) return value;
    }
  }
  return null;
}

// ---- Scoring / normalization ----------------------------------------------

export function normalizeForMatch(input: string): string {
  return String(input || "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function unescapeHtml(input: string): string {
  let result = String(input || "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&#x27;/g, "'")
    .replace(/&nbsp;/g, " ");
  result = result.replace(/&#(\d+);/g, (value, digits: string) => {
    const code = Number(digits);
    return Number.isFinite(code) && code > 0 && code <= 0x10ffff
      ? String.fromCodePoint(code)
      : value;
  });
  result = result.replace(/&#x([0-9a-fA-F]+);/g, (value, digits: string) => {
    const code = parseInt(digits, 16);
    return Number.isFinite(code) && code > 0 && code <= 0x10ffff
      ? String.fromCodePoint(code)
      : value;
  });
  return result;
}

/** Removes noisy video/remaster tags so catalog search hits accurately. */
export function cleanTrackTitle(raw: string): string {
  let result = unescapeHtml(String(raw || "")).trim();
  result = result.replace(
    /\s*[\(\[](?:(?:official\s+)?(?:music\s+)?(?:video|audio|lyric\s+video|lyrics?\s+video|visualizer)|lyrics?|hd|4k|8k|full\s*song|remastered(?:\s*\d{4})?)[\)\]]/gi,
    "",
  );
  result = result.replace(
    /\s*[\(\[](?:feat\.?|ft\.?|featuring)\s+[^\])]+[\)\]]/gi,
    "",
  );
  return result.replace(/\s+/g, " ").trim();
}

export function cleanArtist(raw: string): string {
  let result = unescapeHtml(String(raw || "")).trim();
  result = result.replace(/\s*-\s*Topic$/i, "");
  result = result.replace(/VEVO$/i, "");
  return result.replace(/\s+/g, " ").trim();
}

export function deduplicateTracks(
  tracks: ImportedTrackSeed[],
): ImportedTrackSeed[] {
  const seen = new Set<string>();
  const result: ImportedTrackSeed[] = [];
  for (const track of tracks) {
    if (!track.title.trim()) continue;
    const key = `${track.title.toLowerCase()}|${track.artist.toLowerCase()}`;
    if (!seen.has(key)) {
      seen.add(key);
      result.push(track);
    }
  }
  return result;
}

// ---- HTML / JSON extraction helpers ---------------------------------------

function extractScriptById(html: string, id: string): string | null {
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(
    `<script[^>]*id=["']${escaped}["'][^>]*>([\\s\\S]*?)<\\/script>`,
    "i",
  );
  const match = html.match(pattern);
  const value = match?.[1]?.trim();
  return value || null;
}

function extractAssignedJsonObject(
  html: string,
  prefix: string,
): string | null {
  const idx = html.indexOf(prefix);
  if (idx < 0) return null;
  const start = html.indexOf("{", idx + prefix.length);
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = start; i < html.length; i += 1) {
    const ch = html[i];
    if (escape) {
      escape = false;
      continue;
    }
    if (ch === "\\" && inString) {
      escape = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (!inString) {
      if (ch === "{") depth += 1;
      else if (ch === "}") {
        depth -= 1;
        if (depth === 0) return html.slice(start, i + 1);
      }
    }
  }
  return null;
}

function extractOgTitle(html: string): string | null {
  const meta =
    html.match(
      /<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i,
    )?.[1] ??
    html.match(
      /<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:title["']/i,
    )?.[1] ??
    html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1];
  if (!meta) return null;
  const title = unescapeHtml(meta).trim();
  return title || null;
}

function extractOgImage(html: string): string | null {
  const image =
    html.match(
      /<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i,
    )?.[1] ??
    html.match(
      /<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i,
    )?.[1];
  if (!image) return null;
  return unescapeHtml(image).trim() || null;
}

function parseMetaSongTags(html: string): ImportedTrackSeed[] {
  const results: ImportedTrackSeed[] = [];
  const patterns = [
    /<meta[^>]+(?:name|property)=["'](?:twitter:)?audio:title["'][^>]+content=["']([^"']+)["']/gi,
    /<meta[^>]+content=["']([^"']+)["'][^>]+(?:name|property)=["'](?:twitter:)?audio:title["']/gi,
  ];
  for (const pattern of patterns) {
    for (const match of html.matchAll(pattern)) {
      const title = cleanTrackTitle(unescapeHtml(match[1]));
      if (title) results.push({ title, artist: "" });
    }
  }
  return results;
}

function extractJsonLdObjects(html: string): Record<string, any>[] {
  const blocks: Record<string, any>[] = [];
  const regex =
    /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  for (const match of html.matchAll(regex)) {
    const parsed = safeJsonParse(match[1].trim());
    if (parsed === undefined) continue;
    const candidates = Array.isArray(parsed) ? parsed : [parsed];
    for (const candidate of candidates) {
      if (isRecord(candidate)) blocks.push(candidate);
    }
  }
  return blocks;
}

function extractArtistFromJsonLd(obj: Record<string, any>): string {
  const byArtist = obj.byArtist;
  if (typeof byArtist === "string") return byArtist;
  if (isRecord(byArtist) && typeof byArtist.name === "string") {
    return byArtist.name;
  }
  if (Array.isArray(byArtist)) {
    return byArtist
      .map((entry) => (isRecord(entry) ? asString(entry.name) : undefined))
      .filter((name): name is string => Boolean(name))
      .join(", ");
  }
  const description = typeof obj.description === "string" ? obj.description : "";
  const match = description.match(/\bby\s+([^·•|]+)/i);
  return match?.[1]?.trim() || "";
}

function extractImageValue(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (isRecord(value) && typeof value.url === "string") return value.url;
  if (Array.isArray(value)) {
    for (const entry of value) {
      const found = extractImageValue(entry);
      if (found) return found;
    }
  }
  return null;
}

export function parseJsonLdOrMetaHtml(
  html: string,
  source: MelotuneSource,
): ParsedExternalPlaylist | null {
  for (const obj of extractJsonLdObjects(html)) {
    const type = typeof obj["@type"] === "string" ? obj["@type"] : "";
    if (
      type.toLowerCase().includes("musicplaylist") ||
      type.toLowerCase().includes("musicalbum") ||
      Object.prototype.hasOwnProperty.call(obj, "track") ||
      Object.prototype.hasOwnProperty.call(obj, "itemListElement")
    ) {
      const title = unescapeHtml(
        asString(obj.name) ||
          extractOgTitle(html) ||
          `${MELOTUNE_SOURCE_LABELS[source]} Playlist`,
      );
      const cover = extractImageValue(obj.image) || extractOgImage(html);
      const trackArr = Array.isArray(obj.track)
        ? obj.track
        : Array.isArray(obj.itemListElement)
          ? obj.itemListElement
          : null;
      if (trackArr?.length) {
        const seeds: ImportedTrackSeed[] = [];
        for (const itemEl of trackArr) {
          if (!isRecord(itemEl)) continue;
          const rawItem = isRecord(itemEl.item) ? itemEl.item : itemEl;
          const trackName = asString(rawItem.name) ?? asString(rawItem.title);
          if (!trackName) continue;
          const titleText = unescapeHtml(trackName).trim();
          const artist = extractArtistFromJsonLd(rawItem);
          if (titleText) {
            seeds.push({
              title: cleanTrackTitle(titleText),
              artist: cleanArtist(artist),
            });
          }
        }
        if (seeds.length) {
          return {
            title: title.trim(),
            source,
            coverUrl: cover,
            tracks: deduplicateTracks(seeds),
          };
        }
      }
    }
  }

  const metaSongs = parseMetaSongTags(html);
  if (metaSongs.length) {
    const title = unescapeHtml(
      extractOgTitle(html) || `${MELOTUNE_SOURCE_LABELS[source]} Playlist`,
    );
    return {
      title: title.trim(),
      source,
      coverUrl: extractOgImage(html),
      tracks: deduplicateTracks(metaSongs),
    };
  }
  return null;
}

// ---- Platform parsers ------------------------------------------------------

export function parseSpotifyHtml(html: string): ParsedExternalPlaylist | null {
  const nextDataRaw = extractScriptById(html, "__NEXT_DATA__");
  if (nextDataRaw) {
    const root = safeJsonParse(nextDataRaw);
    if (isRecord(root)) {
      const entity = root?.props?.pageProps?.state?.data?.entity;
      if (isRecord(entity)) {
        const title =
          asString(entity.name) ||
          asString(entity.title) ||
          extractOgTitle(html) ||
          "Spotify Playlist";
        const cover =
          extractImageValue(entity.coverArt?.sources) || extractOgImage(html);
        const trackList = Array.isArray(entity.trackList)
          ? entity.trackList
          : [];
        const seeds: ImportedTrackSeed[] = [];
        for (const el of trackList) {
          if (!isRecord(el)) continue;
          const trackTitle = asString(el.title)?.trim() || "";
          const artist = asString(el.subtitle)?.trim() || "";
          if (trackTitle) {
            seeds.push({
              title: cleanTrackTitle(trackTitle),
              artist: cleanArtist(artist),
            });
          }
        }
        if (seeds.length) {
          return {
            title: title.trim(),
            source: "spotify",
            coverUrl: cover,
            tracks: deduplicateTracks(seeds),
          };
        }
      }
    }
  }

  const entityJson = extractAssignedJsonObject(html, "Spotify.Entity =");
  if (entityJson) {
    const root = safeJsonParse(entityJson);
    if (isRecord(root)) {
      const title =
        asString(root.name) ||
        extractOgTitle(html) ||
        "Spotify Playlist";
      const cover =
        extractImageValue(root.images) || extractOgImage(html);
      const items = Array.isArray(root.tracks?.items)
        ? root.tracks.items
        : [];
      const seeds: ImportedTrackSeed[] = [];
      for (const el of items) {
        if (!isRecord(el)) continue;
        const trackObj = isRecord(el.track) ? el.track : el;
        const trackTitle = asString(trackObj.name)?.trim() || "";
        const artists = Array.isArray(trackObj.artists)
          ? trackObj.artists
              .map((entry: unknown) =>
                isRecord(entry) ? asString(entry.name) : undefined,
              )
              .filter((name: string | undefined): name is string => Boolean(name))
              .join(", ")
          : "";
        if (trackTitle) {
          seeds.push({
            title: cleanTrackTitle(trackTitle),
            artist: cleanArtist(artists),
          });
        }
      }
      if (seeds.length) {
        return {
          title: title.trim(),
          source: "spotify",
          coverUrl: cover,
          tracks: deduplicateTracks(seeds),
        };
      }
    }
  }

  return parseJsonLdOrMetaHtml(html, "spotify");
}

function collectAppleTracksFromJson(
  el: unknown,
  out: ImportedTrackSeed[],
): void {
  if (Array.isArray(el)) {
    for (const entry of el) collectAppleTracksFromJson(entry, out);
    return;
  }
  if (!isRecord(el)) return;
  const hasTitle = "title" in el || "songName" in el;
  const hasArtistOrDuration =
    "subtitleLinks" in el || "artistName" in el || "duration" in el;
  if (hasTitle && hasArtistOrDuration) {
    const rawTitle = asString(el.title) ?? asString(el.songName);
    const subtitleArtists = Array.isArray(el.subtitleLinks)
      ? el.subtitleLinks
          .map((entry: unknown) =>
            isRecord(entry) ? asString(entry.title) : undefined,
          )
          .filter((name: string | undefined): name is string => Boolean(name))
          .join(", ")
      : "";
    const artist =
      subtitleArtists || asString(el.artistName) || "";
    if (rawTitle?.trim()) {
      out.push({
        title: cleanTrackTitle(rawTitle),
        artist: cleanArtist(artist),
      });
    }
    return;
  }
  for (const value of Object.values(el)) {
    collectAppleTracksFromJson(value, out);
  }
}

function findHeaderTitleInJson(el: unknown): string | null {
  if (Array.isArray(el)) {
    for (const child of el) {
      const found = findHeaderTitleInJson(child);
      if (found) return found;
    }
    return null;
  }
  if (!isRecord(el)) return null;
  const ogTitle = asString(el.seoData?.ogTitle);
  if (ogTitle) return ogTitle;
  const itemKind = asString(el.itemKind)?.toLowerCase();
  if ((itemKind === "playlist" || itemKind === "album") && asString(el.title)) {
    return asString(el.title) || null;
  }
  for (const value of Object.values(el)) {
    const found = findHeaderTitleInJson(value);
    if (found) return found;
  }
  return null;
}

function findArtworkUrlInJson(el: unknown): string | null {
  if (Array.isArray(el)) {
    for (const child of el) {
      const found = findArtworkUrlInJson(child);
      if (found) return found;
    }
    return null;
  }
  if (!isRecord(el)) return null;
  const artwork = asString(el.artwork?.url);
  if (artwork?.trim()) {
    return artwork
      .replace("{w}", "500")
      .replace("{h}", "500")
      .replace("{f}", "jpg");
  }
  for (const value of Object.values(el)) {
    const found = findArtworkUrlInJson(value);
    if (found) return found;
  }
  return null;
}

export function parseAppleMusicHtml(html: string): ParsedExternalPlaylist | null {
  const jsonLd = parseJsonLdOrMetaHtml(html, "applemusic");
  if (jsonLd) return jsonLd;

  const serverDataRaw = extractScriptById(html, "serialized-server-data");
  if (serverDataRaw) {
    const root = safeJsonParse(serverDataRaw);
    if (root !== undefined) {
      const title =
        findHeaderTitleInJson(root) ||
        extractOgTitle(html) ||
        "Apple Music Playlist";
      const cover = findArtworkUrlInJson(root) || extractOgImage(html);
      const seeds: ImportedTrackSeed[] = [];
      collectAppleTracksFromJson(root, seeds);
      const deduped = deduplicateTracks(seeds);
      if (deduped.length) {
        return {
          title: title.trim(),
          source: "applemusic",
          coverUrl: cover,
          tracks: deduped,
        };
      }
    }
  }
  return null;
}

function extractYouTubeRunsText(el: unknown): string | null {
  if (!isRecord(el)) return null;
  const simple = asString(el.simpleText);
  if (simple) return simple;
  if (!Array.isArray(el.runs)) return null;
  const text = el.runs
    .map((run: unknown) => (isRecord(run) ? asString(run.text) ?? "" : ""))
    .join("");
  return text.trim() ? text : null;
}

function parseYouTubeTitleAndArtist(
  rawTitle: string,
  rawChannel: string,
): ImportedTrackSeed {
  const cleanedChannel = cleanArtist(rawChannel);
  const sepMatch = rawTitle.match(/\s+[–—-]\s+/);
  if (sepMatch && sepMatch.index !== undefined) {
    const left = cleanArtist(rawTitle.slice(0, sepMatch.index));
    const right = cleanTrackTitle(
      rawTitle.slice(sepMatch.index + sepMatch[0].length),
    );
    if (left && right) return { title: right, artist: left };
  }
  return { title: cleanTrackTitle(rawTitle), artist: cleanedChannel };
}

function collectYouTubeTracksFromJson(
  el: unknown,
  out: ImportedTrackSeed[],
): void {
  if (Array.isArray(el)) {
    for (const entry of el) collectYouTubeTracksFromJson(entry, out);
    return;
  }
  if (!isRecord(el)) return;
  const videoRenderer = isRecord(el.playlistVideoRenderer)
    ? el.playlistVideoRenderer
    : isRecord(el.playlistPanelVideoRenderer)
      ? el.playlistPanelVideoRenderer
      : null;
  if (videoRenderer) {
    const rawTitle = extractYouTubeRunsText(videoRenderer.title) || "";
    const byline =
      extractYouTubeRunsText(videoRenderer.shortBylineText) ||
      extractYouTubeRunsText(videoRenderer.longBylineText) ||
      "";
    if (
      rawTitle.trim() &&
      rawTitle.trim().toLowerCase() !== "[deleted video]" &&
      rawTitle.trim().toLowerCase() !== "[private video]"
    ) {
      out.push(parseYouTubeTitleAndArtist(rawTitle, byline));
    }
    return;
  }

  const musicItem = isRecord(el.musicResponsiveListItemRenderer)
    ? el.musicResponsiveListItemRenderer
    : null;
  if (musicItem) {
    const cols = Array.isArray(musicItem.flexColumns)
      ? musicItem.flexColumns
      : [];
    const colText = (index: number) =>
      extractYouTubeRunsText(
        cols[index]?.musicResponsiveListItemFlexColumnRenderer?.text,
      ) || "";
    const rawTitle = colText(0);
    const rawMeta = colText(1);
    const artist = rawMeta.split(" • ")[0].split("•")[0].trim();
    if (rawTitle.trim()) {
      out.push({
        title: cleanTrackTitle(rawTitle),
        artist: cleanArtist(artist),
      });
    }
    return;
  }

  for (const value of Object.values(el)) {
    collectYouTubeTracksFromJson(value, out);
  }
}

function findYouTubePlaylistTitle(el: unknown): string | null {
  if (Array.isArray(el)) {
    for (const child of el) {
      const found = findYouTubePlaylistTitle(child);
      if (found) return found;
    }
    return null;
  }
  if (!isRecord(el)) return null;
  const metadataTitle = el.playlistMetadataRenderer?.title;
  if (typeof metadataTitle === "string" && metadataTitle.trim()) {
    return metadataTitle;
  }
  const headerTitle =
    extractYouTubeRunsText(el.playlistHeaderRenderer?.title) ||
    extractYouTubeRunsText(el.musicResponsiveHeaderRenderer?.title);
  if (headerTitle) return headerTitle;
  for (const value of Object.values(el)) {
    const found = findYouTubePlaylistTitle(value);
    if (found) return found;
  }
  return null;
}

function decodeJsString(raw: string): string {
  let out = "";
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === "\\" && i + 1 < raw.length) {
      const next = raw[i + 1];
      if (next === "x" && i + 3 < raw.length) {
        const code = parseInt(raw.slice(i + 2, i + 4), 16);
        if (Number.isFinite(code)) {
          out += String.fromCharCode(code);
          i += 4;
          continue;
        }
      }
      if (next === "u" && i + 5 < raw.length) {
        const code = parseInt(raw.slice(i + 2, i + 6), 16);
        if (Number.isFinite(code)) {
          out += String.fromCharCode(code);
          i += 6;
          continue;
        }
      }
      const simple: Record<string, string> = {
        "'": "'",
        '"': '"',
        "\\": "\\",
        n: "\n",
        r: "\r",
        t: "\t",
        "/": "/",
      };
      if (Object.prototype.hasOwnProperty.call(simple, next)) {
        out += simple[next];
        i += 2;
        continue;
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

export function parseYouTubeHtml(html: string): ParsedExternalPlaylist | null {
  const candidates: unknown[] = [];
  const assigned = extractAssignedJsonObject(html, "ytInitialData =");
  if (assigned) {
    const parsed = safeJsonParse(assigned);
    if (parsed !== undefined) candidates.push(parsed);
  }
  const pushRegex =
    /[Ii]nitialData\.push\(\{[^}]*?data:\s*'((?:\\'|[^'])*)'/gs;
  for (const match of html.matchAll(pushRegex)) {
    const unescaped = decodeJsString(match[1]);
    const parsed = safeJsonParse(unescaped);
    if (parsed !== undefined) candidates.push(parsed);
  }

  for (const root of candidates) {
    const seeds: ImportedTrackSeed[] = [];
    collectYouTubeTracksFromJson(root, seeds);
    const deduped = deduplicateTracks(seeds);
    if (deduped.length) {
      const headerTitle = findYouTubePlaylistTitle(root);
      const ogFallback = extractOgTitle(html)
        ?.replace(/ - YouTube Music$/i, "")
        .replace(/ - YouTube$/i, "");
      const title = headerTitle || ogFallback || "YouTube Music Playlist";
      return {
        title: title.trim(),
        source: "youtubemusic",
        coverUrl: extractOgImage(html),
        tracks: deduped,
      };
    }
  }
  return parseJsonLdOrMetaHtml(html, "youtubemusic");
}

function collectGenericTrackObjectsFromJson(
  el: unknown,
  out: ImportedTrackSeed[],
): void {
  if (Array.isArray(el)) {
    for (const entry of el) collectGenericTrackObjectsFromJson(entry, out);
    return;
  }
  if (!isRecord(el)) return;
  const rawTitle =
    asString(el.trackName) ?? asString(el.title) ?? asString(el.name);
  let rawArtist: string | undefined =
    asString(el.artistName) ??
    asString(el.artist) ??
    asString(el.secondaryText) ??
    (isRecord(el.artist) ? asString(el.artist.name) : undefined);
  if (!rawArtist && Array.isArray(el.artists)) {
    rawArtist = el.artists
      .map((entry: unknown) => {
        if (typeof entry === "string") return entry;
        return isRecord(entry) ? asString(entry.name) : undefined;
      })
      .filter((name: unknown): name is string => Boolean(name))
      .join(", ");
  }
  if (rawTitle?.trim() && rawArtist?.trim()) {
    out.push({
      title: cleanTrackTitle(rawTitle),
      artist: cleanArtist(rawArtist),
    });
    return;
  }
  for (const value of Object.values(el)) {
    collectGenericTrackObjectsFromJson(value, out);
  }
}

export function parseAmazonMusicHtml(
  html: string,
): ParsedExternalPlaylist | null {
  const jsonLd = parseJsonLdOrMetaHtml(html, "amazonmusic");
  if (jsonLd) return jsonLd;

  const nextDataRaw = extractScriptById(html, "__NEXT_DATA__");
  if (nextDataRaw) {
    const root = safeJsonParse(nextDataRaw);
    if (root !== undefined) {
      const seeds: ImportedTrackSeed[] = [];
      collectGenericTrackObjectsFromJson(root, seeds);
      const deduped = deduplicateTracks(seeds);
      if (deduped.length) {
        const title = extractOgTitle(html) || "Amazon Music Playlist";
        return {
          title: title.trim(),
          source: "amazonmusic",
          coverUrl: extractOgImage(html),
          tracks: deduped,
        };
      }
    }
  }
  return null;
}

// ---- Anti-bot detection ----------------------------------------------------

export function isAntiBotChallengePage(html: string): boolean {
  const lower = String(html || "").toLowerCase();
  return (
    lower.includes("/errors/validatecaptcha") ||
    lower.includes("type the characters you see in this image") ||
    lower.includes("cf-turnstile") ||
    lower.includes("cf-browser-verification") ||
    lower.includes("challenge-platform") ||
    (lower.includes("just a moment...") && lower.includes("cloudflare"))
  );
}

export function parseHtmlBySource(
  html: string,
  url: string,
  source: MelotuneSource = detectSource(url),
): ParsedExternalPlaylist | null {
  if (isAntiBotChallengePage(html)) {
    throw new PlaylistImportBlockedError(
      `${MELOTUNE_SOURCE_LABELS[source]} blocked automated access (bot/CAPTCHA check). Export or copy the playlist as CSV/text and import it via Paste or Choose File.`,
    );
  }
  switch (source) {
    case "spotify":
      return parseSpotifyHtml(html);
    case "applemusic":
      return parseAppleMusicHtml(html);
    case "youtubemusic":
      return parseYouTubeHtml(html);
    case "amazonmusic":
      return parseAmazonMusicHtml(html);
    default:
      return parseJsonLdOrMetaHtml(html, source);
  }
}

// ---- Structured text / CSV / M3U / JSON -----------------------------------

export function parseCsvRow(line: string): string[] {
  const result: string[] = [];
  let current = "";
  let inQuotes = false;
  let i = 0;
  while (i < line.length) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && i + 1 < line.length && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === "," && !inQuotes) {
      result.push(current);
      current = "";
    } else {
      current += ch;
    }
    i += 1;
  }
  result.push(current);
  return result;
}

function splitArtistDashTitle(
  line: string,
  assumeArtistFirst: boolean,
): ImportedTrackSeed {
  const sepMatch = line.match(/\s+[–—-]\s+/);
  if (sepMatch && sepMatch.index !== undefined) {
    const left = line.slice(0, sepMatch.index).trim();
    const right = line.slice(sepMatch.index + sepMatch[0].length).trim();
    if (left && right) {
      return assumeArtistFirst
        ? { title: cleanTrackTitle(right), artist: cleanArtist(left) }
        : { title: cleanTrackTitle(left), artist: cleanArtist(right) };
    }
  }
  return { title: cleanTrackTitle(line), artist: "" };
}

export function parsePlainTextLine(rawLine: string): ImportedTrackSeed | null {
  let line = String(rawLine || "").trim();
  if (!line || line.startsWith("#")) return null;
  if (/^https?:\/\//i.test(line)) return null;
  line = line.replace(/^(?:\d+[.)]\s*|[-•*]\s+)/, "").trim();
  if (!line) return null;

  const dashSplit = splitArtistDashTitle(line, false);
  if (dashSplit.artist) return dashSplit;

  const byMatch = line.match(/^(.+?)\s+by\s+(.+)$/i);
  if (byMatch) {
    const title = cleanTrackTitle(byMatch[1]);
    const artist = cleanArtist(byMatch[2]);
    if (title) return { title, artist };
  }
  return { title: cleanTrackTitle(line), artist: "" };
}

function parseGenericPlaylistJson(
  text: string,
  suggestedTitle?: string,
): ParsedExternalPlaylist | null {
  const parsed = safeJsonParse(text);
  if (parsed === undefined) return null;
  let title = suggestedTitle?.trim() || "Imported Playlist";
  if (isRecord(parsed)) {
    title =
      asString(parsed.name)?.trim() ||
      asString(parsed.title)?.trim() ||
      title;
  }
  const seeds: ImportedTrackSeed[] = [];
  collectGenericTrackObjectsFromJson(parsed, seeds);
  const deduped = deduplicateTracks(seeds);
  if (!deduped.length) return null;
  return {
    title,
    source: "csv_or_text",
    coverUrl: null,
    tracks: deduped,
  };
}

function parseM3u(
  text: string,
  suggestedTitle?: string,
): ParsedExternalPlaylist | null {
  let title = suggestedTitle?.trim() || "Imported Playlist";
  const seeds: ImportedTrackSeed[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (/^#PLAYLIST:/i.test(line)) {
      const playlistTitle = line.slice(line.indexOf(":") + 1).trim();
      if (playlistTitle) title = playlistTitle;
    } else if (/^#EXTINF:/i.test(line)) {
      const commaIndex = line.indexOf(",");
      const payload = commaIndex >= 0 ? line.slice(commaIndex + 1).trim() : "";
      if (payload) seeds.push(splitArtistDashTitle(payload, true));
    }
  }
  const deduped = deduplicateTracks(seeds);
  if (!deduped.length) return null;
  return {
    title,
    source: "csv_or_text",
    coverUrl: null,
    tracks: deduped,
  };
}

function looksLikeCsv(lines: string[]): boolean {
  if (lines.length < 2) return false;
  const firstLower = lines[0].toLowerCase();
  const hasComma = firstLower.includes(",");
  const headerKeywords = ["track", "title", "song", "name", "artist"];
  return hasComma && headerKeywords.some((keyword) => firstLower.includes(keyword));
}

function parseCsv(
  lines: string[],
  suggestedTitle?: string,
): ParsedExternalPlaylist | null {
  const headers = parseCsvRow(lines[0]).map((header) => header.trim().toLowerCase());
  let titleCol = headers.findIndex((header) =>
    new Set([
      "track name",
      "track",
      "song name",
      "song",
      "title",
      "name",
      "track_name",
    ]).has(header),
  );
  if (titleCol < 0) {
    titleCol = headers.findIndex(
      (header) =>
        header.includes("track") ||
        header.includes("title") ||
        header.includes("song"),
    );
  }
  let artistCol = headers.findIndex((header) =>
    new Set([
      "artist name(s)",
      "artist names",
      "artist name",
      "artist(s)",
      "artists",
      "artist",
      "artist_name",
      "author",
    ]).has(header),
  );
  if (artistCol < 0) {
    artistCol = headers.findIndex((header) => header.includes("artist"));
  }
  if (titleCol < 0) return null;

  const seeds: ImportedTrackSeed[] = [];
  for (let i = 1; i < lines.length; i += 1) {
    const cols = parseCsvRow(lines[i]);
    const rawTitle = cols[titleCol]?.trim() || "";
    if (!rawTitle) continue;
    const rawArtist = artistCol >= 0 ? cols[artistCol]?.trim() || "" : "";
    const normalizedArtist = rawArtist.replace(/;/g, ",");
    seeds.push({
      title: cleanTrackTitle(rawTitle),
      artist: cleanArtist(normalizedArtist),
    });
  }
  const deduped = deduplicateTracks(seeds);
  if (!deduped.length) return null;
  return {
    title: suggestedTitle?.trim() || "Imported Playlist",
    source: "csv_or_text",
    coverUrl: null,
    tracks: deduped,
  };
}

/**
 * Parses CSV (Exportify / TuneMyMusic / Soundiiz), M3U/M3U8, JSON playlist
 * arrays, or plain-text song lists (`1. Song - Artist`, `Artist - Song`,
 * `Song by Artist`, or song titles).
 */
export function parseStructuredTextOrCsv(
  rawText: string,
  suggestedTitle?: string,
): ParsedExternalPlaylist | null {
  const text = String(rawText || "").replace(/^\uFEFF/, "").trim();
  if (!text) return null;
  // Never treat an HTML page as a plain song list.
  if (/^<(?:!doctype\b|html\b|head\b|body\b)/i.test(text)) return null;

  if (text.startsWith("{") || text.startsWith("[")) {
    const parsedJson = parseGenericPlaylistJson(text, suggestedTitle);
    if (parsedJson) return parsedJson;
  }

  const lines = text.split(/\r?\n/);
  if (
    lines.some((line) => {
      const trimmed = line.trimStart();
      return trimmed.startsWith("#EXTM3U") || trimmed.startsWith("#EXTINF:");
    })
  ) {
    const parsedM3u = parseM3u(text, suggestedTitle);
    if (parsedM3u) return parsedM3u;
  }

  const nonEmptyLines = lines.map((line) => line.trim()).filter(Boolean);
  if (!nonEmptyLines.length) return null;
  if (looksLikeCsv(nonEmptyLines)) {
    const parsedCsv = parseCsv(nonEmptyLines, suggestedTitle);
    if (parsedCsv) return parsedCsv;
  }

  const plainSeeds = nonEmptyLines
    .map(parsePlainTextLine)
    .filter((seed): seed is ImportedTrackSeed => Boolean(seed));
  const deduped = deduplicateTracks(plainSeeds);
  if (!deduped.length) return null;
  return {
    title: suggestedTitle?.trim() || "Imported Playlist",
    source: "csv_or_text",
    coverUrl: null,
    tracks: deduped,
  };
}

// ---- Network fetch ---------------------------------------------------------

function suggestedTitleFromUrl(url: string): string {
  try {
    const parsed = new URL(url);
    const segments = parsed.pathname.split("/").filter(Boolean);
    const last = segments[segments.length - 1] || "";
    const decoded = decodeURIComponent(last).replace(
      /\.(m3u8?|csv|txt|json)$/i,
      "",
    );
    const cleaned = decoded.replace(/[+_]+/g, " ").trim();
    return cleaned || "Imported Playlist";
  } catch {
    return "Imported Playlist";
  }
}

function looksLikeStructuredResource(
  url: string,
  contentType: string,
): boolean {
  let path = "";
  try {
    path = new URL(url).pathname;
  } catch {
    path = "";
  }
  if (/\.(m3u8?|csv|txt|json)$/i.test(path)) return true;
  const normalizedType = contentType.toLowerCase();
  return (
    normalizedType.includes("text/csv") ||
    normalizedType.includes("text/plain") ||
    normalizedType.includes("application/json") ||
    normalizedType.includes("mpegurl") ||
    normalizedType.includes("x-mpegurl")
  );
}

async function fetchTextWithTimeout(
  url: string,
  options: MelotuneFetchOptions,
): Promise<{
  finalUrl: string;
  body: string;
  contentType: string;
  ok: boolean;
  status: number;
}> {
  const fetchImpl = options.fetchImpl || fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      method: "GET",
      redirect: "follow",
      headers: {
        "User-Agent": DESKTOP_USER_AGENT,
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
      },
      signal: controller.signal,
    });
    const body = await response.text();
    const finalUrl = response.url || url;
    if (!response.ok && !body.trim()) {
      throw new Error(`Server returned HTTP ${response.status}`);
    }
    return {
      finalUrl,
      body,
      contentType: response.headers?.get?.("content-type") || "",
      ok: response.ok,
      status: response.status,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fetches a public playlist page (or a remote CSV/M3U/TXT/JSON file) and
 * delegates to the pure parsers above. Short links are followed via fetch's
 * redirect handling. Every request has its own AbortController timeout.
 */
export async function fetchPlaylistFromUrl(
  rawUrl: string,
  options: MelotuneFetchOptions = {},
): Promise<ParsedExternalPlaylist> {
  const cleanUrl = extractFirstHttpUrl(rawUrl);
  if (!cleanUrl) {
    throw new Error("Please enter a valid playlist URL or track list.");
  }

  const initial = await fetchTextWithTimeout(cleanUrl, options);
  const resolvedUrl = initial.finalUrl;
  const source = detectSource(resolvedUrl);

  if (source === "spotify") {
    const entity = extractSpotifyEntity(resolvedUrl);
    if (entity) {
      const [entityType, entityId] = entity;
      const embedUrl = `https://open.spotify.com/embed/${entityType}/${entityId}`;
      try {
        const embed = await fetchTextWithTimeout(embedUrl, options);
        if (embed.body.trim()) {
          const parsedEmbed = parseSpotifyHtml(embed.body);
          if (parsedEmbed) return parsedEmbed;
        }
      } catch {
        // fall through to the canonical page
      }
    }
  }

  if (source === "youtubemusic") {
    const listId = extractYouTubePlaylistId(resolvedUrl);
    if (listId) {
      const playlistUrl = `https://www.youtube.com/playlist?list=${encodeURIComponent(listId)}&hl=en`;
      try {
        const ytPage = await fetchTextWithTimeout(playlistUrl, options);
        if (ytPage.body.trim()) {
          const parsedYt = parseYouTubeHtml(ytPage.body);
          if (parsedYt) return parsedYt;
        }
      } catch {
        // fall through to the original URL's HTML
      }
      if (looksLikeStructuredResource(resolvedUrl, initial.contentType)) {
        const parsedText = parseStructuredTextOrCsv(
          initial.body,
          suggestedTitleFromUrl(resolvedUrl),
        );
        if (parsedText) return parsedText;
      }
    }
  }

  if (looksLikeStructuredResource(resolvedUrl, initial.contentType)) {
    const parsedStructured = parseStructuredTextOrCsv(
      initial.body,
      suggestedTitleFromUrl(resolvedUrl),
    );
    if (parsedStructured) return parsedStructured;
  }

  const parsedHtml = parseHtmlBySource(initial.body, resolvedUrl, source);
  if (parsedHtml) return parsedHtml;

  // A generic URL can still serve raw playlist text with an odd content type.
  if (source === "generic") {
    const parsedText = parseStructuredTextOrCsv(initial.body);
    if (parsedText) return parsedText;
  }

  throw new Error(
    `Could not read tracks from this ${MELOTUNE_SOURCE_LABELS[source]} link. Make sure the playlist is public, or paste/import its CSV or song list instead.`,
  );
}

// ---- Track matching --------------------------------------------------------

/** Scores `(seedTitle, seedArtist)` against a catalog candidate `[0..130]`. */
export function scoreMatch(
  seedTitle: string,
  seedArtist: string,
  candidateTitle: string,
  candidateArtist: string,
): number {
  const normSeedTitle = normalizeForMatch(cleanTrackTitle(seedTitle));
  const normCandTitle = normalizeForMatch(cleanTrackTitle(candidateTitle));
  if (!normSeedTitle || !normCandTitle) return 0;

  let score = 0;
  if (normSeedTitle === normCandTitle) {
    score += 70;
  } else if (
    normCandTitle.includes(normSeedTitle) ||
    normSeedTitle.includes(normCandTitle)
  ) {
    score += 45;
  } else {
    const seedTokens = new Set(
      normSeedTitle.split(" ").filter((token) => token.length > 1),
    );
    const candTokens = new Set(
      normCandTitle.split(" ").filter((token) => token.length > 1),
    );
    if (seedTokens.size && candTokens.size) {
      let overlap = 0;
      for (const token of seedTokens) {
        if (candTokens.has(token)) overlap += 1;
      }
      score += Math.floor((overlap / seedTokens.size) * 42);
    }
  }

  if (seedArtist.trim() && candidateArtist.trim()) {
    const seedArtistTokens = new Set(
      normalizeForMatch(seedArtist)
        .split(" ")
        .filter((token) => token.length > 1),
    );
    const candArtistTokens = new Set(
      normalizeForMatch(candidateArtist)
        .split(" ")
        .filter((token) => token.length > 1),
    );
    if (seedArtistTokens.size && candArtistTokens.size) {
      let overlap = 0;
      for (const token of seedArtistTokens) {
        if (candArtistTokens.has(token)) overlap += 1;
      }
      if (overlap > 0) {
        score += Math.max(
          15,
          Math.floor((overlap / seedArtistTokens.size) * 35),
        );
      }
    }
  } else if (normSeedTitle === normCandTitle) {
    score += 15;
  }

  // Penalize unintended remixes / lofi / karaoke / ringtones when the seed
  // did not ask for them.
  const noiseKeywords = [
    "remix",
    "lofi",
    "lo-fi",
    "slowed",
    "reverb",
    "karaoke",
    "instrumental",
    "ringtone",
    "8d",
  ];
  const seedLower = seedTitle.toLowerCase();
  const candLower = candidateTitle.toLowerCase();
  const unwantedVariant = noiseKeywords.some(
    (keyword) => candLower.includes(keyword) && !seedLower.includes(keyword),
  );
  if (unwantedVariant) score -= 20;
  return score;
}

export function pickBestCandidate(
  seed: ImportedTrackSeed,
  candidates: MatchCandidate[],
  minScore = MIN_MATCH_SCORE,
): MatchCandidate | null {
  if (!Array.isArray(candidates) || !candidates.length) return null;
  let best: { candidate: MatchCandidate; score: number } | null = null;
  for (const candidate of candidates) {
    const title = String(candidate?.title || "").trim();
    const id = String(candidate?.id || "").trim();
    if (!title || !id) continue;
    const artist = String(candidate.artist || "");
    const score = scoreMatch(seed.title, seed.artist, title, artist);
    if (!best || score > best.score) {
      best = { candidate, score };
    }
  }
  if (!best || best.score < minScore) return null;
  return best.candidate;
}

async function safeSearch(
  searchCandidates: (query: string) => Promise<MatchCandidate[]>,
  query: string,
): Promise<MatchCandidate[]> {
  try {
    const result = await searchCandidates(query);
    return Array.isArray(result) ? result : [];
  } catch {
    return [];
  }
}

async function findBestMatch(
  seed: ImportedTrackSeed,
  searchCandidates: (query: string) => Promise<MatchCandidate[]>,
  minScore: number,
): Promise<MatchCandidate | null> {
  const primaryQuery = seed.artist
    ? `${seed.title} ${seed.artist}`
    : seed.title;
  const primaryCandidates = await safeSearch(searchCandidates, primaryQuery);
  const primary = pickBestCandidate(seed, primaryCandidates, minScore);
  if (primary) return primary;

  if (seed.artist) {
    const titleCandidates = await safeSearch(searchCandidates, seed.title);
    const titleOnly = pickBestCandidate(seed, titleCandidates, minScore);
    if (titleOnly) return titleOnly;
  }

  const bareTitle = seed.title
    .replace(/\s*\([^)]*\)/g, "")
    .replace(/\s+-\s+(?:from|remaster).*$/i, "")
    .trim();
  if (bareTitle && bareTitle !== seed.title) {
    const bareQuery = seed.artist
      ? `${bareTitle} ${seed.artist}`
      : bareTitle;
    const bareCandidates = await safeSearch(searchCandidates, bareQuery);
    const bare = pickBestCandidate(
      { title: bareTitle, artist: seed.artist },
      bareCandidates,
      minScore,
    );
    if (bare) return bare;
  }
  return null;
}

/**
 * Matches seeds against Streamify search candidates with bounded concurrency.
 * Does not use Melotune's unofficial JioSaavn endpoint; callers pass a search
 * function backed by Streamify's existing YouTube Music search.
 */
export async function matchTracks(
  seeds: ImportedTrackSeed[],
  searchCandidates: (query: string) => Promise<MatchCandidate[]>,
  options: {
    concurrency?: number;
    minScore?: number;
    onProgress?: (progress: MatchProgress) => void;
  } = {},
): Promise<TrackMatchResult> {
  const total = seeds.length;
  const concurrency = Math.max(
    1,
    Math.min(options.concurrency ?? DEFAULT_MATCH_CONCURRENCY, total || 1),
  );
  const minScore = options.minScore ?? MIN_MATCH_SCORE;
  const results: Array<{ seed: ImportedTrackSeed; candidate: MatchCandidate } | null> =
    new Array(total).fill(null);
  let nextIndex = 0;
  let processed = 0;
  let matchedCount = 0;

  async function worker(): Promise<void> {
    while (true) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= total) return;
      const seed = seeds[index];
      const candidate = await findBestMatch(seed, searchCandidates, minScore);
      results[index] = candidate ? { seed, candidate } : null;
      processed += 1;
      if (candidate) matchedCount += 1;
      const label = seed.artist
        ? `${seed.title} — ${seed.artist}`
        : seed.title;
      options.onProgress?.({
        processed,
        matched: matchedCount,
        total,
        currentTrack: label,
      });
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));

  const matches: MatchedTrack[] = [];
  const unmatched: ImportedTrackSeed[] = [];
  const seenIds = new Set<string>();
  for (let i = 0; i < total; i += 1) {
    const entry = results[i];
    if (!entry) {
      unmatched.push(seeds[i]);
      continue;
    }
    const candidateId = String(entry.candidate.id || "").trim();
    if (!candidateId || seenIds.has(candidateId)) continue;
    seenIds.add(candidateId);
    const artist = String(entry.candidate.artist || "");
    matches.push({
      seed: entry.seed,
      candidate: entry.candidate,
      score: scoreMatch(
        entry.seed.title,
        entry.seed.artist,
        entry.candidate.title,
        artist,
      ),
    });
  }
  return { matches, unmatched };
}
