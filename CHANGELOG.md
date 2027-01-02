# Changelog

All notable changes to this project are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/spec/v2.0.0.html). Before 1.0.0 the
project makes no backward-compatibility promise.

## [Unreleased]

## [0.0.10] - 2027-01-02

### Fixed

- Concurrent `anc build` runs from one installed package no longer share an Astro cache, which
  could fail one of them with `EPERM` or `ENOENT` (seen on Windows). Each build now keeps the
  cache in its own private workspace.

## [0.0.9] - 2027-01-01

### Changed

- `pnpm run verify` reuses a cached pass for a check whose inputs are unchanged, and reruns only
  the test files whose inputs changed; CI and `pnpm run verify --full` never read the cache. CI
  runs the gate as eight `--shard=i/n` jobs and one aggregate `verify` job that requires them all.
  The test suite starts beside the build, and only the files that read `dist/` wait for it.
- The test suite drops files that restated other gates and runs most CLI invocations in warm
  processes that keep Astro loaded; every removed assertion names the gate that still covers it.
  No shipped file changes.

### Fixed

- The test suite passes on Windows: preload specifiers, font and path assumptions, and browser
  teardown no longer fail there.
- A failing check in `pnpm run verify` now shows the end of its output, where the runner prints
  the failures, instead of only its first lines.

## [0.0.8] - 2026-12-29

### Fixed

- A bound graph's edge deduplication key no longer embeds a raw NUL byte in the emitted Worker
  chunk. The separator is built without a control character, so every shipped text artifact stays
  text to `grep`, `git diff`, and a host script that reads the chunk; `tests/built-output.test.ts`
  gates the absence across the built HTML, CSS, JS, JSON, XML, and text files.

## [0.0.7] - 2026-12-29

### Added

- Seven built-in theme presets — `garden` (the default), `songban`, `cyanotype`, `zettel`,
  `marginalia`, `instrument`, and `interchange` — selected by a new `theme:` key in
  `publish.config.yaml`, each defining light and dark token palettes and typography that meet a
  WCAG 2.2 AA contrast floor. A preset and the reader's colour-scheme polarity are separate
  attributes (`data-theme` and `data-scheme`), so following the system preference no longer changes
  which aesthetic is shown. The build writes the publisher's preset into the static page, so a
  scripting-disabled reader still receives it, and a translated reader control switches presets or
  returns to the publisher default. No preset adds a webfont or relaxes the CSP.
- Reading components rendered at build time from ordinary Markdown and standard fenced blocks:
  `csv` and `tsv` fences become semantic tables (RFC 4180 quoting, ragged rows padded, an
  unterminated quote fails the build) inside the same focusable scroll region as GFM tables, with a
  capability-gated expand/sort/filter module; `timeline` fences become an ordered timeline list;
  `math` and `chem` fences become formula cards carrying an optional title and label, with
  chemistry typeset through mhchem and a copy control for the TeX source; `> [!kind]-` and
  `> [!kind]+` callouts render as native, script-free `<details>`; and a full-size image viewer
  opens on a content image. Every construct keeps a readable scripting-disabled path, and a page
  loads a feature stylesheet or module only when its own content uses it.
- Three embed surfaces that stay plain fenced blocks: `cards` renders published notes and external
  links as a build-time card grid; `graph` renders a bounded induced subgraph as build-time SVG
  with an equivalent disclosure table and offers interactivity through the existing lazy Worker
  only after an explicit action; `geojson` and `map` render Web Mercator SVG offline with a
  feature table and a local pan/zoom viewer, and contact a tile server only when the site
  configures `map.tiles` and the block opts in. None of them changes the SQLite schema or adds a
  public structured artifact.
- `anc media upload`, `anc media check`, and `anc media pull` apply the build's own image pipeline
  — validation, metadata strip, WebP policy, SVG rasterization, content-addressed naming,
  conditional upload, public readback — through any S3-compatible bucket; `provider: r2 | s3`,
  `region`, and `addressing: path | virtual` cover Cloudflare R2, AWS S3, Alibaba OSS, Tencent
  COS, Backblaze B2, MinIO, and Garage with no storage SDK. `pull` verifies each object's SHA-256
  and rewrites Markdown back to relative local paths, so the site still builds offline.
- `schema/publish-config.schema.json`, generated from the configuration validator's exported
  constants and gated against drift, is committed, shipped in the package, and exposed as the
  `./schema/publish-config.schema.json` export for editors. Setting `llms: true` in
  `publish.config.yaml` publishes `/llms.txt` and one `/notes/<slug>.md` per published note,
  projected from the validated compiler IR; without the key, no such route exists.

### Changed

- Math is rendered to native MathML at build time and only in the delivered HTML. Display math,
  inline math and formula cards share that path, so a scripting-disabled reader reads typeset
  formulas instead of TeX source, no Temml bundle reaches the browser, and Pagefind no longer
  needs a math exclusion. The client math mode, its scripts, the client-runtime plugin path, and
  the vendored-chunk provenance machinery built for them are gone; renderer output carrying an
  `id`, an empty anchor, or an authored colour fails the build.
- The build scales near-linearly to 10,000 published notes. `/`, `/recent/`, `/tags/<key>/`, and
  `/collections/<key>/` paginate into static `…/page/<n>/` documents with canonical and
  `rel="prev"`/`rel="next"` links, bounding every generated HTML document while every note stays
  reachable without JavaScript. Output promotion copies beside `--out`, swaps by rename, and
  restores the previous site when a copy or swap fails; a read-only package root falls back to the
  OS temporary directory. An oversized git history no longer drops every created date, because
  `git log` is streamed instead of read through a fixed 64 MiB buffer.
- Related-note ranking is exact at linear cost: the top five keep the previous order for every
  corpus with no SQLite schema change, and the six paginated snapshot statements order by the
  `nodes.id` integer key instead of sorting joined rows by slug.
- Published raster images lose their EXIF, GPS, XMP, and IPTC metadata even when the container is
  kept as passthrough; an oriented still is re-encoded in its own container, an ICC profile is
  preserved, and an animated WebP carrying orientation is refused rather than published unrotated.
  `/about/` and `/privacy/` follow the configured site language instead of always rendering
  English. Every rendered table sits in a focusable horizontal scroll region, so a wide table no
  longer overflows a 320 px viewport. `/_assets/*` and the hashed `/wasm/sqlite3.*.wasm` module
  carry `Cache-Control: public, max-age=31536000, immutable`. The author-specific `msw/` path rule
  is gone, so a note that merely discusses Mock Service Worker builds.
- A note's title and excerpt are projected from the parsed Markdown document rather than stripped
  by pattern, and they are derived after link resolution from the same document the page renders. A
  `#` line inside a fenced or indented code block is no longer read as a heading, emphasis markers
  no longer reach a plain-text excerpt, and a math span is removed without stranding the punctuation
  around it. A note that declares no title and carries no `h1` still publishes under its slug.
- The locked production tree moves to `astro` 7.4.14, `sharp` 0.35.6, and `temml` 0.14.1, with
  routine minor-and-patch updates across the dev toolchain and Dependabot's pinned actions.
- Release qualification only: the tarball smoke asserts its Pagefind positive control against the
  delivered `<body>`, because the projected note excerpt now places the joined marker in the
  page's description metadata. The published package is unchanged by this fix.

### Removed

- The client math runtime leaves the package: `scripts/vendor-provenance.ts`, the math client
  scripts, and the `MATH_EXEMPT` residue exemption are deleted. `style-src 'self'` is unchanged and
  the build still emits no `style` attribute, `<style>` element, or inline script.

## [0.0.5] - 2026-11-16

### Changed

- A `mermaid` fence is rendered to SVG at build time by `pele` 1.13.0 instead of in the reader's
  browser at page load by Mermaid, and the diagram is now part of the delivered markup: it needs
  no script to appear, and no diagram runtime ships with the site. The rendered appearance of the
  same source can change, because the layout engine is now `pele`'s rather than Mermaid's. The
  syntax keeps its name — the fence keyword stays `mermaid`, the emitted `figure` keeps
  `data-diagram="mermaid"`, and an unnamed diagram keeps the same kind-based caption fallback —
  because that keyword names the diagram syntax, not the renderer. The generated SVG carries its
  theme-dependent paint as custom properties that `diagram.css` defines from the site's tokens, so
  a diagram follows the system preference and the theme toggle with no second stylesheet and no
  script. A source `pele` cannot parse stops the build, and so does an author declaration the
  adapter refuses to convert: `style`, `classDef`, `linkStyle`, and a `%%{init: …}%%` theme are
  refused by name, with the declaration and the remedy in the message, rather than converted or
  silently dropped.
- The shipped Content-Security-Policy no longer relaxes `style-src`: the policy in
  `public/_headers`, and the `<meta>` copy the site generates from it, now read
  `style-src 'self'`, where `0.0.4` shipped `'self' 'unsafe-inline'`. The strict value is what the
  build already emits: a build-time page carries no `style` attribute and no `<style>` element —
  the diagram renderer's root block is re-created by `diagram.css` and its element-level
  declarations ride classes and presentation attributes — and the client math runtime rewrites
  Temml's inline declarations into classes before they reach the page. Hashes alone cannot cover
  a `style=` attribute: that needs `'unsafe-hashes'`, which this CSP forbids by name and by gate.
- The locked production tree moves forward inside the specifiers `package.json` already declares:
  `astro` from 7.4.8 to 7.4.11, with its own sub-packages, and `sanitize-html` from 2.18.1 to
  2.18.2, as routine minor-and-patch updates. No specifier moves and no configuration key changes
  with them.

### Removed

- The Mermaid engine leaves the package. `mermaid` and the tree it carried — `cytoscape`,
  `dagre-d3-es`, `dompurify`, `elkjs`, `katex`, `uuid` — are gone from the dependency graph, and
  `pele` 1.13.0 is pinned in their place. `happy-dom` moves from `dependencies` to
  `devDependencies`, since its only surviving consumer is a test, so an install of the published
  package no longer carries a DOM shim either.

## [0.0.4] - 2026-11-14

### Added

- `node scripts/check-deployed-site.ts --origin <url> --browser` adds an **opt-in** browser leg
  that drives the same origin in Chromium and asserts what the page then does with the bytes it
  served. The first `/notes/<slug>/` link the served `/` names must open its preview panel with
  the Worker chunk, the snapshot, and the WASM module all requested; any console error, uncaught
  page error, failed request, or 4xx/5xx response fails the run, and nothing is filtered as
  noise. Tag browsing is checked against each route's own static membership — every examined
  route and every loaded window, with the union required to render that route's static list
  completely once it stops offering continuations — and a **validated empty tag index** passes
  with an explicit no-tags observation rather than failing. Titles are compared under the HTML
  rule — after a one-pass entity decode, runs of ASCII whitespace collapsed and every other code
  point kept — and every non-GET request is refused at the request layer before it reaches the
  origin. The leg is off by default and the HTTP pass is unchanged; Playwright is a devDependency
  of this repository rather than of the published package, so a consumer runs
  `npm install playwright` and `npx playwright install chromium` first, and a host without
  Chromium fails the run rather than skipping it. Its measurement limits belong to the check:
  routing every request so a non-GET method can be refused disables Chromium's HTTP cache for the
  session and blocks service workers, so the leg is evidence about the origin's bytes and about a
  refusal, not about a returning reader's cache state. Recorded baseline against this project's
  GitHub Pages site (Chromium 156.0.8078.4, Playwright 1.64.1): 14 assertions passed, 0 failed —
  the nine HTTP assertions plus five browser ones; no tag there offers a continuation, so that
  half is exercised by the fixture gate instead.

### Changed

- The tag list renders a window of 120 logical rows positioned from scroll geometry instead of
  appending each page to the DOM. At 10,000 notes a continuation is **24.3 ms p95** against
  292-295 ms in `0.0.3`, with a flat growth ratio (0.64x) and 121 rendered rows regardless of
  position; `aria-posinset`/`aria-setsize` and the visible numbering still describe the whole
  list, and the static no-JS route stays complete. Row heights are measured per row (titles
  wrap) through a Fenwick index, so positioning costs O(log n) rather than O(n) in the logical
  position.
- `globalGraph()` asks SQLite for candidates at or above the 60th-highest degree rather than
  materialising every node row and a corpus-wide degree aggregate: the warm Worker operation at
  10,000 notes falls from 224.5 ms to 40.3 p50 / 50.4 p95 ms, and the drawn set is identical to
  the previous algorithm for every corpus and tag. Evidence and limits in the
  [0008 addendum](docs/goals/archive/0008-acceptable-browser-cost.md).

## [0.0.3] - 2026-11-10

### Added

- Local images referenced by a published note are published. PNG, JPEG, GIF, WebP, and AVIF
  are published under `/_assets/<sha256>-<name>` and deduplicated by content, so an animation
  keeps every frame and one picture is one file however many notes embed it. (JPEG and PNG may
  be replaced by a smaller WebP candidate; the entry below states that policy.)
  A reference resolves relative to the note and then to the content root, with no basename
  fallback. A missing, excluded, escaping, or unsupported image fails the build rather than
  shipping a broken picture, and the previously built site stays in place; a static SVG is
  supported by the entry below. Remote images are left as written and never fetched. That
  change added no configuration key, deployment step, or browser script; the 0011 entry below
  adds the encoder and may replace JPEG/PNG bytes, while passthrough originals are not
  scrubbed.
- A local, self-contained **static SVG** referenced by a published note is published as
  **lossless WebP** with its transparent background preserved; the XML source never reaches
  `dist/`, Pagefind, SQLite, the asset inventory, or a browser. The build validates a
  namespace-aware, fail-closed subset (`saxes` 6.0.0 for XML, `css-tree` 3.2.1 for `<style>`,
  `style` attributes and URL-bearing presentation attributes): DTDs and entity declarations,
  XInclude, `script`/event handlers, `foreignObject`, animation, external stylesheets, a
  nested `<style>`, every CSS at-rule, every non-fragment `url()`/`href`,
  `file:`/`http(s)`/relative references, embedded `data:` assets, `xml:base`,
  `<metadata>`, and foreign namespaces are refused with named reasons. Same-document
  fragment references remain available to gradients, patterns, masks, clip paths, markers
  and filters. The document is rasterized from its bytes by the pinned sharp/librsvg at 2×
  its logical size (absolute `width`/`height` honoured, a missing side inferred from the
  `viewBox`, `viewBox`-only laid out at the article measure), encoded losslessly, and
  verified for WebP MIME, dimensions, aspect ratio and visible pixels; a fully transparent
  render is a failure. A finite work budget bounds the 8 MiB source, CSS, elements, text,
  `<use>` expansion (16,384 instances), filter primitives, filter regions, convolution
  kernels and output pixels, and proportional downscale replaces an unbounded surface.
  Missing host-font coverage fails with the code point named rather than publishing tofu;
  the check follows the host's fontconfig accept/reject selection and no font is bundled.
  The published picture's artifact `width`/`height` is **half the emitted raster**: the author's
  logical CSS size when no clamp applies, so a 600-pixel diagram publishes a 1,200-pixel WebP
  and still lays out at 600; when the output budget clamps, the layout shrinks with the raster
  (a 4000×4000 diagram emits 2449×2449 and lays out at 1225×1225). A failed conversion fails the
  build and leaves the previous output byte-identical.
- Referenced JPEG and PNG images are published WebP-first when that is worthwhile, with no
  author configuration. A JPEG photograph becomes lossy WebP at quality 80 / effort 4 and is
  kept only when its emitted bytes are smaller; an 8-bit PNG screenshot, diagram, or alpha
  graphic becomes **lossless** WebP and is kept only when smaller. A 16-bit or other-depth
  PNG is published unchanged because WebP lossless cannot carry it without reducing visible
  values. Existing WebP/AVIF, every GIF or animated WebP, and every APNG publish unchanged,
  frame for frame. The encoder is pinned `sharp` 0.35.5 with its prebuilt platform packages:
  no system CLI, `cwebp`, `libvips` install, new configuration key, browser script, resizing,
  or responsive-variant matrix. Public identity is the SHA-256 of the emitted bytes, so
  duplicate outputs deduplicate and unchanged builds keep their URLs. EXIF orientation is
  applied before metadata removal on a transcode, dimensions come from the emitted bytes,
  and output format, size, and orientation are validated. A structural completeness gate
  checks every source before decoding — PNG chunk lengths, CRCs and final `IEND`; GIF trailer
  and descriptor count; JPEG `EOI`; WebP RIFF size; AVIF boxes and primary extent — so
  corrupt, truncated, or over-budget images fail the build under finite decoded-pixel,
  source-byte, and deadline limits, preserving the previous output. **Passthrough originals
  keep their metadata**, and ANC does not promise to scrub them.
- A block image's explicit Markdown title — in its own paragraph or alone in a list item —
  becomes a visible `<figcaption>` inside a semantic `<figure>`; `alt` stays the
  accessible alternative and is never promoted to visible prose. Uncaptioned,
  decorative, inline, and link-wrapped images keep their existing markup. The build
  reads intrinsic PNG/JPEG/GIF/WebP/AVIF dimensions from the already-published bytes
  and emits `width`/`height` so layout space is reserved; a malformed dimension header,
  or a JPEG/WebP/PNG EXIF or AVIF transform that changes the displayed orientation,
  yields no attributes rather than a guess. That is separate from source completeness:
  a truncated container is a build failure. The first image loads eagerly, later images
  lazily, and all decode asynchronously; that change added no dependency, browser script,
  configuration key, or image metadata store.
- A separate, **opt-in** deployment step — `anc build --release --media r2` — publishes those
  same content-addressed assets to Cloudflare R2 and points the emitted `<img>` elements at an
  absolute custom domain. The object key is the artifact's own `_assets/<sha256>-<name>`, so a
  local asset and its remote object are one identity; uploads are conditional
  (`If-None-Match: *`) with the emitted MIME type, immutable caching and a `Content-MD5` of the
  exact payload, and a `412` reads and hashes the existing object instead of overwriting it. All
  objects are made available before every public URL is fetched and hashed; only then is a site
  that references them promoted, and a failure leaves the previous output in place. Ordinary
  `build`, `preview` and `build --release` stay offline and never load the signer. Configuration
  is one narrow `media:` table naming the bucket, an HTTPS endpoint, a public base URL and two
  environment-variable **names**; non-HTTPS endpoints, `r2.dev`, userinfo and unknown keys are
  refused at parse time. It adds the pinned `aws4fetch` 1.0.20 (one package, no transitive
  dependency) and no other dependency. A live bucket and custom domain are not yet exercised.

### Changed

- Documentation states the published state: `@wxxb789/anc` is on npm with provenance, the
  quick start installs from the registry, and the Action can be pinned by release tag
  (`@v0.0.2`, `@v0`) instead of only by commit SHA.

### Fixed

- An image whose filename carries `#`, `&`, `?` or `%` is resolvable from its
  percent-encoded Markdown destination. The resolver now splits the authored fragment first
  and decodes the path once, so `chart%23one.png` names `chart#one.png` while
  `chart%2523one.png` names a file literally called `chart%23one.png`; previously all four
  escapes were left encoded and the build failed as if the file were missing. The emitted
  URL percent-encodes the name, so the browser and the exact output inventory agree on the
  byte-identical file.

## [0.0.2] - 2026-11-07

### Security

- Updated production dependencies to clear the critical and high advisories
  reported against `astro` and `sanitize-html`.
- A UTF-8 byte-order mark or a padded opening `---` no longer hides a note's
  frontmatter, so `publish: false` holds for those files too.
- Reference-style links and their definitions go through the link resolver,
  so a definition pointing at a withheld note resolves to `/private/` and
  records the same edge as an inline link.
- Page, feed, and sitemap dates are normalised to UTC, so a committer's local
  UTC offset is no longer published.
- The Content-Security-Policy is also emitted as a `<meta>` tag, so hosts that
  ignore `_headers` still apply it (except `frame-ancestors`, which a meta tag
  cannot carry).
- A `.md` symbolic link whose target lies outside the content directory is
  dropped unread instead of publishing the external file.
- An unterminated leading `---` block that carries `publish:` fails the build
  however long it is, rather than only within its first 64 lines.

### Added

- Notes whose filenames contain no ASCII letters or digits, such as CJK-only
  names, get Unicode slugs with a deterministic hash fallback instead of being
  dropped.
- A site-level `language` key in `publish.config.yaml` sets the default
  document and navigation language.
- `anc --version` (and `-v`) prints the package version.
- The published tarball includes `LICENSE`.

### Fixed

- Runtime and accessibility fixes in the browser scripts.
- Client-rendered math parses TeX commands again: the bundler had corrupted the
  shipped renderer, so `\sum` or `\alpha` rendered as separate letters.
- The test suite runs on a Windows development host.
- Build-time gantt diagrams no longer draw a "today" line from the wall clock.
  It moved a pixel between two renders of identical Markdown, which made the
  determinism gate fail intermittently on `main` and would have changed the
  bytes of a rebuilt page.

### Changed

- CI hardening: third-party actions are pinned to commit SHAs, jobs have
  timeouts and concurrency groups, the Action-parity workflow also runs on
  pushes to `main`, a scheduled job runs `pnpm run build:fixture`, and
  Dependabot watches npm and GitHub Actions dependencies.
- Documentation states the real distribution state: the package is not yet on
  npm, the Action is pinned by commit SHA until release tags exist, and a site
  must be served at a domain root.
- Publication runs in CI: pushing a `vX.Y.Z` tag re-runs the release gates and
  publishes the compiled tarball through npm trusted publishing, so the
  repository stores no npm token. Release notes stay a maintainer step, written
  from the `CHANGELOG.md` section.
- A one-click `release` workflow bumps the version, moves the `Unreleased`
  CHANGELOG section under it, tags the commit, and dispatches publishing. It
  refuses a release commit that changes anything besides `package.json` and
  `CHANGELOG.md`.

## [0.0.1] - 2026-09-20

### Added

- First versioned state of the package under the scoped name `@wxxb789/anc`,
  which reserves the name. It is not a 0.1.0 candidate, was not tagged, and has
  not been published to npm.

[Unreleased]: https://github.com/wxxb789/anc/commits/main
[0.0.10]: https://github.com/wxxb789/anc/compare/v0.0.9...v0.0.10
[0.0.9]: https://github.com/wxxb789/anc/compare/v0.0.8...v0.0.9
[0.0.8]: https://github.com/wxxb789/anc/compare/v0.0.7...v0.0.8
[0.0.7]: https://github.com/wxxb789/anc/compare/v0.0.5...v0.0.7
[0.0.5]: https://github.com/wxxb789/anc/compare/v0.0.4...v0.0.5
[0.0.4]: https://github.com/wxxb789/anc/compare/v0.0.3...v0.0.4
[0.0.3]: https://github.com/wxxb789/anc/compare/v0.0.2...v0.0.3
[0.0.2]: https://github.com/wxxb789/anc/compare/v0.0.1...v0.0.2
[0.0.1]: https://github.com/wxxb789/anc/commit/0fa2c75
