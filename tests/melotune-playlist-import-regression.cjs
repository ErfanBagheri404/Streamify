/* Run: NODE_PATH=<repo>/node_modules node tests/melotune-playlist-import-regression.cjs
 *
 * Issue #35 — Melotune (MIT) external playlist importer port.
 * Pure parser/fetcher/matcher fixtures; no network access.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ts = require('typescript');

const root = path.resolve(__dirname, '..');
const failures = [];
let checks = 0;

function check(name, fn) {
  checks += 1;
  try {
    const result = fn();
    if (result && typeof result.then === 'function') {
      return result.then(
        () => console.log(`ok   ${name}`),
        (error) => {
          failures.push({ name, error });
          console.log(`FAIL ${name}: ${error && error.message}`);
        },
      );
    }
    console.log(`ok   ${name}`);
    return Promise.resolve();
  } catch (error) {
    failures.push({ name, error });
    console.log(`FAIL ${name}: ${error && error.message}`);
    return Promise.resolve();
  }
}

function readRepoFile(relative) {
  return fs.readFileSync(path.join(root, relative), 'utf8');
}

function loadMelotune() {
  const js = ts.transpileModule(
    readRepoFile('modules/melotunePlaylistImport.ts'),
    {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2020,
      },
    },
  ).outputText;
  const module = { exports: {} };
  // eslint-disable-next-line no-new-func
  new Function('require', 'module', 'exports', js)(
    (specifier) => {
      throw new Error(`unexpected require(${specifier}) in melotunePlaylistImport.ts`);
    },
    module,
    module.exports,
  );
  return module.exports;
}

const M = loadMelotune();

// ---- fixtures --------------------------------------------------------------

const spotifyNextData = {
  props: {
    pageProps: {
      state: {
        data: {
          entity: {
            name: 'Bollywood Romance',
            coverArt: {
              sources: [{ url: 'https://i.scdn.co/image/cover.jpg' }],
            },
            trackList: [
              { title: 'Kesariya (From "Brahmastra")', subtitle: 'Pritam, Arijit Singh' },
              { title: 'Apna Bana Le', subtitle: 'Sachin-Jigar, Arijit Singh' },
              { title: 'Kesariya (From "Brahmastra")', subtitle: 'Pritam, Arijit Singh' },
            ],
          },
        },
      },
    },
  },
};

const spotifyEmbedHtml = `<html><head><meta name="description" content="Spotify embed"></head><body><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(
  spotifyNextData,
)}</script></body></html>`;

const appleJsonLd = `<html><head><script type="application/ld+json">${JSON.stringify(
  {
    '@context': 'https://schema.org',
    '@type': 'MusicPlaylist',
    name: 'Top Hits',
    image: 'https://is1-ssl.mzstatic.com/image/thumb/playlist.jpg',
    track: [
      {
        '@type': 'MusicRecording',
        name: 'Blinding Lights',
        byArtist: { '@type': 'MusicGroup', name: 'The Weeknd' },
      },
      {
        '@type': 'MusicRecording',
        name: 'Starboy (Official Video)',
        byArtist: [{ name: 'The Weeknd' }, { name: 'Daft Punk' }],
      },
    ],
  },
)}</script></head></html>`;

const appleServerDataHtml = `<html><body><script id="serialized-server-data" type="application/json">${JSON.stringify(
  {
    data: [
      {
        seoData: { ogTitle: 'Apple Server Playlist' },
        items: [
          {
            itemKind: 'playlist',
            title: 'Apple Server Playlist',
            artwork: { url: 'https://is1-ssl.mzstatic.com/image/thumb/{w}x{h}.jpg' },
          },
          {
            title: 'Song A (Remastered 2011)',
            subtitleLinks: [{ title: 'Artist A' }],
            duration: '3:20',
          },
          {
            title: 'Song B',
            subtitleLinks: [{ title: 'Artist B' }],
          },
        ],
      },
    ],
  },
)}</script></body></html>`;

const youtubePayload = {
  header: {
    playlistHeaderRenderer: {
      title: { runs: [{ text: 'Road Trip' }] },
    },
  },
  contents: {
    twoColumnBrowseResultsRenderer: {
      tabs: [
        {
          tabRenderer: {
            content: {
              sectionListRenderer: {
                contents: [
                  {
                    musicPlaylistShelfRenderer: {
                      contents: [
                        {
                          playlistVideoRenderer: {
                            title: {
                              runs: [{ text: 'Arijit Singh - Tum Hi Ho (Official Video)' }],
                            },
                            shortBylineText: { runs: [{ text: 'T-Series' }] },
                          },
                        },
                        {
                          playlistVideoRenderer: {
                            title: {
                              runs: [{ text: 'Shreya Ghoshal - Sun Raha Hai (Lyric Video)' }],
                            },
                            shortBylineText: { runs: [{ text: 'T-Series' }] },
                          },
                        },
                        {
                          playlistVideoRenderer: {
                            title: {
                              runs: [{ text: 'Arijit Singh - Tum Hi Ho (Official Video)' }],
                            },
                            shortBylineText: { runs: [{ text: 'T-Series' }] },
                          },
                        },
                        {
                          musicResponsiveListItemRenderer: {
                            flexColumns: [
                              {
                                musicResponsiveListItemFlexColumnRenderer: {
                                  text: { runs: [{ text: 'Kesariya (Official Audio)' }] },
                                },
                              },
                              {
                                musicResponsiveListItemFlexColumnRenderer: {
                                  text: {
                                    runs: [{ text: 'Arijit Singh • Kesariya • 4:00' }],
                                  },
                                },
                              },
                            ],
                          },
                        },
                      ],
                    },
                  },
                ],
              },
            },
          },
        },
      ],
    },
  },
};

const youtubeHtml = `<html><head><meta property="og:image" content="https://i.ytimg.com/vi/road/hqdefault.jpg"></head><body><script>var ytInitialData = ${JSON.stringify(
  youtubePayload,
)};</script></body></html>`;

function fakeResponse({ url, body = '', contentType = 'text/html; charset=utf-8', status = 200, ok }) {
  return {
    url,
    status,
    ok: ok === undefined ? status >= 200 && status < 300 : ok,
    headers: {
      get(name) {
        return String(name).toLowerCase() === 'content-type' ? contentType : null;
      },
    },
    async text() {
      return body;
    },
  };
}

async function main() {
  // ---- source detection + URL extraction ---------------------------------

  await check('detectSource recognises every Melotune source and paste text', () => {
    assert.equal(M.detectSource('https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M'), 'spotify');
    assert.equal(M.detectSource('https://spoti.fi/abC123'), 'spotify');
    assert.equal(M.detectSource('https://music.apple.com/in/playlist/top-hits/pl.123'), 'applemusic');
    assert.equal(M.detectSource('https://music.youtube.com/playlist?list=PLxyz123'), 'youtubemusic');
    assert.equal(M.detectSource('https://www.youtube.com/playlist?list=PLxyz123'), 'youtubemusic');
    assert.equal(M.detectSource('https://music.amazon.com/playlists/B08TEST'), 'amazonmusic');
    assert.equal(M.detectSource('https://music.amazon.in/playlists/B08XYZ'), 'amazonmusic');
    assert.equal(M.detectSource('https://amzn.to/abc'), 'amazonmusic');
    assert.equal(M.detectSource('1. Song - Artist'), 'csv_or_text');
    assert.equal(M.detectSource('https://example.org/playlist/123'), 'generic');
  });

  await check('extractFirstHttpUrl / entity / list id helpers', () => {
    assert.equal(
      M.extractFirstHttpUrl('Check this playlist: https://open.spotify.com/playlist/abc123.'),
      'https://open.spotify.com/playlist/abc123',
    );
    assert.equal(M.extractFirstHttpUrl('no link here'), null);
    assert.deepEqual(
      M.extractSpotifyEntity('https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M?si=x'),
      ['playlist', '37i9dQZF1DXcBWIGoYBM5M'],
    );
    assert.equal(M.extractSpotifyEntity('https://open.spotify.com/'), null);
    assert.equal(
      M.extractYouTubePlaylistId('https://music.youtube.com/playlist?list=PLxyz123&si=abc'),
      'PLxyz123',
    );
    assert.equal(M.extractYouTubePlaylistId('https://youtu.be/abc'), null);
  });

  // ---- HTML / JSON parsers ------------------------------------------------

  await check('parseSpotifyHtml reads embed __NEXT_DATA__, cover and dedupes', () => {
    const parsed = M.parseSpotifyHtml(spotifyEmbedHtml);
    assert.equal(parsed.title, 'Bollywood Romance');
    assert.equal(parsed.source, 'spotify');
    assert.equal(parsed.coverUrl, 'https://i.scdn.co/image/cover.jpg');
    assert.equal(parsed.tracks.length, 2);
    assert.deepEqual(parsed.tracks[0], {
      title: 'Kesariya (From "Brahmastra")',
      artist: 'Pritam, Arijit Singh',
    });
    assert.deepEqual(parsed.tracks[1], {
      title: 'Apna Bana Le',
      artist: 'Sachin-Jigar, Arijit Singh',
    });
  });

  await check('parseSpotifyHtml falls back to legacy Spotify.Entity JSON', () => {
    const html = `<html><script>Spotify.Entity = ${JSON.stringify({
      name: 'Legacy List',
      images: [{ url: 'https://i.scdn.co/image/legacy.jpg' }],
      tracks: {
        items: [
          {
            track: {
              name: 'Song One (Audio)',
              artists: [{ name: 'Artist One' }, { name: 'Artist Two' }],
            },
          },
          { track: null },
          { track: { name: 'Song Two', artists: [{ name: 'Artist Three' }] } },
        ],
      },
    })};</script></html>`;
    const parsed = M.parseSpotifyHtml(html);
    assert.equal(parsed.title, 'Legacy List');
    assert.equal(parsed.coverUrl, 'https://i.scdn.co/image/legacy.jpg');
    assert.deepEqual(parsed.tracks, [
      { title: 'Song One', artist: 'Artist One, Artist Two' },
      { title: 'Song Two', artist: 'Artist Three' },
    ]);
  });

  await check('parseAppleMusicHtml reads JSON-LD MusicPlaylist', () => {
    const parsed = M.parseAppleMusicHtml(appleJsonLd);
    assert.equal(parsed.title, 'Top Hits');
    assert.equal(parsed.source, 'applemusic');
    assert.equal(parsed.coverUrl, 'https://is1-ssl.mzstatic.com/image/thumb/playlist.jpg');
    assert.deepEqual(parsed.tracks, [
      { title: 'Blinding Lights', artist: 'The Weeknd' },
      { title: 'Starboy', artist: 'The Weeknd, Daft Punk' },
    ]);
  });

  await check('parseAppleMusicHtml reads serialized-server-data tracks/artwork', () => {
    const parsed = M.parseAppleMusicHtml(appleServerDataHtml);
    assert.equal(parsed.title, 'Apple Server Playlist');
    assert.ok(parsed.coverUrl.includes('500x500'));
    assert.equal(parsed.tracks.length, 2);
    assert.deepEqual(parsed.tracks[0], {
      title: 'Song A',
      artist: 'Artist A',
    });
    assert.deepEqual(parsed.tracks[1], { title: 'Song B', artist: 'Artist B' });
  });

  await check('parseYouTubeHtml reads playlist header/video rows/music rows', () => {
    const parsed = M.parseYouTubeHtml(youtubeHtml);
    assert.equal(parsed.title, 'Road Trip');
    assert.equal(parsed.source, 'youtubemusic');
    assert.equal(parsed.coverUrl, 'https://i.ytimg.com/vi/road/hqdefault.jpg');
    assert.equal(parsed.tracks.length, 3);
    assert.deepEqual(parsed.tracks[0], {
      title: 'Tum Hi Ho',
      artist: 'Arijit Singh',
    });
    assert.deepEqual(parsed.tracks[1], {
      title: 'Sun Raha Hai',
      artist: 'Shreya Ghoshal',
    });
    assert.deepEqual(parsed.tracks[2], {
      title: 'Kesariya',
      artist: 'Arijit Singh',
    });
  });

  await check('parseYouTubeHtml also reads initialData.push single-quoted payloads', () => {
    const pushed = JSON.stringify(youtubePayload).replace(/'/g, "\\'");
    const html = `<html><script>window['ytInitialData'] = [];ytInitialData.push({html: 'x', data: '${pushed}'});</script></html>`;
    const parsed = M.parseYouTubeHtml(html);
    assert.equal(parsed.title, 'Road Trip');
    assert.equal(parsed.tracks.length, 3);
  });

  await check('parseAmazonMusicHtml reads JSON-LD and __NEXT_DATA__', () => {
    const jsonLdHtml = `<html><script type="application/ld+json">${JSON.stringify({
      '@type': 'MusicPlaylist',
      name: 'Amazon Mix',
      track: [{ name: 'Song A', byArtist: { name: 'Artist A' } }],
    })}</script></html>`;
    const parsedLd = M.parseAmazonMusicHtml(jsonLdHtml);
    assert.equal(parsedLd.title, 'Amazon Mix');
    assert.equal(parsedLd.source, 'amazonmusic');
    assert.deepEqual(parsedLd.tracks, [{ title: 'Song A', artist: 'Artist A' }]);

    const nextHtml = `<html><head><meta property="og:title" content="Amazon Next"></head><body><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(
      {
        props: {
          tracks: [
            { trackName: 'Next Song (Official Audio)', artistName: 'Next Artist' },
            { title: 'Second Song', artist: { name: 'Second Artist' } },
          ],
        },
      },
    )}</script></body></html>`;
    const parsedNext = M.parseAmazonMusicHtml(nextHtml);
    assert.equal(parsedNext.title, 'Amazon Next');
    assert.deepEqual(parsedNext.tracks, [
      { title: 'Next Song', artist: 'Next Artist' },
      { title: 'Second Song', artist: 'Second Artist' },
    ]);
  });

  await check('parseJsonLdOrMetaHtml falls back to audio meta tags and og tags', () => {
    const html = `<html><head>
      <meta property="og:title" content="Meta &amp; Playlist">
      <meta property="og:image" content="https://example.org/cover.jpg">
      <meta property="audio:title" content="Meta Song (Official Video)">
      <meta property="audio:title" content="Second Song">
    </head></html>`;
    const parsed = M.parseJsonLdOrMetaHtml(html, 'generic');
    assert.equal(parsed.title, 'Meta & Playlist');
    assert.equal(parsed.coverUrl, 'https://example.org/cover.jpg');
    assert.deepEqual(parsed.tracks, [
      { title: 'Meta Song', artist: '' },
      { title: 'Second Song', artist: '' },
    ]);
  });

  await check('anti-bot pages throw an honest PlaylistImportBlockedError', () => {
    const captcha = `<html><body><form action="/errors/validateCaptcha"><p>Type the characters you see in this image</p></form></body></html>`;
    assert.equal(M.isAntiBotChallengePage(captcha), true);
    assert.equal(M.isAntiBotChallengePage('<html>ok</html>'), false);
    assert.equal(
      M.isAntiBotChallengePage('<html><div class="cf-turnstile"></div></html>'),
      true,
    );
    assert.throws(
      () => M.parseHtmlBySource(captcha, 'https://music.amazon.com/playlists/B08TEST'),
      (error) => {
        assert.equal(error.name, 'PlaylistImportBlockedError');
        assert.match(error.message, /blocked automated access/);
        assert.match(error.message, /CSV\/text/);
        return true;
      },
    );
  });

  // ---- structured text / CSV / M3U / JSON ---------------------------------

  await check('parseStructuredTextOrCsv parses quoted CSV with semicolon artists', () => {
    const csv = [
      'Track Name,Artist Name(s),Album',
      '"Kesariya (From ""Brahmastra"")","Arijit Singh","Brahmastra"',
      '"Apna Bana Le","Sachin-Jigar; Arijit Singh","Bhediya"',
      '"", "Blank", "X"',
    ].join('\n');
    const parsed = M.parseStructuredTextOrCsv(csv, 'CSV Mix');
    assert.equal(parsed.title, 'CSV Mix');
    assert.equal(parsed.source, 'csv_or_text');
    assert.deepEqual(parsed.tracks, [
      { title: 'Kesariya (From "Brahmastra")', artist: 'Arijit Singh' },
      { title: 'Apna Bana Le', artist: 'Sachin-Jigar, Arijit Singh' },
    ]);
  });

  await check('parseStructuredTextOrCsv parses M3U with #PLAYLIST and EXTINF artist-title', () => {
    const m3u = [
      '#EXTM3U',
      '#PLAYLIST:Road Trip',
      '#EXTINF:235,Arijit Singh - Kesariya',
      'https://music.youtube.com/watch?v=abc',
      '#EXTINF:-1,Shreya Ghoshal - Sun Raha Hai',
      'https://music.youtube.com/watch?v=def',
      '#EXTINF:200,Arijit Singh - Kesariya',
      'https://music.youtube.com/watch?v=ghi',
    ].join('\n');
    const parsed = M.parseStructuredTextOrCsv(m3u);
    assert.equal(parsed.title, 'Road Trip');
    assert.deepEqual(parsed.tracks, [
      { title: 'Kesariya', artist: 'Arijit Singh' },
      { title: 'Sun Raha Hai', artist: 'Shreya Ghoshal' },
    ]);
  });

  await check('parseStructuredTextOrCsv parses plain text lines and skips comments/URLs', () => {
    const text = [
      '1. Apna Bana Le - Arijit Singh',
      '2. Shayad by Arijit Singh',
      '3. Labon Ko',
      '# a comment',
      'https://open.spotify.com/track/xyz',
      '• Tum Hi Ho - Arijit Singh',
      '1. Apna Bana Le - Arijit Singh',
    ].join('\n');
    const parsed = M.parseStructuredTextOrCsv(text);
    assert.equal(parsed.title, 'Imported Playlist');
    assert.deepEqual(parsed.tracks, [
      { title: 'Apna Bana Le', artist: 'Arijit Singh' },
      { title: 'Shayad', artist: 'Arijit Singh' },
      { title: 'Labon Ko', artist: '' },
      { title: 'Tum Hi Ho', artist: 'Arijit Singh' },
    ]);
  });

  await check('parseStructuredTextOrCsv parses JSON arrays/objects with artist objects', () => {
    const json = JSON.stringify({
      name: 'JSON List',
      tracks: [
        { title: 'Song A', artistName: 'Artist A' },
        { trackName: 'Song B (Official Video)', artist: { name: 'Artist B' } },
        { title: 'Song A', artistName: 'Artist A' },
      ],
    });
    const parsed = M.parseStructuredTextOrCsv(json, 'Fallback Name');
    assert.equal(parsed.title, 'JSON List');
    assert.deepEqual(parsed.tracks, [
      { title: 'Song A', artist: 'Artist A' },
      { title: 'Song B', artist: 'Artist B' },
    ]);

    const arr = JSON.stringify([{ name: 'Array Song', artists: ['A', 'B'] }]);
    const fromArray = M.parseStructuredTextOrCsv(arr, 'Array Tracks');
    assert.equal(fromArray.title, 'Array Tracks');
    assert.deepEqual(fromArray.tracks, [{ title: 'Array Song', artist: 'A, B' }]);
  });

  await check('parseStructuredTextOrCsv returns null for blank/garbage-only text and HTML', () => {
    assert.equal(M.parseStructuredTextOrCsv(''), null);
    assert.equal(M.parseStructuredTextOrCsv('   \n\n'), null);
    assert.equal(M.parseStructuredTextOrCsv('# just a comment\nhttps://x'), null);
    assert.equal(M.parseStructuredTextOrCsv('#EXTM3U\n#EXTINF:-1,\nhttps://x'), null);
    assert.equal(
      M.parseStructuredTextOrCsv('<html><body>No tracks here</body></html>'),
      null,
    );
  });

  await check('cleanTrackTitle / cleanArtist / unescapeHtml strip noisy tags', () => {
    assert.equal(M.cleanTrackTitle('Tum Hi Ho (Official Video) [4K]'), 'Tum Hi Ho');
    assert.equal(M.cleanTrackTitle('Song (Remastered 2011)'), 'Song');
    assert.equal(M.cleanTrackTitle('Song (feat. Arijit Singh)'), 'Song');
    assert.equal(M.cleanTrackTitle('Kesariya (From "Brahmastra")'), 'Kesariya (From "Brahmastra")');
    assert.equal(M.cleanTrackTitle('Rock &amp; Roll (Lyric Video)'), 'Rock & Roll');
    assert.equal(M.cleanArtist('Arijit Singh - Topic'), 'Arijit Singh');
    assert.equal(M.cleanArtist('ArtistVEVO'), 'Artist');
    assert.equal(M.unescapeHtml('&lt;A&gt; &#39;x&#x27; &#8217; &amp;'), "<A> 'x' \u2019 &");
  });

  // ---- matcher ------------------------------------------------------------

  await check('scoreMatch: exact original beats slowed/remix variant', () => {
    const original = M.scoreMatch(
      'Kesariya',
      'Arijit Singh',
      'Kesariya',
      'Arijit Singh',
    );
    const remix = M.scoreMatch(
      'Kesariya',
      'Arijit Singh',
      'Kesariya (Slowed & Lofi Remix)',
      'Arijit Singh',
    );
    assert.ok(original >= 100, `original score ${original}`);
    assert.ok(remix < original, `remix ${remix} should be < original ${original}`);
    assert.ok(original - remix >= 20, 'variant should lose points');
    assert.equal(M.scoreMatch('', 'A', 'Song', 'B'), 0);
  });

  await check('pickBestCandidate chooses the exact original over remix listing order', () => {
    const seed = { title: 'Kesariya', artist: 'Arijit Singh' };
    const candidates = [
      { id: 'remix', title: 'Kesariya (Slowed & Lofi Remix)', artist: 'Arijit Singh' },
      { id: 'orig', title: 'Kesariya', artist: 'Arijit Singh' },
    ];
    assert.equal(M.pickBestCandidate(seed, candidates).id, 'orig');
    assert.equal(M.pickBestCandidate(seed, []), null);
    assert.equal(
      M.pickBestCandidate(seed, [{ id: 'x', title: 'Completely Different', artist: 'Nobody' }]),
      null,
    );
    assert.equal(
      M.pickBestCandidate(seed, [{ id: '', title: 'Kesariya', artist: 'Arijit Singh' }]),
      null,
    );
  });

  await check('matchTracks preserves seed order, reports unmatched/progress and dedupes ids', async () => {
    const catalog = {
      'Song A Artist A': [{ id: 'a1', title: 'Song A', artist: 'Artist A' }],
      'Song B Artist B': [{ id: 'b1', title: 'Song B', artist: 'Artist B' }],
      'Song C': [{ id: 'c1', title: 'Song C', artist: 'Artist C' }],
    };
    const queries = [];
    const progress = [];
    const result = await M.matchTracks(
      [
        { title: 'Song A', artist: 'Artist A' },
        { title: 'Unmatched', artist: 'Nobody' },
        { title: 'Song C', artist: '' },
      ],
      async (query) => {
        queries.push(query);
        return catalog[query] || [];
      },
      { onProgress: (entry) => progress.push(entry) },
    );
    assert.deepEqual(result.matches.map((entry) => entry.candidate.id), ['a1', 'c1']);
    assert.equal(result.matches[0].seed.title, 'Song A');
    assert.deepEqual(result.unmatched, [{ title: 'Unmatched', artist: 'Nobody' }]);
    assert.equal(progress.length, 3);
    assert.equal(Math.max(...progress.map((entry) => entry.processed)), 3);
    assert.equal(Math.max(...progress.map((entry) => entry.matched)), 2);
    assert.ok(progress.every((entry) => entry.total === 3));

    const duplicate = await M.matchTracks(
      [
        { title: 'Song A', artist: 'Artist A' },
        { title: 'Song A', artist: 'Artist A' },
      ],
      async () => [{ id: 'a1', title: 'Song A', artist: 'Artist A' }],
    );
    assert.equal(duplicate.matches.length, 1);
    assert.equal(duplicate.unmatched.length, 0);
  });

  await check('matchTracks falls back to title and bare-title queries', async () => {
    const queries = [];
    const result = await M.matchTracks(
      [{ title: 'Tum Hi Ho (From "Aashiqui 2")', artist: 'Arijit Singh' }],
      async (query) => {
        queries.push(query);
        if (query === 'Tum Hi Ho Arijit Singh') {
          return [{ id: 'tum1', title: 'Tum Hi Ho', artist: 'Arijit Singh' }];
        }
        return [];
      },
    );
    assert.equal(result.matches.length, 1);
    assert.equal(result.matches[0].candidate.id, 'tum1');
    assert.ok(queries.includes('Tum Hi Ho (From "Aashiqui 2") Arijit Singh'));
    assert.ok(queries.includes('Tum Hi Ho (From "Aashiqui 2")'));
    assert.ok(queries.includes('Tum Hi Ho Arijit Singh'));
  });

  await check('matchTracks bounds search concurrency at 4 and survives search errors', async () => {
    let active = 0;
    let maxActive = 0;
    const seeds = Array.from({ length: 8 }, (_, index) => ({
      title: `Parallel Song ${index}`,
      artist: 'Parallel Artist',
    }));
    const result = await M.matchTracks(seeds, async (query) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 15));
      active -= 1;
      const title = query.replace(' Parallel Artist', '');
      return [{ id: `par-${title.slice(-1)}`, title, artist: 'Parallel Artist' }];
    });
    assert.ok(maxActive <= 4, `max concurrency ${maxActive} must be <= 4`);
    assert.ok(maxActive >= 2, 'expected parallel matching');
    assert.equal(result.matches.length, 8);

    const errored = await M.matchTracks(
      [{ title: 'Broken Search', artist: 'Nobody' }],
      async () => {
        throw new Error('search down');
      },
    );
    assert.equal(errored.matches.length, 0);
    assert.deepEqual(errored.unmatched, [{ title: 'Broken Search', artist: 'Nobody' }]);
  });

  // ---- fetch (injected fetch, no network) ---------------------------------

  await check('fetchPlaylistFromUrl fetches canonical page then Spotify embed', async () => {
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url, init });
      if (url.includes('/embed/')) {
        return fakeResponse({ url, body: spotifyEmbedHtml });
      }
      return fakeResponse({ url, body: '<html><body>Spotify shell</body></html>' });
    };
    const parsed = await M.fetchPlaylistFromUrl(
      'https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M?si=abc',
      { fetchImpl },
    );
    assert.equal(parsed.title, 'Bollywood Romance');
    assert.equal(parsed.tracks.length, 2);
    assert.equal(calls.length, 2);
    assert.ok(calls[0].url.startsWith('https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M'));
    assert.equal(calls[1].url, 'https://open.spotify.com/embed/playlist/37i9dQZF1DXcBWIGoYBM5M');
    for (const call of calls) {
      assert.equal(call.init.redirect, 'follow');
      assert.ok(call.init.signal, 'every fetch gets an AbortController signal');
      assert.equal(call.init.signal.aborted, false);
      assert.match(call.init.headers['User-Agent'], /Chrome\/131/);
    }
  });

  await check('fetchPlaylistFromUrl resolves spoti.fi redirect through response.url', async () => {
    const calls = [];
    const fetchImpl = async (url) => {
      calls.push(url);
      if (url === 'https://spoti.fi/abc123') {
        return fakeResponse({
          url: 'https://open.spotify.com/playlist/abc123',
          body: '<html><body>short link redirect landing</body></html>',
        });
      }
      if (url === 'https://open.spotify.com/embed/playlist/abc123') {
        return fakeResponse({ url, body: spotifyEmbedHtml });
      }
      return fakeResponse({ url, body: '' });
    };
    const parsed = await M.fetchPlaylistFromUrl('https://spoti.fi/abc123', { fetchImpl });
    assert.equal(parsed.title, 'Bollywood Romance');
    assert.deepEqual(calls, [
      'https://spoti.fi/abc123',
      'https://open.spotify.com/embed/playlist/abc123',
    ]);
  });

  await check('fetchPlaylistFromUrl fetches YouTube playlist SSR with list param', async () => {
    const calls = [];
    const fetchImpl = async (url) => {
      calls.push(url);
      if (url.startsWith('https://www.youtube.com/playlist?list=PLxyz123')) {
        return fakeResponse({ url, body: youtubeHtml });
      }
      return fakeResponse({ url, body: '<html><body>Music shell</body></html>' });
    };
    const parsed = await M.fetchPlaylistFromUrl(
      'https://music.youtube.com/playlist?list=PLxyz123',
      { fetchImpl },
    );
    assert.equal(parsed.title, 'Road Trip');
    assert.equal(parsed.tracks.length, 3);
    assert.equal(calls.length, 2);
    assert.equal(calls[1], 'https://www.youtube.com/playlist?list=PLxyz123&hl=en');
  });

  await check('fetchPlaylistFromUrl parses remote CSV and M3U files by extension/type', async () => {
    const csvCalls = [];
    const csv = await M.fetchPlaylistFromUrl('https://example.org/list.csv?v=2', {
      fetchImpl: async (url) => {
        csvCalls.push(url);
        return fakeResponse({
          url,
          contentType: 'text/csv; charset=utf-8',
          body: 'Track Name,Artist Name(s)\nSong A,Artist A\nSong B,Artist B',
        });
      },
    });
    assert.equal(csv.title, 'list');
    assert.equal(csv.tracks.length, 2);
    assert.equal(csvCalls.length, 1);

    const m3u = await M.fetchPlaylistFromUrl('https://example.org/road.m3u', {
      fetchImpl: async (url) =>
        fakeResponse({
          url,
          contentType: 'audio/x-mpegurl',
          body: '#EXTM3U\n#PLAYLIST:Road Trip\n#EXTINF:200,Artist A - Song A\nhttp://x/a',
        }),
    });
    assert.equal(m3u.title, 'Road Trip');
    assert.deepEqual(m3u.tracks, [{ title: 'Song A', artist: 'Artist A' }]);
  });

  await check('fetchPlaylistFromUrl Apple/Amazon parsers and anti-bot error', async () => {
    const apple = await M.fetchPlaylistFromUrl(
      'https://music.apple.com/in/playlist/top-hits/pl.123',
      { fetchImpl: async (url) => fakeResponse({ url, body: appleJsonLd }) },
    );
    assert.equal(apple.title, 'Top Hits');
    assert.equal(apple.source, 'applemusic');

    const amazon = await M.fetchPlaylistFromUrl(
      'https://music.amazon.com/playlists/B08TEST',
      {
        fetchImpl: async (url) =>
          fakeResponse({
            url,
            body: `<html><script type="application/ld+json">${JSON.stringify({
              '@type': 'MusicPlaylist',
              name: 'Amazon Mix',
              track: [{ name: 'Song A', byArtist: { name: 'Artist A' } }],
            })}</script></html>`,
          }),
      },
    );
    assert.equal(amazon.title, 'Amazon Mix');
    assert.equal(amazon.tracks.length, 1);

    await assert.rejects(
      () =>
        M.fetchPlaylistFromUrl('https://music.amazon.com/playlists/B08TEST', {
          fetchImpl: async (url) =>
            fakeResponse({
              url,
              body: '<html><form action="/errors/validateCaptcha">Type the characters you see in this image</form></html>',
            }),
        }),
      (error) => {
        assert.equal(error.name, 'PlaylistImportBlockedError');
        assert.match(error.message, /blocked automated access/);
        return true;
      },
    );
  });

  await check('fetchPlaylistFromUrl times out each request via AbortController and errors clearly', async () => {
    let aborted = false;
    const fetchImpl = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => {
          aborted = true;
          const error = new Error('Aborted');
          error.name = 'AbortError';
          reject(error);
        });
      });
    await assert.rejects(
      () =>
        M.fetchPlaylistFromUrl('https://music.amazon.in/playlists/B08XYZ', {
          fetchImpl,
          timeoutMs: 15,
        }),
      (error) => error.name === 'AbortError' && /Abort/.test(error.message),
    );
    assert.equal(aborted, true);

    await assert.rejects(
      () => M.fetchPlaylistFromUrl('not a playlist link', { fetchImpl }),
      /valid playlist URL/,
    );
    await assert.rejects(
      () =>
        M.fetchPlaylistFromUrl('https://example.org/unknown', {
          fetchImpl: async (url) =>
            fakeResponse({ url, body: '<html><body>No tracks here</body></html>' }),
        }),
      /Could not read tracks from this Playlist Link link/,
    );
  });

  await check('no unofficial JioSaavn API and MIT attribution present', () => {
    const source = readRepoFile('modules/melotunePlaylistImport.ts');
    assert.ok(!/jiosaavn\.sumit\.co|saavn\.sumit\.co|jiosaavn-api/i.test(source));
    assert.match(source, /MIT License/);
    assert.match(source, /Copyright \(c\) 2024 Harsh S Shah/);
    assert.match(readRepoFile('THIRD_PARTY_NOTICES.md'), /Harshshah6\/SaavnMp3-Android/);
    assert.match(readRepoFile('THIRD_PARTY_NOTICES.md'), /MIT License/);
  });

  console.log(`\n${checks - failures.length}/${checks} checks passed`);
  if (failures.length) {
    for (const failure of failures) {
      console.log(`\n--- ${failure.name}\n${failure.error && failure.error.stack}`);
    }
    process.exit(1);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
