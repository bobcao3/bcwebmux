# bcwebmux

A fast remote terminal: shells run in PTYs on your server and reach any browser
with persistent sessions, reconnect, GPU rendering, and a reusable terminal
frontend.

## Run it

```sh
# From the repository root (Zig 0.17.1 + Node.js for frontend fonts)
npm install && npm run prepare:fonts
zig build --release=small
./zig-out/bin/bcwebmux-server auth totp
./zig-out/bin/bcwebmux-sessiond &
./zig-out/bin/bcwebmux-server --origin http://localhost:8080
```

The session daemon stays running when the web server restarts. Open
http://localhost:8080 and sign in with the factor enrolled on the host
([operations guide](docs/operations.md)).

## Cross-build

From Linux, macOS, or FreeBSD (amd64/arm64) after
`npm ci && npm run prepare:fonts` (no system Go required; `daemon`, `wasm`,
`test`, and `gotest` need only Zig 0.17.1):

```sh
zig build --release=small -Dtarget=x86_64-linux-musl -Dcpu=x86_64_v2
zig build --release=small -Dtarget=aarch64-linux-musl -Dcpu=generic+v8a
```

## Layout

- [wgpu-terminal/](wgpu-terminal/): reusable `@bcwebmux/wgpu-terminal` frontend
  (WebGPU/WebGL2 + Zig/C `wasm/` + `test/`). It is **not an xterm.js-compatible
  drop-in API**.
- [daemon/](daemon/): Zig static musl `bcwebmux-sessiond` and PTY
  `bcwebmux-worker`.
- [server/](server/): pure-Go (`CGO_ENABLED=0`) HTTP(S)/HTTP/3, WebSocket, and
  WebAuthn/TOTP frontend (`bcwebmux-server`).
- [web/](web/): zero-bundler browser application UI.
- [examples/](examples/): standalone playback demo
  (`npm run prepare:fonts && zig build wasm`, serve the repository root, and
  open [asciinema-playback.html](examples/asciinema-playback.html)).
- [tests/](tests/): tiered application tests (`unit/`, `integration/`, `e2e/`).

## Development

```sh
zig build                       # dev build (all targets)
zig build daemon                # sessiond + worker only
zig build server                # pure-Go bcwebmux-server only
zig build wasm                  # terminal.wasm and its native notices/licenses
zig build web                   # fast UI staging for --web-root ./zig-out/web
zig build test && zig build gotest
```

With Node.js installed (`npm install`):

```sh
npm run test:unit
npm run test:wasm
npm run test:integration
npm run test:e2e
```

## Status and non-goals

Usable application; private terminal workspace (unpublished); Kitty graphics are
a static subset; no offline PWA ([docs/](docs/README.md)).

## License

First-party code is MIT ([LICENSE](LICENSE)); redistributions ship
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) and the license texts it points
to.
