// Package daemon connects the HTTP and WebSocket frontend to bcwebmux-sessiond
// over a Unix domain socket.
package daemon

import "errors"

const (
	Protocol         = "bcw.sessions.v2"
	MaxPayloadLength = 1024 * 1024
	MaxFrameLength   = 42 + MaxPayloadLength
	MaxRequestBytes  = 4096
	// MaxResponseBytes bounds one management response. A full listing of 64
	// retained sessions with maximal escaped titles is a few hundred KiB.
	MaxResponseBytes = 1024 * 1024
)

var (
	ErrClosed    = errors.New("session daemon handle is closed")
	ErrQueueFull = errors.New("session daemon output queue is full")
	ErrNotReady  = errors.New("session daemon socket negotiation is pending")
	ErrProtocol  = errors.New("session daemon protocol terminated")
)

// RESTRequest is a bounded request forwarded to the session daemon management plane.
type RESTRequest struct {
	Method         string
	Target         string
	Origin         string
	ContentType    string
	IdempotencyKey string
	Body           []byte
}

// RESTResponse holds a management response decoded from the session daemon.
type RESTResponse struct {
	Status int
	// Replayed reports the daemon idempotency replay bit.
	Replayed    bool
	ContentType string
	Location    string
	Body        []byte
}

// Socket is a daemon application-protocol endpoint. Receive, Tick, Drain and
// Close must not overlap for one socket. The server enforces that invariant.
type Socket interface {
	Receive(binary []byte) error
	Tick() error
	// Drain returns one complete WebSocket binary message. ok is false when the
	// bounded daemon output queue is empty. ErrProtocol from Receive/Tick stops
	// production but leaves ordered terminal output drainable until Close.
	Drain() (message []byte, ok bool, err error)
	Close() error
}

// Engine must outlive its sockets. Sessions belong to the daemon process.
type Engine interface {
	REST(RESTRequest) (RESTResponse, error)
	// OpenSocket opts into externally managed transport liveness: missing
	// application PONGs cannot independently retire a frontend-managed connection.
	OpenSocket() (Socket, error)
	Close() error
}
