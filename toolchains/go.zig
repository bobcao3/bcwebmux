// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Cheng Cao

const std = @import("std");
const config = @import("config");

// Build-owned host runner. Source staging, toolchain, and caches are separate:
// changing one Go source file must not copy or rebuild the whole Go toolchain.
pub fn main(init: std.process.Init) !void {
    const arena = init.arena.allocator();
    const args = try init.minimal.args.toSlice(arena);
    if (args.len < 7) return error.InvalidArguments;
    const goroot = try std.Io.Dir.cwd().realPathFileAlloc(init.io, args[1], arena);
    const goos = args[2];
    const goarch = args[3];
    const cache = args[4];
    const cgo_mode = args[5];

    var env = std.process.Environ.Map.init(arena);
    // Keep only host process essentials. Ambient Go/cgo/compiler flags cannot
    // override the target, dependency resolution, or pinned compiler.
    for ([_][]const u8{ "PATH", "HOME", "ZIG_GLOBAL_CACHE_DIR" }) |key| {
        if (init.environ_map.get(key)) |value| try env.put(key, value);
    }
    for ([_][2][]const u8{
        .{ "GOROOT", goroot },            .{ "GOOS", goos },      .{ "GOARCH", goarch },
        .{ "GOAMD64", config.go_amd64 },  .{ "GOARM64", "v8.0" }, .{ "GOENV", "off" },
        .{ "GOTOOLCHAIN", "local" },      .{ "GOWORK", "off" },   .{ "GOPROXY", "https://proxy.golang.org" },
        .{ "GOSUMDB", "sum.golang.org" }, .{ "GOVCS", "*:off" },  .{ "GOFLAGS", "" },
        .{ "GOTELEMETRY", "off" },
    }) |entry| try env.put(entry[0], entry[1]);

    if (std.mem.eql(u8, cgo_mode, "race")) {
        try env.put("CGO_ENABLED", "1");
        try env.put("CC", try arena.print("{s} cc", .{try quote(arena, config.zig_exe)}));
    } else if (std.mem.eql(u8, cgo_mode, "0")) {
        try env.put("CGO_ENABLED", "0");
    } else {
        return error.InvalidArguments;
    }

    for ([_][2][]const u8{ .{ "GOCACHE", "build" }, .{ "GOMODCACHE", "modules" }, .{ "GOPATH", "path" }, .{ "TMPDIR", "tmp" } }) |entry| {
        const path = try std.fs.path.join(arena, &.{ cache, entry[1] });
        try std.Io.Dir.cwd().createDirPath(init.io, path);
        try env.put(entry[0], path);
    }

    const go = try std.fs.path.join(arena, &.{ goroot, "bin", "go" });
    if (std.mem.eql(u8, args[6], "deps")) {
        var child = try std.process.spawn(init.io, .{ .argv = &.{ go, "mod", "tidy" }, .environ_map = &env });
        const term = try child.wait(init.io);
        switch (term) {
            .exited => |code| if (code != 0) return error.DependencyMaintenanceFailed,
            else => return error.DependencyMaintenanceFailed,
        }
        return;
    }

    var argv: std.ArrayList([]const u8) = .empty;
    try argv.append(arena, go);
    try argv.appendSlice(arena, args[6..]);
    return std.process.replace(init.io, .{ .argv = argv.items, .environ_map = &env });
}

// cmd/go's quoted flag syntax supports surrounding quotes, not shell escapes.
fn quote(arena: std.mem.Allocator, value: []const u8) ![]const u8 {
    if (std.mem.indexOfScalar(u8, value, '"') == null)
        return arena.print("\"{s}\"", .{value});
    if (std.mem.indexOfScalar(u8, value, '\'') == null)
        return arena.print("'{s}'", .{value});
    return error.PathContainsBothQuoteStyles;
}
