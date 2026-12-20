package server

import (
	"io"
	"log/slog"
	"net/http"
	"net/netip"
	"strings"
	"time"
)

// Record the decision when headers are committed. A terminal socket can stay
// open for days and has its own separate close event.
type accessWriter struct {
	http.ResponseWriter
	origin  string
	request *http.Request
	logger  *slog.Logger
	start   time.Time
	logged  bool
}

func (w *accessWriter) Unwrap() http.ResponseWriter { return w.ResponseWriter }

func (w *accessWriter) WriteHeader(status int) {
	w.ResponseWriter.WriteHeader(status)
	if status >= 200 || status == http.StatusSwitchingProtocols {
		w.record(status)
	}
}

func (w *accessWriter) Write(p []byte) (int, error) {
	n, err := w.ResponseWriter.Write(p)
	w.record(http.StatusOK)
	return n, err
}

func (w *accessWriter) record(status int) {
	if w.logged {
		return
	}
	w.logged = true
	r := w.request
	method := r.Method
	switch method {
	case "GET", "HEAD", "POST", "PATCH", "PUT", "DELETE", "OPTIONS", "CONNECT", "TRACE":
	default:
		method = "other"
	}
	args := []any{"origin", w.origin, "peer", r.RemoteAddr, "method", method, "route", accessRoute(r.URL.Path),
		"protocol", r.Proto, "status", status, "header_ms", time.Since(w.start).Milliseconds()}
	// cloudflared runs on loopback here. This is a reported address for
	// correlation only. A local client can also set this header.
	peer, err := netip.ParseAddrPort(r.RemoteAddr)
	if err == nil && peer.Addr().Unmap().IsLoopback() {
		if ip, err := netip.ParseAddr(r.Header.Get("CF-Connecting-IP")); err == nil && ip.Zone() == "" {
			args = append(args, "reported_cf_ip", ip.String())
		}
	}
	w.logger.Info("http access", args...)
}

// Keep user-supplied URL segments, queries, and session identifiers out of the journal.
func accessRoute(path string) string {
	switch path {
	case "/", "/ws", "/api/server", "/api/sessions", "/api/session-layout", "/api/client-config", "/api/paste-files",
		"/auth/session", "/auth/login/begin", "/auth/login/finish", "/auth/totp/verify", "/auth/logout",
		"/auth/stepup/begin", "/auth/stepup/finish", "/auth/stepup/totp", "/auth/register/begin",
		"/auth/register/finish", "/auth/credentials", "/auth/credentials/remove":
		return path
	}
	if _, ok := publicAssetRoutes[path]; ok {
		return path
	}
	if rest, ok := strings.CutPrefix(path, "/api/sessions/"); ok {
		if strings.HasSuffix(rest, "/terminate") {
			return "/api/sessions/:id/terminate"
		}
		return "/api/sessions/:id"
	}
	if strings.HasPrefix(path, "/api/") {
		return "/api/other"
	}
	if strings.HasPrefix(path, "/auth/") {
		return "/auth/other"
	}
	return "asset"
}

// MaxBytesReader uses a private net/http writer method to retire oversized
// HTTP/1 connections. Give it the transport writer through our logging wrapper.
func limitBody(w http.ResponseWriter, r *http.Request, limit int64) io.ReadCloser {
	if a, ok := w.(*accessWriter); ok {
		w = a.Unwrap()
	}
	return http.MaxBytesReader(w, r.Body, limit)
}
