# Third-party notices

## Melotune (formerly SaavnMp3)

Portions of `modules/melotunePlaylistImport.ts` are adapted from Melotune's
external playlist parser, fetcher and track matcher:

- Source: https://github.com/Harshshah6/SaavnMp3-Android
- Reference commit: `d7dea2bc6536c2a1e22640f9fc0eaec404458952`
- Upstream files: `utils/ExternalPlaylistParser.kt`,
  `utils/ExternalPlaylistFetcher.kt`, `utils/PlaylistTrackMatcher.kt`
- License: MIT

The port keeps Melotune's page/structured-text parsers and matching heuristics,
but resolves matched tracks through Streamify's existing YouTube Music search
instead of Melotune's unofficial JioSaavn API.

```
MIT License

Copyright (c) 2024 Harsh S Shah

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
