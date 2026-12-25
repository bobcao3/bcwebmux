// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Cheng Cao

const std = @import("std");

pub const GoBuild = struct {
    server: std.Build.LazyPath,
    toolchain: std.Build.LazyPath,
    driver: *std.Build.Step.Compile,
};

pub fn add(
    b: *std.Build,
    target: std.Build.ResolvedTarget,
    is_release: bool,
    web_assets: std.Build.LazyPath,
) GoBuild {
    const goos = switch (target.result.os.tag) {
        .linux => "linux",
        .macos => "darwin",
        .freebsd => "freebsd",
        else => @panic("Go server supports Linux, macOS, and FreeBSD targets"),
    };
    const goarch = switch (target.result.cpu.arch) {
        .x86_64 => "amd64",
        .aarch64 => "arm64",
        else => @panic("Go server supports x86_64 and aarch64 targets"),
    };
    const race = b.option(bool, "go-race", "Enable the Go race detector in gotest (native GNU target)") orelse false;
    const is_native = target.result.cpu.arch == b.graph.host.result.cpu.arch and
        target.result.os.tag == b.graph.host.result.os.tag;
    if (race and (!is_native or (target.result.os.tag == .linux and !target.result.abi.isGnu()))) {
        @panic("-Dgo-race requires a native GNU (or non-musl host) target");
    }

    const go_amd64 = if (target.result.cpu.arch == .x86_64 and std.Target.x86.featureSetHasAll(
        target.result.cpu.features,
        .{ .cx16, .popcnt, .sahf, .sse3, .ssse3, .sse4_1, .sse4_2 },
    )) "v2" else "v1";

    const options = b.addOptions();
    options.addOption([]const u8, "zig_exe", b.graph.zig_exe);
    options.addOption([]const u8, "go_amd64", go_amd64);

    const driver = hostTool(b, "bcwebmux-go", "toolchains/go.zig");
    driver.root_module.addOptions("config", options);

    const provision = b.addRunArtifact(hostTool(b, "bcwebmux-provision-go", "toolchains/provision.zig"));
    // Zig displays any successful run's stderr as a "failed command".
    // Save normal download progress, but still report it when the run fails.
    _ = provision.captureStdErr(.{});
    provision.addArg("--manifest");
    provision.addFileArg(b.path("toolchains/go-manifest.json"));
    provision.addArg("--output");
    const toolchain = provision.addOutputDirectoryArg2("go-toolchain", .{});

    // Go requires absolute cache paths; only the path, not its contents, keys the runs.
    const cache = std.Build.LazyPath.cache_root.path(b, "go");

    // Explicit dependency maintenance and formatting using the same pinned compiler.
    for ([_][]const u8{ "deps", "fmt" }) |command| {
        const maintenance = b.addRunArtifact(driver);
        _ = maintenance.captureStdErr(.{});
        maintenance.addDirectoryArg2(toolchain, .{});
        maintenance.addArg(goos);
        maintenance.addArg(goarch);
        maintenance.addDirectoryArg2(cache, .{ .make_absolute = true });
        maintenance.addArg("0");
        maintenance.addArg(command);
        if (std.mem.eql(u8, command, "fmt")) maintenance.addArg("./...");
        maintenance.setCwd(b.path("server"));
        maintenance.has_side_effects = true;
        b.step(
            b.fmt("go-{s}", .{command}),
            if (std.mem.eql(u8, command, "deps"))
                "Tidy Go dependencies with the pinned toolchain (online)"
            else
                "Format first-party Go sources with the pinned toolchain",
        ).dependOn(&maintenance.step);
    }

    // Build bcwebmux-server with staged web assets embedded via //go:embed web.
    // Pure Go (CGO_ENABLED=0) uses Go's internal static linker with zero C toolchain.
    const stage = b.addWriteFiles();
    _ = stage.addCopyDirectory(b.path("server"), "", .{});
    _ = stage.addCopyDirectory(web_assets, "cmd/bcwebmux-server/web", .{});

    const build_run = b.addRunArtifact(driver);
    _ = build_run.captureStdErr(.{});
    build_run.addDirectoryArg2(toolchain, .{});
    build_run.addArg(goos);
    build_run.addArg(goarch);
    build_run.addDirectoryArg2(cache, .{ .make_absolute = true });
    build_run.addArg("0");
    build_run.addArgs(&.{ "build", "-trimpath", "-buildvcs=false", "-mod=readonly" });
    if (is_release) build_run.addArg("-ldflags=-s -w");
    build_run.addArg("-o");
    const server = build_run.addOutputFileArg2("bcwebmux-server", .{});
    build_run.addArg("./cmd/bcwebmux-server");
    build_run.setCwd(stage.getDirectory());

    // Go unit tests depend only on server/ sources (using the committed
    // cmd/bcwebmux-server/web/index.html stub) — no Zig daemon or WASM needed.
    const test_run = b.addRunArtifact(driver);
    _ = test_run.captureStdErr(.{});
    test_run.addDirectoryArg2(toolchain, .{});
    test_run.addArg(goos);
    test_run.addArg(goarch);
    test_run.addDirectoryArg2(cache, .{ .make_absolute = true });
    test_run.addArg(if (race) "race" else "0");
    test_run.addArgs(&.{ "test", "-trimpath", "-buildvcs=false", "-mod=readonly" });
    if (race) test_run.addArg("-race");
    if (!is_native) {
        test_run.addArgs(&.{ "-c", "-o" });
        _ = test_run.addOutputDirectoryArg2("go-tests", .{});
    }
    test_run.addArg("./...");
    test_run.setCwd(b.path("server"));

    const test_step = b.step("gotest", "Run Go tests natively, or compile them for a cross target");
    test_step.dependOn(&test_run.step);

    return .{
        .server = server,
        .toolchain = toolchain,
        .driver = driver,
    };
}

fn hostTool(b: *std.Build, name: []const u8, source: []const u8) *std.Build.Step.Compile {
    return b.addExecutable(.{
        .name = name,
        .root_module = b.createModule(.{
            .root_source_file = b.path(source),
            .target = b.graph.host,
            .optimize = .safe,
        }),
    });
}
