// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Cheng Cao

const std = @import("std");
const Translator = @import("translate_c").Translator;
const go_build = @import("build/go.zig");
const webp_build = @import("build/webp.zig");
const zstd_build = @import("build/zstd.zig");

const BuildMode = struct {
    base: std.lang.Optimize,
    is_release: bool,
    daemon: std.lang.Optimize,
    webp: std.lang.Optimize,
    wasm: std.lang.Optimize,
};

fn resolveBuildMode(b: *std.Build) BuildMode {
    const explicit_optimize = b.option(
        std.lang.Optimize,
        "optimize",
        "Override optimization mode (prefer --release, --release=safe|small|fast)",
    );
    // Transitive deps (Ghostty's uucode and translate_c) call
    // standardOptimizeOption(.{}) without a preferred mode, which rejects .any.
    if (b.graph.release_mode == .any) b.graph.release_mode = .safe;
    const base: std.lang.Optimize = explicit_optimize orelse switch (b.graph.release_mode) {
        .off => .debug,
        .any, .safe => .safe,
        .small => .small,
        .fast => .fast,
    };
    const is_release = b.graph.release_mode != .off or (explicit_optimize != null and explicit_optimize.? != .debug);
    // Server binaries parse untrusted terminal output and image payloads, so
    // default to ReleaseSafe (keeping runtime safety checks active even in dev
    // builds where Debug Ghostty is unusably slow, or under --release=small).
    const daemon = b.option(std.lang.Optimize, "daemon-optimize", "Optimization mode for sessiond and worker") orelse
        if (base == .debug or base == .small) .safe else base;
    // Image encoding is the worker's hot path; size-optimized libwebp encodes
    // markedly slower, and ReleaseSafe preserves C UB checks.
    const webp: std.lang.Optimize = if (daemon == .small) .safe else daemon;
    const wasm = b.option(std.lang.Optimize, "wasm-optimize", "Optimization mode for terminal.wasm") orelse .small;
    return .{
        .base = base,
        .is_release = is_release,
        .daemon = daemon,
        .webp = webp,
        .wasm = wasm,
    };
}

pub fn build(b: *std.Build) void {
    const target = b.standardTargetOptions(.{
        .default_target = .{ .os_tag = .linux, .abi = .musl, .cpu_model = .baseline },
    });
    const runnable_target = target.result.cpu.arch == b.graph.host.result.cpu.arch and
        target.result.os.tag == b.graph.host.result.os.tag;
    const mode = resolveBuildMode(b);
    const test_filters = b.option([][]const u8, "test-filter", "Filter Zig tests") orelse &[0][]const u8{};

    // --- Shared native/WASM dependencies (compiled code only; fonts are frontend-managed) ---
    const zstd_dep = b.dependency("zstd", .{});
    const libwebp = b.dependency("libwebp", .{});
    const terminal_font_styles = [_][]const u8{ "Regular", "Bold", "Italic", "BoldItalic" };

    // --- WebAssembly terminal core (wgpu-terminal/wasm) ---
    var wasm_query = std.Target.Query{
        .cpu_arch = .wasm32,
        .os_tag = .freestanding,
    };
    wasm_query.cpu_features_add.addFeature(@backingInt(std.Target.wasm.Feature.simd128));
    const wasm_target = b.resolveTargetQuery(wasm_query);
    const kb = b.dependency("kb", .{ .target = wasm_target, .optimize = mode.wasm });
    const stb = b.dependency("stb", .{ .target = wasm_target, .optimize = mode.wasm });
    const wasm_ghostty = b.dependency("ghostty", .{
        .target = wasm_target,
        .optimize = mode.wasm,
        .simd = false,
        .@"emit-lib-vt" = true,
        .@"vt-features" = "-all,+render-state,+input-encode,+selection,+snapshot,+kitty-graphics",
    });

    const wasm = b.addExecutable(.{
        .name = "terminal",
        .root_module = b.createModule(.{
            .root_source_file = b.path("wgpu-terminal/wasm/main.zig"),
            .target = wasm_target,
            .optimize = mode.wasm,
            .imports = &.{
                .{ .name = "ghostty-vt", .module = wasm_ghostty.module("ghostty-vt") },
                .{
                    .name = "font-engine-c",
                    .module = translateC(b, "font-engine-c",
                        \\#include <stddef.h>
                        \\#include <kb_text_shape.h>
                        \\#include <stb_truetype.h>
                        \\
                    , wasm_target, mode.wasm, &.{ kb.path(""), stb.path("") }),
                },
                .{
                    .name = "zstd-c",
                    .module = translateC(b, "zstd-c",
                        \\#define ZSTD_STATIC_LINKING_ONLY 1
                        \\#include <zstd.h>
                        \\
                    , wasm_target, mode.wasm, &.{zstd_dep.path("lib")}),
                },
            },
        }),
    });
    wasm.root_module.addCSourceFile(.{
        .file = b.path("wgpu-terminal/wasm/font_engine.c"),
        .flags = &.{"-std=c23"},
    });
    wasm.root_module.addIncludePath(b.path("wgpu-terminal/wasm"));
    wasm.root_module.addIncludePath(kb.path(""));
    wasm.root_module.addIncludePath(stb.path(""));
    wasm.root_module.addIncludePath(zstd_dep.path("lib"));
    wasm.root_module.linkLibrary(zstd_build.addWasmDecoder(
        b,
        zstd_dep,
        wasm_target,
        mode.wasm,
        b.path("wgpu-terminal/wasm/zstd_libc"),
    ));
    // Keep the size-optimized terminal within its WASM code budget.
    if (mode.wasm == .small) wasm.lto = .full;
    wasm.entry = .disabled;
    wasm.rdynamic = true;
    wasm.export_memory = true;

    // --- Native session daemon & PTY worker (daemon/src) ---
    // The headless VT module needs no GTK runtime or system font libraries.
    const native_ghostty = b.dependency("ghostty", .{
        .@"app-runtime" = .none,
        .target = target,
        .optimize = mode.daemon,
        .simd = false,
        .@"emit-lib-vt" = true,
        .@"vt-features" = "-all,+snapshot,+kitty-graphics",
    });
    const native_graphics = b.createModule(.{
        .root_source_file = b.path("wgpu-terminal/wasm/graphics/Adapter.zig"),
        .target = target,
        .optimize = mode.daemon,
        .imports = &.{.{ .name = "ghostty-vt", .module = native_ghostty.module("ghostty-vt") }},
    });
    const target_zstd = zstd_build.add(b, zstd_dep, target, mode.daemon);
    const target_webp = webp_build.add(b, libwebp, target, mode.webp);
    // Ghostty already compiles Wuffs for Kitty graphics; the transcoder decodes
    // PNG with that same memory-safe instance.
    const wuffs_dep = native_ghostty.builder.lazyDependency("wuffs", .{
        .target = target,
        .optimize = mode.daemon,
    }) orelse return;
    const wuffs = wuffs_dep.module("wuffs");

    const posix_c = translateC(b, "posix-c",
        \\#define _XOPEN_SOURCE 600
        \\#define _FORTIFY_SOURCE 0
        \\#include <fcntl.h>
        \\#include <poll.h>
        \\#include <pty.h>
        \\#include <pwd.h>
        \\#include <signal.h>
        \\#include <stdlib.h>
        \\#include <sys/ioctl.h>
        \\#include <sys/socket.h>
        \\#include <sys/stat.h>
        \\#include <sys/file.h>
        \\#include <sys/wait.h>
        \\#include <unistd.h>
        \\
    , target, mode.daemon, &.{});
    const zstd_c = translateC(b, "zstd-c", "#include <zstd.h>\n", target, mode.daemon, &.{zstd_dep.path("lib")});
    const webp_c = translateC(b, "webp-c",
        \\#include <webp/encode.h>
        \\#include <webp/decode.h>
        \\
    , target, mode.daemon, &.{libwebp.path("src")});

    const bcwebmux_worker = b.addExecutable(.{
        .name = "bcwebmux-worker",
        .root_module = b.createModule(.{
            .root_source_file = b.path("daemon/src/worker_main.zig"),
            .target = target,
            .optimize = mode.daemon,
            .imports = &.{
                .{ .name = "ghostty-vt", .module = native_ghostty.module("ghostty-vt") },
                .{ .name = "terminal-graphics", .module = native_graphics },
                .{ .name = "wuffs", .module = wuffs },
                .{ .name = "posix-c", .module = posix_c },
                .{ .name = "webp-c", .module = webp_c },
            },
        }),
    });
    bcwebmux_worker.root_module.link_libc = true;
    bcwebmux_worker.root_module.linkLibrary(target_webp);
    bcwebmux_worker.root_module.linkSystemLibrary("util", .{});

    const sessiond = b.addExecutable(.{
        .name = "bcwebmux-sessiond",
        .root_module = b.createModule(.{
            .root_source_file = b.path("daemon/src/session_daemon.zig"),
            .target = target,
            .optimize = mode.daemon,
            .imports = &.{
                .{ .name = "ghostty-vt", .module = native_ghostty.module("ghostty-vt") },
                .{ .name = "terminal-graphics", .module = native_graphics },
                .{ .name = "wuffs", .module = wuffs },
                .{ .name = "posix-c", .module = posix_c },
                .{ .name = "zstd-c", .module = zstd_c },
                .{ .name = "webp-c", .module = webp_c },
            },
        }),
    });
    sessiond.root_module.link_libc = true;
    sessiond.root_module.linkLibrary(target_zstd);
    sessiond.root_module.linkLibrary(target_webp);

    const sessiond_install = b.addInstallArtifact(sessiond, .{});
    const worker_install = b.addInstallArtifact(bcwebmux_worker, .{});
    const daemon_step = b.step("daemon", "Build and install bcwebmux-sessiond and bcwebmux-worker");
    daemon_step.dependOn(&sessiond_install.step);
    daemon_step.dependOn(&worker_install.step);

    // --- Embeddable @bcwebmux/wgpu-terminal package assets (zig-out/wgpu-terminal) ---
    const wuffs_source = wuffs_dep.builder.lazyDependency("wuffs", .{}) orelse return;
    const uucode_dep = wasm_ghostty.builder.dependency("uucode", .{});

    const wasm_step = b.step("wasm", "Build and install terminal.wasm and its native notices/licenses");
    const terminal_wasm_install = b.addInstallFile(wasm.getEmittedBin(), "wgpu-terminal/terminal.wasm");
    wasm_step.dependOn(&terminal_wasm_install.step);

    const web_assets = b.addWriteFiles();
    _ = web_assets.addCopyDirectory(b.path("web"), "", .{ .exclude_extensions = &.{".woff2"} });
    _ = web_assets.addCopyDirectory(b.path("wgpu-terminal/src"), "wgpu-terminal/src", .{});
    _ = web_assets.addCopyDirectory(b.path("wgpu-terminal/css"), "wgpu-terminal/css", .{});
    // Frontend fonts are managed outside build.zig.zon (`npm install && npm run prepare:fonts`).
    for (terminal_font_styles) |style| {
        const basename = b.fmt("JetBrainsMonoNerdFontMono-{s}.ttf", .{style});
        _ = web_assets.addCopyFile(
            b.path(b.fmt("wgpu-terminal/dist/fonts/{s}", .{basename})),
            b.fmt("fonts/{s}", .{basename}),
        );
    }
    // The WASM terminal embeds Ghostty, so its notices must travel with the package.
    const notices_install = b.addInstallFile(b.path("THIRD_PARTY_NOTICES.md"), "wgpu-terminal/THIRD_PARTY_NOTICES.md");
    wasm_step.dependOn(&notices_install.step);

    const terminal_licenses = b.addWriteFiles();
    _ = terminal_licenses.addCopyFile(b.path("LICENSE"), "LICENSE");
    _ = terminal_licenses.addCopyFile(wasm_ghostty.path("LICENSE"), "Ghostty.txt");
    _ = terminal_licenses.addCopyFile(uucode_dep.path("LICENSE.md"), "uucode.txt");
    _ = terminal_licenses.addCopyFile(wuffs_source.path("LICENSE-MIT"), "Wuffs.txt");
    _ = terminal_licenses.addCopyFile(kb.path("LICENSE"), "kb.txt");
    _ = terminal_licenses.addCopyFile(stb.path("LICENSE"), "stb.txt");
    _ = terminal_licenses.addCopyFile(zstd_dep.path("LICENSE"), "zstd.txt");
    const terminal_licenses_install = b.addInstallDirectory(.{
        .source_dir = terminal_licenses.getDirectory(),
        .install_dir = .prefix,
        .install_subdir = "wgpu-terminal/licenses",
    });
    wasm_step.dependOn(&terminal_licenses_install.step);

    _ = web_assets.addCopyFile(b.path("THIRD_PARTY_NOTICES.md"), "THIRD_PARTY_NOTICES.md");
    _ = web_assets.addCopyFile(
        b.path("node_modules/@fontsource/noto-color-emoji/files/noto-color-emoji-emoji-400-normal.woff2"),
        "fonts/NotoColorEmoji-Regular.woff2",
    );
    _ = web_assets.addCopyFile(
        b.path("node_modules/@fontsource/noto-color-emoji/LICENSE"),
        "fonts/NotoColorEmoji-OFL.txt",
    );
    _ = web_assets.addCopyFile(wasm.getEmittedBin(), "terminal.wasm");

    const web_install = b.addInstallDirectory(.{
        .source_dir = web_assets.getDirectory(),
        .install_dir = .prefix,
        .install_subdir = "web",
    });
    const web_step = b.step("web", "Stage web UI assets to zig-out/web for --web-root iteration");
    web_step.dependOn(&web_install.step);

    // --- Pure-Go HTTP(S)/WebSocket frontend (server/) ---
    const go_frontend = go_build.add(b, target, mode.is_release, web_assets.getDirectory());
    const go_install = b.addInstallBinFile(go_frontend.server, "bcwebmux-server");
    const server_step = b.step("server", "Build and install bcwebmux-server (pure Go, CGO_ENABLED=0)");
    server_step.dependOn(&go_install.step);

    // --- Default install step: daemon + server + web + wasm ---
    b.getInstallStep().dependOn(daemon_step);
    b.getInstallStep().dependOn(server_step);
    b.getInstallStep().dependOn(web_step);
    b.getInstallStep().dependOn(wasm_step);

    // --- Hermetic third-party license bundle (zig-out/share/licenses) ---
    const bundle_licenses = b.addWriteFiles();
    _ = bundle_licenses.addCopyFile(wasm_ghostty.path("LICENSE"), "Ghostty.txt");
    _ = bundle_licenses.addCopyFile(uucode_dep.path("LICENSE.md"), "uucode.txt");
    _ = bundle_licenses.addCopyFile(wuffs_source.path("LICENSE-MIT"), "Wuffs.txt");
    _ = bundle_licenses.addCopyFile(kb.path("LICENSE"), "kb.txt");
    _ = bundle_licenses.addCopyFile(stb.path("LICENSE"), "stb.txt");
    _ = bundle_licenses.addCopyFile(zstd_dep.path("LICENSE"), "zstd-LICENSE.txt");
    _ = bundle_licenses.addCopyFile(zstd_dep.path("COPYING"), "zstd-COPYING.txt");
    _ = bundle_licenses.addCopyFile(libwebp.path("COPYING"), "libwebp-COPYING.txt");
    _ = bundle_licenses.addCopyFile(libwebp.path("PATENTS"), "libwebp-PATENTS.txt");
    _ = bundle_licenses.addCopyFile(b.path("web/fonts/OFL.txt"), "OFL.txt");
    _ = bundle_licenses.addCopyFile(b.path("node_modules/@fontsource/noto-color-emoji/LICENSE"), "NotoColorEmoji-OFL.txt");
    _ = bundle_licenses.addCopyFile(b.path("web/lib/lit-html/LICENSE"), "lit-html.txt");
    _ = bundle_licenses.addCopyFile(go_frontend.toolchain.path(b, "LICENSE"), "Go.txt");
    const licenses_install = b.addInstallDirectory(.{
        .source_dir = bundle_licenses.getDirectory(),
        .install_dir = .prefix,
        .install_subdir = "share/licenses",
    });
    const licenses_step = b.step("licenses", "Install hermetic third-party license bundle");
    licenses_step.dependOn(&licenses_install.step);

    // --- Run step ---
    const run_server = std.Build.Step.Run.create(b, "run bcwebmux-server");
    run_server.addFileArg(b.graph.path(.install_bin, "bcwebmux-server"));
    run_server.step.dependOn(b.getInstallStep());
    run_server.addPassthruArgs();
    const run_step = b.step("run", "Build and run bcwebmux-server");
    run_step.dependOn(&run_server.step);

    // --- Zig unit tests (daemon/src/tests.zig) ---
    const native_tests = b.addTest(.{
        .filters = test_filters,
        .root_module = b.createModule(.{
            .root_source_file = b.path("daemon/src/tests.zig"),
            .target = target,
            .optimize = mode.base,
            .imports = &.{
                .{ .name = "ghostty-vt", .module = native_ghostty.module("ghostty-vt") },
                .{ .name = "terminal-graphics", .module = native_graphics },
                .{ .name = "wuffs", .module = wuffs },
                .{ .name = "posix-c", .module = posix_c },
                .{ .name = "zstd-c", .module = zstd_c },
                .{ .name = "webp-c", .module = webp_c },
            },
        }),
    });
    native_tests.root_module.link_libc = true;
    native_tests.root_module.linkLibrary(target_zstd);
    native_tests.root_module.linkLibrary(target_webp);
    const run_native_tests = b.addRunArtifact(native_tests);
    const test_step = b.step("test", "Run Zig unit tests, or compile them for a cross target");
    if (runnable_target) {
        test_step.dependOn(&run_native_tests.step);
    } else {
        test_step.dependOn(&native_tests.step);
    }
}

/// Translates the C declarations `header` includes into an importable module.
fn translateC(
    b: *std.Build,
    name: []const u8,
    header: []const u8,
    target: std.Build.ResolvedTarget,
    optimize: std.lang.Optimize,
    include_paths: []const std.Build.LazyPath,
) *std.Build.Module {
    const translator: Translator = .init(b.dependency("translate_c", .{}), .{
        .name = name,
        .c_source_file = b.addWriteFiles().add(b.fmt("{s}.h", .{name}), header),
        .target = target,
        .optimize = optimize,
        // The freestanding terminal WASM has no libc.
        .link_libc = target.result.os.tag != .freestanding,
    });
    for (include_paths) |path| translator.addIncludePath(path);
    return translator.mod;
}
