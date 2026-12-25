// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Cheng Cao

const std = @import("std");
const Registry = @import("SessionRegistry.zig");
const SessionSocket = @import("SessionSocket.zig");
const session_api = @import("session_api.zig");
const manifest = @import("session_manifest.zig");
const protocol = @import("protocol.zig");
const pty_worker = @import("pty_worker.zig");

const SessionEngine = @This();

const default_queue_bytes: usize = 4 * 1024 * 1024;
const max_queue_bytes_limit: usize = 64 * 1024 * 1024;

/// Wire status codes exchanged over the Unix domain socket between
/// bcwebmux-server and bcwebmux-sessiond.
pub const WireStatus = enum(u32) {
    ok = 0,
    invalid_argument = 1,
    out_of_memory = 2,
    closed = 3,
    busy = 4,
    protocol_error = 5,
    queue_overflow = 6,
    not_ready = 7,
    shutting_down = 8,
    internal = 9,
    too_large = 10,
    not_found = 11,
    would_block = 12,
};

pub const Config = struct {
    worker_path: []const u8,
    shell: []const u8,
    term: []const u8 = "xterm-ghostty",
    kitty_graphics: bool = true,
    expected_origin: []const u8 = "",
    max_live_sessions: usize = 0,
    webp_quality: u8 = 90,
};

pub const HttpRequest = struct {
    method: []const u8,
    target: []const u8,
    origin: []const u8 = "",
    content_type: []const u8 = "",
    idempotency_key: []const u8 = "",
    body: []const u8 = "",
};

pub const SocketOptions = struct {
    max_queue_bytes: usize = default_queue_bytes,
    max_message_bytes: usize = protocol.max_frame_length,
    transport_managed: bool = false,
};

pub const Socket = struct {
    engine: *SessionEngine,
    queue: SessionSocket.MessageQueue,
    session: SessionSocket,
    closed: bool = false,

    pub fn setTransportManaged(self: *Socket, managed: bool) !void {
        if (self.closed) return error.SocketClosed;
        if (self.session.negotiated) return error.InvalidArgument;
        self.session.transport_managed = managed;
    }

    pub fn receiveBinary(self: *Socket, data: []const u8) !void {
        if (self.closed) return error.SocketClosed;
        self.session.receiveBinary(data) catch |err| {
            self.terminate();
            return err;
        };
    }

    pub fn tick(self: *Socket) !void {
        if (self.closed) return error.SocketClosed;
        self.session.tick() catch |err| {
            // Negotiation pending is nonfatal.
            if (err == error.NotReady) return err;
            self.terminate();
            return err;
        };
    }

    /// Pops one complete queued binary message owned by `engine.allocator`.
    /// Returns `null` when the queue is empty and still open, or
    /// `error.SocketClosed` once closed and drained.
    pub fn drain(self: *Socket) !?[]u8 {
        if (self.queue.pop()) |item| return item.data;
        if (self.closed or self.queue.isClosed()) return error.SocketClosed;
        return null;
    }

    pub fn close(self: *Socket) void {
        self.terminate();
        const engine = self.engine;
        engine.socket_count -= 1;
        self.queue.deinit();
        engine.allocator.destroy(self);
    }

    fn terminate(self: *Socket) void {
        if (self.closed) return;
        self.session.deinit();
        self.queue.close();
        self.closed = true;
    }
};

allocator: std.mem.Allocator,
io: std.Io,
registry: Registry,
expected_origin: []u8,
socket_count: usize = 0,

pub fn init(allocator: std.mem.Allocator, io: std.Io, config: Config) !SessionEngine {
    if (config.max_live_sessions > 64 or config.webp_quality > 100) return error.InvalidArgument;
    if (config.worker_path.len == 0 or config.worker_path.len > 4096) return error.InvalidArgument;
    if (config.shell.len == 0 or config.shell.len > 4096) return error.InvalidArgument;
    if (std.mem.indexOfScalar(u8, config.worker_path, 0) != null) return error.InvalidArgument;
    if (std.mem.indexOfScalar(u8, config.shell, 0) != null) return error.InvalidArgument;
    const term = if (config.term.len == 0) "xterm-ghostty" else config.term;
    if (term.len > 256 or !pty_worker.validTerm(term)) return error.InvalidArgument;
    if (config.expected_origin.len > 4096) return error.InputTooLarge;

    var limits: manifest.Limits = .{};
    if (config.max_live_sessions != 0) limits.max_live_sessions = config.max_live_sessions;

    var registry = try Registry.init(
        allocator,
        io,
        config.worker_path,
        config.shell,
        term,
        config.kitty_graphics,
        config.webp_quality,
        limits,
    );
    errdefer registry.deinit();
    const expected_origin = try allocator.dupe(u8, config.expected_origin);
    return .{
        .allocator = allocator,
        .io = io,
        .registry = registry,
        .expected_origin = expected_origin,
    };
}

pub fn deinit(self: *SessionEngine) void {
    std.debug.assert(self.socket_count == 0);
    self.registry.deinit();
    self.allocator.free(self.expected_origin);
    self.* = undefined;
}

pub fn handleHttp(
    self: *SessionEngine,
    allocator: std.mem.Allocator,
    request: HttpRequest,
) !session_api.MemoryResponse {
    if (request.method.len > 32 or
        request.target.len > 8192 or
        request.origin.len > 4096 or
        request.content_type.len > 1024 or
        request.idempotency_key.len > 128 or
        request.body.len > self.registry.limits.max_request_bytes + 1)
    {
        return error.InputTooLarge;
    }
    const method = std.meta.stringToEnum(std.http.Method, request.method) orelse return error.InvalidArgument;
    return session_api.serveMemory(&self.registry, self.expected_origin, allocator, .{
        .method = method,
        .target = request.target,
        .origin = request.origin,
        .content_type = request.content_type,
        .idempotency_key = request.idempotency_key,
        .body = request.body,
    });
}

pub fn openSocket(self: *SessionEngine, options: SocketOptions) !*Socket {
    if (options.max_queue_bytes == 0 or
        options.max_message_bytes == 0 or
        options.max_message_bytes > protocol.max_frame_length or
        options.max_queue_bytes > max_queue_bytes_limit)
    {
        return error.InvalidArgument;
    }
    const socket = try self.allocator.create(Socket);
    errdefer self.allocator.destroy(socket);
    socket.* = .{
        .engine = self,
        .queue = SessionSocket.MessageQueue.init(self.allocator, options.max_queue_bytes, options.max_message_bytes),
        .session = undefined,
    };
    errdefer socket.queue.deinit();
    socket.session = try SessionSocket.initBuffered(self.allocator, self.io, &self.registry, &socket.queue);
    socket.session.transport_managed = options.transport_managed;
    self.socket_count += 1;
    return socket;
}

pub fn statusFromError(err: anyerror) WireStatus {
    return switch (err) {
        error.OutOfMemory => .out_of_memory,
        error.ShuttingDown, error.EngineClosed => .shutting_down,
        error.SocketClosed, error.QueueClosed, error.WorkerClosed => .closed,
        error.QueueOverflow => .queue_overflow,
        error.WouldBlock => .would_block,
        error.MessageTooLarge, error.FrameTooLarge, error.BodyTooLarge, error.InputTooLarge => .too_large,
        error.SessionNotFound, error.NotApi => .not_found,
        error.InvalidArgument, error.InvalidIdempotencyKey, error.InvalidLimits, error.SessionLimitTooLarge => .invalid_argument,
        error.InvalidFrame,
        error.HelloRequired,
        error.InvalidClientFrame,
        error.ProtocolError,
        error.InvalidHello,
        error.InvalidAck,
        error.InvalidClaim,
        error.InvalidCredit,
        error.InvalidDetach,
        error.InvalidInput,
        error.InvalidPing,
        error.InvalidPong,
        error.InvalidResize,
        error.IncompatibleTerminalAbi,
        error.UnexpectedWebSocketMessage,
        error.BatchLimitTooSmall,
        => .protocol_error,
        error.NotReady => .not_ready,
        else => .internal,
    };
}

fn encodeTestHello(abi_digest: [32]u8, out: *[protocol.headerLengthForType(.hello) + 56]u8) ![]const u8 {
    var payload: [56]u8 = undefined;
    for (0..16) |index| payload[index] = @intCast(index + 1);
    @memcpy(payload[16..48], &abi_digest);
    std.mem.writeInt(u32, payload[48..52], @intCast(manifest.initial_credit_bytes), .little);
    std.mem.writeInt(u32, payload[52..56], @intCast(protocol.max_frame_length), .little);
    return protocol.encodeFrame(.{
        .frame_type = .hello,
        .request_id = 1,
        .payload = &payload,
    }, out);
}

fn manifestAbiDigest() [32]u8 {
    var digest: [32]u8 = undefined;
    std.crypto.hash.sha2.Sha256.hash(manifest.terminal_abi, &digest, .{});
    return digest;
}

test "bounded transport queue reports overflow and preserves ownership" {
    var queue = SessionSocket.MessageQueue.init(std.testing.allocator, 4, 4);
    defer queue.deinit();
    try queue.push("1234");
    try std.testing.expectError(error.QueueOverflow, queue.push("x"));
    try std.testing.expect(queue.isOverflowed());
    const first = queue.pop().?;
    defer std.testing.allocator.free(first.data);
    try std.testing.expectEqualStrings("1234", first.data);
}

test "transport managed heartbeat is observational and standalone policy remains explicit" {
    const allocator = std.testing.allocator;
    var engine = try SessionEngine.init(allocator, std.testing.io, .{
        .worker_path = "/bin/true",
        .shell = "/bin/sh",
    });
    defer engine.deinit();

    const managed = try engine.openSocket(.{ .transport_managed = true });
    defer managed.close();
    managed.session.negotiated = true;
    managed.session.last_pong_ms -= manifest.heartbeat_timeout_ms + 1;
    managed.session.last_ping_ms -= manifest.heartbeat_interval_ms + 1;
    try managed.tick();
    try std.testing.expectError(error.InvalidArgument, managed.setTransportManaged(false));

    const ping_bytes = (try managed.drain()).?;
    defer allocator.free(ping_bytes);
    const ping = try protocol.decodeFrame(ping_bytes);
    try std.testing.expectEqual(protocol.FrameType.ping, ping.frame_type);
    var pong_payload: [8]u8 = undefined;
    @memcpy(&pong_payload, ping.payload);

    // A second interval cannot supersede an outstanding nonce on a transport-managed socket.
    managed.session.last_ping_ms -= manifest.heartbeat_interval_ms + 1;
    try managed.tick();
    try std.testing.expect((try managed.drain()) == null);

    var wire: [protocol.headerLengthForType(.pong) + 8]u8 = undefined;
    const pong = try protocol.encodeFrame(.{ .frame_type = .pong, .payload = &pong_payload }, &wire);
    try managed.receiveBinary(pong);
    // Duplicate/old responses remain structurally valid and are not fatal.
    const old_pong = try protocol.encodeFrame(.{ .frame_type = .pong, .payload = &pong_payload }, &wire);
    try managed.receiveBinary(old_pong);

    const standalone = try engine.openSocket(.{});
    defer standalone.close();
    try std.testing.expect(!standalone.session.transport_managed);
    standalone.session.negotiated = true;
    standalone.session.last_pong_ms -= manifest.heartbeat_timeout_ms + 1;
    try std.testing.expectError(error.HeartbeatTimeout, standalone.tick());
    try std.testing.expectError(error.SocketClosed, standalone.tick());
}

test "engine REST and socket hello/welcome lifecycle" {
    const allocator = std.testing.allocator;
    var engine = try SessionEngine.init(allocator, std.testing.io, .{
        .worker_path = "/bin/true",
        .shell = "/bin/sh",
        .max_live_sessions = 1,
    });
    defer engine.deinit();

    var response = try engine.handleHttp(allocator, .{ .method = "GET", .target = "/api/server" });
    defer response.deinit();
    try std.testing.expectEqual(std.http.Status.ok, response.status);
    try std.testing.expect(response.body.len > 0);

    const socket = try engine.openSocket(.{ .transport_managed = true });
    defer socket.close();
    try std.testing.expectError(error.NotReady, socket.tick());
    try std.testing.expect((try socket.drain()) == null);

    var hello_buf: [protocol.headerLengthForType(.hello) + 56]u8 = undefined;
    const hello = try encodeTestHello(manifestAbiDigest(), &hello_buf);
    try socket.receiveBinary(hello);
    const welcome_bytes = (try socket.drain()).?;
    defer allocator.free(welcome_bytes);
    const welcome = try protocol.decodeFrame(welcome_bytes);
    try std.testing.expectEqual(protocol.FrameType.welcome, welcome.frame_type);
}

test "protocol termination leaves ordered output drainable" {
    const allocator = std.testing.allocator;
    var engine = try SessionEngine.init(allocator, std.testing.io, .{
        .worker_path = "/bin/true",
        .shell = "/bin/sh",
    });
    defer engine.deinit();

    const socket = try engine.openSocket(.{ .transport_managed = true });
    defer socket.close();
    var hello_buf: [protocol.headerLengthForType(.hello) + 56]u8 = undefined;
    const hello = try encodeTestHello(manifestAbiDigest(), &hello_buf);
    try socket.receiveBinary(hello);

    // Leave WELCOME queued, then force a fatal ERROR behind it.
    const err = socket.receiveBinary(&.{0});
    try std.testing.expectError(error.InvalidFrame, err);
    try std.testing.expectEqual(WireStatus.protocol_error, statusFromError(error.InvalidFrame));
    try std.testing.expectError(error.SocketClosed, socket.tick());
    try std.testing.expectError(error.SocketClosed, socket.receiveBinary(hello));

    for ([_]protocol.FrameType{ .welcome, .error_frame }) |expected_type| {
        const bytes = (try socket.drain()).?;
        defer allocator.free(bytes);
        const frame = try protocol.decodeFrame(bytes);
        try std.testing.expectEqual(expected_type, frame.frame_type);
    }
    try std.testing.expectError(error.SocketClosed, socket.drain());
}

test "ABI mismatch error frame is drainable" {
    const allocator = std.testing.allocator;
    var engine = try SessionEngine.init(allocator, std.testing.io, .{
        .worker_path = "/bin/true",
        .shell = "/bin/sh",
    });
    defer engine.deinit();

    const socket = try engine.openSocket(.{ .transport_managed = true });
    defer socket.close();
    var bad_digest = manifestAbiDigest();
    bad_digest[0] ^= 1;
    var hello_buf: [protocol.headerLengthForType(.hello) + 56]u8 = undefined;
    const hello = try encodeTestHello(bad_digest, &hello_buf);
    try std.testing.expectError(error.IncompatibleTerminalAbi, socket.receiveBinary(hello));
    try std.testing.expectEqual(WireStatus.protocol_error, statusFromError(error.IncompatibleTerminalAbi));

    const bytes = (try socket.drain()).?;
    defer allocator.free(bytes);
    const frame = try protocol.decodeFrame(bytes);
    try std.testing.expectEqual(protocol.FrameType.error_frame, frame.frame_type);
}
