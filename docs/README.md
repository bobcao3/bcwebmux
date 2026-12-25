# Documentation

All first-party architecture, operations, behavior, and design documents live in
this repository-root `docs/` directory.

## Topics

- [Operations and configuration](operations.md): building, session daemon
  lifecycle, authentication, TLS/HTTP/3, reverse-proxy forwarding, access logs,
  and development commands.
- [FIDO2 authentication](authentication.md): authenticator-app enrollment from
  the CLI, browser login and per-device security key management, session and
  reset semantics.
- [Connection lifecycle](connection-lifecycle.md): connection ownership,
  liveness, recovery, backpressure, and replay contracts.
- [Mobile text interactions](mobile-interactions.md): paste support, virtual
  keyboard viewport pan/resize modes, interaction audit results, remaining
  limitations, and physical-device checks.
- [Glyph cache design](glyph-cache-design.md): cell-sized glyph slots, shared
  atlas ownership, capacity limits, and terminal partitions.
- [Kitty graphics design](kitty-graphics.md): local Ghostty checkout, WASM
  portability, checkpoint continuation, browser rendering and server-side WebP
  transcoding; compilation alone does not complete image support.
- [Hardening proposals](hardening-design.md): proposal — moving the mirror
  terminal into the session worker, trimming the unauthenticated status
  endpoint, and replacing the global sign-in limiter.

## Component guides

- [Repository overview](../README.md)
- [Terminal package build, embedding, and API usage](../wgpu-terminal/README.md)

## Storage conventions

- Add topic documents here, not in component-local `docs/` directories.
- Use descriptive lowercase, hyphen-separated filenames, such as
  `connection-lifecycle.md`.
- Keep the root and component `README.md` files as entry points for setup and
  usage; link to topic documents rather than duplicating them.
- List new topic documents in this index and label proposals as proposals.
- Use relative Markdown links resolved from the containing document. When
  describing source paths in prose or code, use repository-root-relative paths
  unless another base is explicitly stated.
- Keep vendored documentation, license notices, generated files, and dependency
  caches in their existing locations; they are not part of this docs index.
