# Third-party notices

First-party code in this repository — everything under `wgpu-terminal/`,
`daemon/`, `server/`, `web/`, `examples/`, `tests/`, `scripts/`, `docs/`, and
the build files at the repository root — is licensed under the
[MIT License](LICENSE).

This file lists the third-party components that this repository vendors, fetches
at build time, or compiles into the artifacts it produces, together with the
license that applies to each and where its license text lives. The list was
derived from `build.zig.zon`, `package.json`, `server/go.mod`, and the contents
of built artifacts.

If you redistribute build outputs (`bcwebmux-server`, `bcwebmux-sessiond`,
`bcwebmux-worker`, `terminal.wasm`, or the served web assets), ship this file
and the license texts it points to alongside them.

## Compiled into the produced artifacts

### Ghostty

- **License:** MIT
- **Copyright:** Copyright (c) 2024 Mitchell Hashimoto, Ghostty contributors
- **Used as:** the `ghostty-vt` Zig module from the `bobcao3/ghostty` fork
  pinned in `build.zig.zon`. The browser terminal and session daemon use it for
  terminal state. The worker uses its Kitty graphics parser.
- **License text:** installed by `zig build licenses` as
  `zig-out/share/licenses/Ghostty.txt` and
  `zig-out/wgpu-terminal/licenses/Ghostty.txt`. Upstream:
  <https://github.com/ghostty-org/ghostty>.

### Dependencies fetched through Ghostty

- **Wuffs** (Wrangling Untrusted File Formats Safely) — MIT **or** Apache-2.0 —
  Copyright 2023 The Wuffs Authors. Ghostty uses Wuffs for Kitty pixel
  operations. The worker also uses it to decode PNG and zlib streams. The
  terminal package includes `licenses/Wuffs.txt`.
- **uucode** (µUnicode) — MIT — Copyright (c) 2026 Jacob Sandlund. Supplies
  Unicode tables on both targets. The terminal package includes
  `licenses/uucode.txt`. The Unicode data is covered by the
  [Unicode License v3](https://www.unicode.org/license.txt).

### kb

- **License:** zlib license
- **Copyright:** (C) Copyright 2024-2025 Jimmy Lefevre
- **Used as:** `kb_text_shape.h` font shaping, built from source declared in
  `build.zig.zon`; compiled into `terminal.wasm` only, as the browser terminal's
  shaping backend.
- **License text:** installed as `zig-out/share/licenses/kb.txt` and
  `zig-out/wgpu-terminal/licenses/kb.txt`.

### stb (stb_truetype.h)

- **License:** public domain (Unlicense), with the MIT License as a documented
  alternative
- **Copyright:** narrow waivers only; see the header for the exact statements
- **Used as:** `stb_truetype.h` rasterization, declared in `build.zig.zon` and
  compiled into `terminal.wasm` only, as the browser terminal's rasterization
  backend. The dual statement is in the header's comment block.

### zstd

- **License:** BSD 3-Clause
- **Copyright:** Copyright (c) Meta Platforms, Inc. and affiliates. All rights
  reserved.
- **Used as:** pinned v1.6.0 in `build.zig.zon`, linked into the session daemon
  by `build/zstd.zig`. Its decoder also runs in `terminal.wasm`.
- **License text:** installed as `zig-out/share/licenses/zstd-LICENSE.txt` and
  `zig-out/wgpu-terminal/licenses/zstd.txt`.

### libwebp

- **License:** BSD 3-Clause, with Google's additional patent grant
- **Copyright:** Copyright (c) 2010, Google Inc. All rights reserved.
- **Used as:** pinned in `build.zig.zon` and built by `build/webp.zig`. The PTY
  worker uses libwebp to decode, resize and encode Kitty images.
- **License text:** installed as `zig-out/share/licenses/libwebp-COPYING.txt`,
  with the patent grant in `zig-out/share/licenses/libwebp-PATENTS.txt`.

### JetBrains Mono Nerd Font

- **License:** SIL Open Font License 1.1
- **Copyright:** Copyright 2020 The JetBrains Mono Project Authors
- **Used as:** the served terminal font (`JetBrainsMonoNerdFontMono-*.ttf`),
  fetched and SHA-256-verified from the pinned `ryanoasis/nerd-fonts` `v3.5.1`
  commit by `wgpu-terminal/scripts/prepare-fonts.mjs`.
- **License text:** [web/fonts/OFL.txt](web/fonts/OFL.txt), also installed to
  `wgpu-terminal/dist/fonts/OFL.txt` and `zig-out/share/licenses/OFL.txt`.

### Noto Color Emoji

- **License:** SIL Open Font License 1.1
- **Copyright:** Copyright 2021 Google Inc. All Rights Reserved.
- **Used as:** the served emoji fallback font
  (`fonts/NotoColorEmoji-Regular.woff2`), installed from the
  `@fontsource/noto-color-emoji` 5.3.2 npm package declared in `package.json`.
- **License text:**
  [@fontsource/noto-color-emoji/LICENSE](https://unpkg.com/@fontsource/noto-color-emoji@5.3.2/LICENSE),
  copied to `fonts/NotoColorEmoji-OFL.txt` and
  `zig-out/share/licenses/NotoColorEmoji-OFL.txt`.

### lit-html (session drawer rows)

- **License:** BSD-3-Clause
- **Copyright:** Copyright 2017 Google LLC
- **Used as:** the vendored `web/lib/lit-html/` ES modules (`lit-html.js`,
  `directive.js`, `directive-helpers.js`, `directives/repeat.js`), copied from
  the `lit-html` 3.3.3 npm package and served as web assets. They render the
  session drawer rows.
- **License text:** [web/lib/lit-html/LICENSE](web/lib/lit-html/LICENSE), which
  is also served next to the modules and installed to
  `zig-out/share/licenses/lit-html.txt`.

### Go dependencies

Downloaded using `server/go.mod` and `server/go.sum`, then linked into
`bcwebmux-server`. The license links below identify the pinned module versions:

| Module                                | License      | Copyright                                                                   | License text                                                                   |
| ------------------------------------- | ------------ | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `github.com/BurntSushi/toml`          | MIT          | Copyright (c) 2013 TOML authors                                             | <https://pkg.go.dev/github.com/BurntSushi/toml@v1.6.0?tab=licenses>            |
| `github.com/coder/websocket`          | ISC          | Copyright (c) 2025 Coder                                                    | <https://pkg.go.dev/github.com/coder/websocket@v1.8.17?tab=licenses>           |
| `github.com/fxamacker/cbor/v2`        | MIT          | Copyright (c) 2019-present Faye Amacker                                     | <https://pkg.go.dev/github.com/fxamacker/cbor/v2@v2.10.0?tab=licenses>         |
| `github.com/go-viper/mapstructure/v2` | MIT          | Copyright (c) 2013 Mitchell Hashimoto                                       | <https://pkg.go.dev/github.com/go-viper/mapstructure/v2@v2.5.0?tab=licenses>   |
| `github.com/go-webauthn/webauthn`     | BSD 3-Clause | Copyright (c) 2025 github.com/go-webauthn/webauthn authors                  | <https://pkg.go.dev/github.com/go-webauthn/webauthn@v0.18.2?tab=licenses>      |
| `github.com/go-webauthn/x`            | BSD 3-Clause | Copyright (c) 2021-2023 github.com/go-webauthn authors                      | <https://pkg.go.dev/github.com/go-webauthn/x@v0.4.1?tab=licenses>              |
| `github.com/golang-jwt/jwt/v5`        | MIT          | Copyright (c) 2012 Dave Grijalva, 2021 golang-jwt maintainers               | <https://pkg.go.dev/github.com/golang-jwt/jwt/v5@v5.4.0?tab=licenses>          |
| `github.com/google/go-tpm`            | Apache-2.0   | Copyright 2018 Google Inc.                                                  | <https://pkg.go.dev/github.com/google/go-tpm@v0.9.8?tab=licenses>              |
| `github.com/google/uuid`              | BSD 3-Clause | Copyright (c) 2009,2014 Google Inc. All rights reserved.                    | <https://pkg.go.dev/github.com/google/uuid@v1.6.0?tab=licenses>                |
| `github.com/philhofer/fwd`            | MIT          | Copyright (c) 2014-2015 Philip Hofer                                        | <https://pkg.go.dev/github.com/philhofer/fwd@v1.2.1?tab=licenses>              |
| `github.com/quic-go/quic-go`          | MIT          | Copyright (c) 2016 the quic-go authors & Google, Inc.                       | <https://pkg.go.dev/github.com/quic-go/quic-go@v0.66.0?tab=licenses>           |
| `github.com/quic-go/qpack`            | MIT          | Copyright 2019 Marten Seemann                                               | <https://pkg.go.dev/github.com/quic-go/qpack@v0.6.0?tab=licenses>              |
| `github.com/tinylib/msgp`             | MIT          | Copyright (c) 2014 Philip Hofer; portions Copyright (c) 2009 The Go Authors | <https://pkg.go.dev/github.com/tinylib/msgp@v1.6.5?tab=licenses>               |
| `github.com/x448/float16`             | MIT          | Copyright (c) 2019 Montgomery Edwards⁴⁴⁸ and Faye Amacker                   | <https://pkg.go.dev/github.com/x448/float16@v0.8.4?tab=licenses>               |
| `rsc.io/qr`                           | BSD 3-Clause | Copyright (c) 2009 The Go Authors                                           | <https://pkg.go.dev/rsc.io/qr@v0.2.0?tab=licenses>                             |
| `golang.org/x/crypto`                 | BSD 3-Clause | Copyright 2009 The Go Authors                                               | <https://pkg.go.dev/golang.org/x/crypto@v0.62.0?tab=licenses> (plus `PATENTS`) |
| `golang.org/x/net`                    | BSD 3-Clause | Copyright 2009 The Go Authors                                               | <https://pkg.go.dev/golang.org/x/net@v0.65.0?tab=licenses> (plus `PATENTS`)    |
| `golang.org/x/sys`                    | BSD 3-Clause | Copyright 2009 The Go Authors                                               | <https://pkg.go.dev/golang.org/x/sys@v0.51.0?tab=licenses> (plus `PATENTS`)    |
| `golang.org/x/text`                   | BSD 3-Clause | Copyright 2009 The Go Authors                                               | <https://pkg.go.dev/golang.org/x/text@v0.45.0?tab=licenses> (plus `PATENTS`)   |

The module archives downloaded into Go's module cache contain their license
texts. Redistributors must include those texts with the built artifacts;
`scripts/package-server.mjs` bundles the exact active module licenses declared
in `server/go.mod`.

## Build and test tools

These are used to build or test but are neither committed to this repository nor
included in the artifacts:

- **Zig toolchain** (0.17.1), installed by the developer or CI. The build
  downloads and verifies the **Go toolchain** pinned in
  `toolchains/go-manifest.json`.
- **Ghostty build helpers** `aro` (MIT, Copyright (c) 2021 Veikka Tuominen) and
  `translate_c`.
- **npm dependencies** — `npm install` resolves `@fontsource/noto-color-emoji`
  (covered above), the workspace packages, and the dev/test-only `prettier` and
  `sharp` (Apache-2.0) packages. Native-only Zig targets (`daemon`, `wasm`,
  `test`, `gotest`) do not require Node/npm.
- **Chromium** and **OpenSSL**, used by the browser and HTTPS test suites.

## Referenced at runtime

[`examples/asciinema-playback.html`](examples/asciinema-playback.html) links to
and fetches the asciinema recording <https://asciinema.org/a/664965> in the
browser. The recording is not redistributed here; its terms are those of its
author and asciinema.org.
