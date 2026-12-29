// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Cheng Cao

package server

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"bcwebmux/server/internal/daemon"
	"github.com/coder/websocket"
	"github.com/go-webauthn/webauthn/webauthn"
)

type socketFakeEngine struct {
	fakeEngine
}

func (e *socketFakeEngine) OpenSocket() (daemon.Socket, error) {
	return &testNativeSocket{}, nil
}

func TestAuthRemoveAllClearsTOTPOnlyHost(t *testing.T) {
	serving := startAuthServer(t, nil)
	factor := bootstrapTOTP(t, serving.file, totpTestTime)
	pinAuthClock(serving, totpTestTime)

	cookie := signInWithCode(t, serving, factor, totpTestTime)
	response, body := serving.do(t, http.MethodGet, "/api/server", nil, map[string]string{"Cookie": cookie.String()})
	if response.StatusCode != http.StatusOK {
		t.Fatalf("authenticated API = %d (%s)", response.StatusCode, body)
	}

	// `auth remove --all` on a TOTP-only host must revoke TOTP and invalidate
	// active TOTP sessions instead of returning early as a no-op.
	if err := RunAuth("bcwebmux-server", []string{"remove", "--all", "--auth-file", serving.file}, discardLogger()); err != nil {
		t.Fatalf("RunAuth remove --all: %v", err)
	}
	state, err := loadAuthState(serving.file, discardLogger())
	if err != nil {
		t.Fatal(err)
	}
	if state.TOTP != nil || len(state.Credentials) != 0 || len(state.SessionSecret) != 0 {
		t.Fatalf("state after remove --all not cleared: totp=%v creds=%d secret=%d", state.TOTP != nil, len(state.Credentials), len(state.SessionSecret))
	}
	if state.TOTPGeneration != 1 {
		t.Fatalf("totpGeneration = %d, want 1", state.TOTPGeneration)
	}

	pinAuthClock(serving, totpTestTime.Add(2*authRefreshInterval))
	response, body = serving.do(t, http.MethodGet, "/api/server", nil, map[string]string{"Cookie": cookie.String()})
	if response.StatusCode != http.StatusUnauthorized {
		t.Fatalf("session after remove --all = %d (%s), want 401", response.StatusCode, body)
	}
}

func TestAuthChallengePoolIsolationAndLoginRateLimit(t *testing.T) {
	serving := startAuthServer(t, nil)
	factor := bootstrapTOTP(t, serving.file, totpTestTime)
	pinAuthClock(serving, totpTestTime)

	authenticator := newTestAuthenticator(t)
	enrollRecord(t, serving.auth, authenticator, "primary key")

	// Arm step-up and open an authenticated registration ceremony.
	session := signInWithCode(t, serving, factor, totpTestTime)
	armed := armWithCode(t, serving, factor, totpTestTime, session)
	resp, body := serving.post(t, "/auth/register/begin?name=backup", []byte("{}"), armed)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("register begin = %d (%s)", resp.StatusCode, body)
	}
	regChallenge := challengeOf(t, body)

	// Flood the unauthenticated login challenge pool beyond its capacity.
	for i := 0; i < authChallengeLimit+16; i++ {
		raw, err := randomBytes(32)
		if err != nil {
			t.Fatal(err)
		}
		sess := &webauthn.SessionData{
			Challenge: base64.RawURLEncoding.EncodeToString(raw),
			UserID:    []byte("user-handle"),
			Expires:   totpTestTime.Add(authChallengeTTL),
		}
		source := fmt.Sprintf("198.51.100.%d", i%200+1)
		if err := serving.auth.beginChallengeFor(authKindLogin, "localhost", "", source, sess); err != nil {
			t.Fatal(err)
		}
	}

	// Privileged registration ceremony must survive unauthenticated login churn.
	if _, ok := serving.auth.takeChallenge(authKindRegister, "localhost", regChallenge); !ok {
		t.Fatal("privileged registration challenge was evicted by unauthenticated login flood")
	}

	// Per-source cap in login pool: one client cannot evict another client's challenge.
	pinAuthClock(serving, totpTestTime.Add(time.Second))
	otherRaw, _ := randomBytes(32)
	otherChallenge := base64.RawURLEncoding.EncodeToString(otherRaw)
	if err := serving.auth.beginChallengeFor(authKindLogin, "localhost", "", "203.0.113.5", &webauthn.SessionData{
		Challenge: otherChallenge, UserID: []byte("user-handle"), Expires: totpTestTime.Add(authChallengeTTL),
	}); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < authLoginSourceChallengeLimit*3; i++ {
		raw, _ := randomBytes(32)
		if err := serving.auth.beginChallengeFor(authKindLogin, "localhost", "", "203.0.113.99", &webauthn.SessionData{
			Challenge: base64.RawURLEncoding.EncodeToString(raw), UserID: []byte("user-handle"), Expires: totpTestTime.Add(authChallengeTTL),
		}); err != nil {
			t.Fatal(err)
		}
	}
	if _, ok := serving.auth.takeChallenge(authKindLogin, "localhost", otherChallenge); !ok {
		t.Fatal("victim login challenge was evicted by a single abusive source")
	}

	// HTTP-level rate limiting on POST /auth/login/begin.
	for i := 0; i < authLoginBeginMaxPerSource; i++ {
		resp, body = serving.post(t, "/auth/login/begin", []byte("{}"), nil)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("login begin %d = %d (%s)", i, resp.StatusCode, body)
		}
	}
	resp, body = serving.post(t, "/auth/login/begin", []byte("{}"), nil)
	if resp.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("login begin past rate limit = %d (%s), want 429", resp.StatusCode, body)
	}
	if resp.Header.Get("Retry-After") == "" {
		t.Fatal("rate-limited /auth/login/begin missing Retry-After")
	}
}

func TestTOTPPerSourceIsolationTrustedProxyAndUnlock(t *testing.T) {
	// 1. With trusted-proxy enabled, per-source lockouts are isolated and XFF
	// is walked right-to-left so left-hand spoofing cannot bypass a lockout.
	serving := startAuthServer(t, func(cfg *Config) {
		cfg.TrustedProxies = []string{"127.0.0.1/8"}
	})
	factor := bootstrapTOTP(t, serving.file, totpTestTime)
	pinAuthClock(serving, totpTestTime)

	badBody := []byte(`{"code":"000000"}`)
	attackerHeaders := map[string]string{"X-Forwarded-For": "203.0.113.10"}
	for i := 0; i < totpFailuresBeforeLockout; i++ {
		resp, body := serving.post(t, "/auth/totp/verify", badBody, attackerHeaders)
		if resp.StatusCode != http.StatusUnauthorized {
			t.Fatalf("attacker attempt %d = %d (%s)", i, resp.StatusCode, body)
		}
	}
	// Attacker is now locked out, even if they prepend a spoofed left-hand IP.
	resp, body := serving.post(t, "/auth/totp/verify", badBody, map[string]string{
		"X-Forwarded-For": "198.51.100.77, 203.0.113.10",
	})
	if resp.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("locked attacker with spoofed XFF = %d (%s), want 429", resp.StatusCode, body)
	}

	// Operator at a different IP is NOT locked out.
	goodBody := []byte(`{"code":"` + codeAt(t, factor, totpTestTime) + `"}`)
	resp, body = serving.post(t, "/auth/totp/verify", goodBody, map[string]string{
		"X-Forwarded-For": "198.51.100.20",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("operator from distinct IP blocked by attacker lockout: %d (%s)", resp.StatusCode, body)
	}

	// 2. Without trusted-proxy, forwarded headers are ignored completely.
	untrusted := startAuthServer(t, nil)
	bootstrapTOTP(t, untrusted.file, totpTestTime)
	pinAuthClock(untrusted, totpTestTime)
	for i := 0; i < totpFailuresBeforeLockout; i++ {
		resp, body := untrusted.post(t, "/auth/totp/verify", badBody, map[string]string{
			"X-Forwarded-For":  fmt.Sprintf("203.0.113.%d", i+1),
			"CF-Connecting-IP": fmt.Sprintf("198.51.100.%d", i+1),
		})
		if resp.StatusCode != http.StatusUnauthorized {
			t.Fatalf("untrusted attempt %d = %d (%s)", i, resp.StatusCode, body)
		}
	}
	resp, body = untrusted.post(t, "/auth/totp/verify", badBody, map[string]string{
		"X-Forwarded-For":  "203.0.113.200",
		"CF-Connecting-IP": "198.51.100.200",
	})
	if resp.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("untrusted peer bypassed limiter via spoofed headers: %d (%s)", resp.StatusCode, body)
	}

	// 3. Distributed global ceiling engages after totpGlobalMaxFailuresPerHour
	// across distinct IPs, and `auth unlock` clears it cleanly.
	nextStep := totpTestTime.Add(time.Duration(factor.Period) * time.Second)
	pinAuthClock(serving, nextStep)
	for i := 0; i <= totpGlobalMaxFailuresPerHour; i++ {
		headers := map[string]string{"X-Forwarded-For": fmt.Sprintf("198.51.100.%d", i%250+1)}
		_, _ = serving.post(t, "/auth/totp/verify", badBody, headers)
	}
	nextGood := []byte(`{"code":"` + codeAt(t, factor, nextStep) + `"}`)
	resp, body = serving.post(t, "/auth/totp/verify", nextGood, map[string]string{
		"X-Forwarded-For": "192.0.2.99",
	})
	if resp.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("global ceiling did not engage: %d (%s)", resp.StatusCode, body)
	}

	// Host operator runs `bcwebmux-server auth unlock`.
	if err := RunAuth("bcwebmux-server", []string{"unlock", "--auth-file", serving.file}, discardLogger()); err != nil {
		t.Fatalf("RunAuth unlock: %v", err)
	}
	pinAuthClock(serving, nextStep.Add(2*authRefreshInterval))
	resp, body = serving.post(t, "/auth/totp/verify", nextGood, map[string]string{
		"X-Forwarded-For": "192.0.2.99",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("valid code after auth unlock = %d (%s), want 200", resp.StatusCode, body)
	}
}

func TestAuthLogoutRevokesTokensAndClosesWebSocket(t *testing.T) {
	directory := t.TempDir()
	port := freeTCPPort(t)
	file := filepath.Join(directory, "auth.json")
	origin := fmt.Sprintf("http://localhost:%d", port)
	host := fmt.Sprintf("localhost:%d", port)
	base := fmt.Sprintf("http://127.0.0.1:%d", port)

	factor := bootstrapTOTP(t, file, totpTestTime)
	srv, err := New(Config{
		Host: "127.0.0.1", Port: port, Origin: origin,
		AuthEnabled: true, AuthFile: file,
		EmbeddedAssets: testAssets(), Engine: &socketFakeEngine{},
	})
	if err != nil {
		t.Fatal(err)
	}
	srv.auth.now = func() time.Time { return totpTestTime }
	serveErr := make(chan error, 1)
	go func() { serveErr <- srv.Serve() }()
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = srv.Shutdown(ctx)
		<-serveErr
	})

	s := &authTestServer{
		Server: srv, base: base, host: host, origin: origin, file: file,
		client: &http.Client{
			Timeout:       5 * time.Second,
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		},
	}

	session := signInWithCode(t, s, factor, totpTestTime)
	armed := armWithCode(t, s, factor, totpTestTime, session)

	// Open an authenticated WebSocket using the session cookie.
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	wsConn, _, err := websocket.Dial(ctx, fmt.Sprintf("ws://127.0.0.1:%d/ws", port), &websocket.DialOptions{
		Subprotocols: []string{daemon.Protocol},
		Host:         host,
		HTTPHeader: http.Header{
			"Origin": {origin},
			"Cookie": {session.String()},
		},
	})
	if err != nil {
		t.Fatalf("authenticated ws dial failed: %v", err)
	}
	defer wsConn.CloseNow()

	wsClosed := make(chan error, 1)
	go func() {
		_, _, readErr := wsConn.Read(ctx)
		wsClosed <- readErr
	}()

	// Logout revokes both session and step-up cookies server-side and immediately
	// drops active WebSockets.
	resp, body := s.post(t, "/auth/logout", []byte("{}"), armed)
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("logout = %d (%s), want 204", resp.StatusCode, body)
	}

	select {
	case readErr := <-wsClosed:
		if readErr == nil {
			t.Fatal("websocket remained open after logout")
		}
	case <-time.After(500 * time.Millisecond):
		t.Fatal("websocket was not closed promptly after logout")
	}

	resp, body = s.do(t, http.MethodGet, "/api/server", nil, map[string]string{"Cookie": session.String()})
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("revoked session still accepted on API: %d (%s)", resp.StatusCode, body)
	}
	resp, body = s.post(t, "/auth/register/begin", []byte("{}"), armed)
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("revoked session+stepup still accepted on register: %d (%s)", resp.StatusCode, body)
	}

	// Revoking a renewed cookie also revokes its parent token (shared jti).
	clock := totpTestTime
	srv.auth.now = func() time.Time { return clock }
	srv.auth.ttl = time.Hour
	orig, err := srv.auth.issueToken(authTokenSession, authFactorTOTP, "", nil)
	if err != nil {
		t.Fatal(err)
	}
	clock = clock.Add(40 * time.Minute)
	renewed, _, err := srv.auth.renewToken(orig)
	if err != nil {
		t.Fatal(err)
	}
	if !srv.auth.revokeToken(authTokenSession, renewed) {
		t.Fatal("revokeToken returned false for valid renewed token")
	}
	if _, ok := srv.auth.verifyToken(authTokenSession, renewed); ok {
		t.Fatal("revoked renewed token still verified")
	}
	if _, ok := srv.auth.verifyToken(authTokenSession, orig); ok {
		t.Fatal("original token in revoked renewal chain still verified")
	}
}

func TestAuthCloneWarningRejectsLoginStepUpAndExistingSession(t *testing.T) {
	serving := startAuthServer(t, nil)
	authenticator := newTestAuthenticator(t)
	enrollRecord(t, serving.auth, authenticator, "usb key")

	// Legitimate login advances counter to 5 and issues a session cookie.
	existingSession := login(t, serving, authenticator, 5)
	resp, body := serving.do(t, http.MethodGet, "/api/server", nil, map[string]string{"Cookie": existingSession.String()})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("initial session = %d (%s)", resp.StatusCode, body)
	}

	// Cloned assertion with non-advancing counter (3 <= 5) must be rejected,
	// set no session cookie, persist CloneWarning, and invalidate existing sessions.
	resp, body = serving.post(t, "/auth/login/begin", []byte("{}"), nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("clone login begin = %d (%s)", resp.StatusCode, body)
	}
	challenge := challengeOf(t, body)
	resp, body = serving.post(t, "/auth/login/finish", authenticator.assert(challenge, serving.origin, "localhost", 3), nil)
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("cloned login finish = %d (%s), want 401", resp.StatusCode, body)
	}
	for _, cookie := range resp.Cookies() {
		if cookie.Name == authSessionCookie && cookie.Value != "" {
			t.Fatal("cloned login issued a session cookie")
		}
	}

	stored, found := serving.auth.lookup("localhost", authenticator.credID)
	if !found || !stored.Credential.Authenticator.CloneWarning {
		t.Fatalf("CloneWarning not persisted on credential: found=%v warn=%v", found, stored.Credential.Authenticator.CloneWarning)
	}
	resp, body = serving.do(t, http.MethodGet, "/api/server", nil, map[string]string{"Cookie": existingSession.String()})
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("existing session survived CloneWarning: %d (%s)", resp.StatusCode, body)
	}

	// Sticky: even a later assertion with counter 10 must be refused.
	resp, body = serving.post(t, "/auth/login/begin", []byte("{}"), nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("post-clone login begin = %d (%s)", resp.StatusCode, body)
	}
	resp, body = serving.post(t, "/auth/login/finish", authenticator.assert(challengeOf(t, body), serving.origin, "localhost", 10), nil)
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("sticky CloneWarning credential accepted login: %d (%s)", resp.StatusCode, body)
	}
}

func TestAuthStatePermissionsInodeReloadHSTSAndWSCap(t *testing.T) {
	// 1. Overly permissive auth.json fails closed.
	dir := t.TempDir()
	file := filepath.Join(dir, "auth.json")
	bootstrapTOTP(t, file, totpTestTime)
	if err := os.Chmod(file, 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := loadAuthState(file, discardLogger()); err == nil {
		t.Fatal("loadAuthState accepted mode 0644 auth.json")
	}
	if err := os.Chmod(file, 0o600); err != nil {
		t.Fatal(err)
	}

	// 2. Atomic replacement with identical size and identical mtime still reloads
	// because the inode changed.
	manager, err := newAuthManager(file, time.Hour, []string{"http://localhost:8443"}, discardLogger())
	if err != nil {
		t.Fatal(err)
	}
	clock := manager.checkedAt
	manager.now = func() time.Time { return clock }
	origSecret := append([]byte(nil), manager.state.SessionSecret...)
	origInfo, err := os.Stat(file)
	if err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(file)
	if err != nil {
		t.Fatal(err)
	}
	var state authState
	if err := json.Unmarshal(raw, &state); err != nil {
		t.Fatal(err)
	}
	state.SessionSecret[0] ^= 0xff
	updated, err := json.MarshalIndent(state, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if len(updated) != len(raw) {
		t.Fatalf("expected identical byte length for inode test: %d vs %d", len(updated), len(raw))
	}
	tmp := filepath.Join(dir, "auth.json.new")
	if err := os.WriteFile(tmp, updated, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(tmp, origInfo.ModTime(), origInfo.ModTime()); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(tmp, file); err != nil {
		t.Fatal(err)
	}
	clock = clock.Add(2 * authRefreshInterval)
	manager.refresh()
	if string(manager.state.SessionSecret) == string(origSecret) {
		t.Fatal("authManager failed to reload atomically replaced file with same size and mtime")
	}

	// 3. HSTS is opt-in: omitted by default even for https://, emitted only
	// when opted in for the host, and always omitted for http://.
	defaultHTTPSSrv := startAuthServerFor(t, "example.test", func(cfg *Config) {
		cfg.Origin = fmt.Sprintf("https://example.test:%d", cfg.Port)
	})
	resp, _ := defaultHTTPSSrv.do(t, http.MethodGet, "/auth/session", nil, nil)
	if got := resp.Header.Get("Strict-Transport-Security"); got != "" {
		t.Fatalf("default https origin unexpectedly sent HSTS = %q", got)
	}
	httpsSrv := startAuthServerFor(t, "example.test", func(cfg *Config) {
		cfg.Origin = fmt.Sprintf("https://example.test:%d", cfg.Port)
		cfg.HSTSHosts = []string{"example.test"}
	})
	resp, _ = httpsSrv.do(t, http.MethodGet, "/auth/session", nil, nil)
	if got := resp.Header.Get("Strict-Transport-Security"); !strings.Contains(got, "max-age=31536000") {
		t.Fatalf("opted-in https origin HSTS = %q, want max-age=31536000", got)
	}
	httpSrv := startAuthServer(t, func(cfg *Config) {
		cfg.HSTSHosts = []string{"localhost", "*"}
	})
	resp, _ = httpSrv.do(t, http.MethodGet, "/auth/session", nil, nil)
	if got := resp.Header.Get("Strict-Transport-Security"); got != "" {
		t.Fatalf("http origin unexpectedly sent HSTS = %q", got)
	}

	// 4. WebSocket concurrency cap returns 503 when saturated.
	noAuthPort := freeTCPPort(t)
	noAuthOrigin := fmt.Sprintf("http://127.0.0.1:%d", noAuthPort)
	noAuthSrv, err := New(Config{
		Host: "127.0.0.1", Port: noAuthPort, Origin: noAuthOrigin,
		AuthEnabled: false, EmbeddedAssets: testAssets(), Engine: &socketFakeEngine{},
	})
	if err != nil {
		t.Fatal(err)
	}
	serveErr := make(chan error, 1)
	go func() { serveErr <- noAuthSrv.Serve() }()
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = noAuthSrv.Shutdown(ctx)
		<-serveErr
	})

	// Fill the active WebSocket table to capacity with inert entries.
	placeholders := make([]*socketConn, maxWebSocketConnections)
	noAuthSrv.mu.Lock()
	for i := range placeholders {
		placeholders[i] = &socketConn{ws: newTestSocketNetwork(), closed: make(chan struct{})}
		noAuthSrv.ws[placeholders[i]] = struct{}{}
	}
	noAuthSrv.mu.Unlock()
	t.Cleanup(func() {
		noAuthSrv.mu.Lock()
		for _, p := range placeholders {
			delete(noAuthSrv.ws, p)
		}
		noAuthSrv.mu.Unlock()
	})

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	_, wsResp, err := websocket.Dial(ctx, fmt.Sprintf("ws://127.0.0.1:%d/ws", noAuthPort), &websocket.DialOptions{
		Subprotocols: []string{daemon.Protocol},
		HTTPHeader:   http.Header{"Origin": {noAuthOrigin}},
	})
	if err == nil {
		t.Fatal("websocket upgrade succeeded above maxWebSocketConnections")
	}
	if wsResp == nil || wsResp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("saturated websocket status = %v (err=%v), want 503", wsResp, err)
	}
}

func TestHSTSHosts(t *testing.T) {
	srv := startAuthServerFor(t, "public.example", func(cfg *Config) {
		cfg.Origin = "https://public.example"
		cfg.Origins = []string{
			fmt.Sprintf("https://box.tail123.ts.net:%d", cfg.Port),
			fmt.Sprintf("https://sub.strict.example:%d", cfg.Port),
			fmt.Sprintf("https://strict.example:%d", cfg.Port),
			fmt.Sprintf("https://notstrict.example:%d", cfg.Port),
		}
		cfg.HSTSHosts = []string{"PUBLIC.EXAMPLE", "*.strict.example"}
	})
	getHSTS := func(s *authTestServer, host string) string {
		t.Helper()
		req, err := http.NewRequest(http.MethodGet, s.base+"/auth/session", nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Host = host
		resp, err := s.client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		return resp.Header.Get("Strict-Transport-Security")
	}

	port := srv.Addr().(*net.TCPAddr).Port
	cases := []struct {
		host string
		want string
	}{
		{"public.example", "max-age=31536000"},
		{"PUBLIC.EXAMPLE", "max-age=31536000"},
		{fmt.Sprintf("sub.strict.example:%d", port), "max-age=31536000"},
		{fmt.Sprintf("SUB.STRICT.EXAMPLE:%d", port), "max-age=31536000"},
		{fmt.Sprintf("strict.example:%d", port), ""},
		{fmt.Sprintf("notstrict.example:%d", port), ""},
		{fmt.Sprintf("box.tail123.ts.net:%d", port), ""},
	}
	for _, tc := range cases {
		if got := getHSTS(srv, tc.host); got != tc.want {
			t.Errorf("host %q HSTS = %q, want %q", tc.host, got, tc.want)
		}
	}

	// Wildcard "*" opts in every HTTPS origin while plain HTTP origins still
	// omit HSTS per RFC 6797.
	allOn := startAuthServerFor(t, "public.example", func(cfg *Config) {
		cfg.Origin = "https://public.example"
		cfg.HSTSHosts = []string{"*"}
	})
	if got := getHSTS(allOn, "public.example"); got != "max-age=31536000" {
		t.Fatalf("wildcard HSTS = %q, want max-age=31536000", got)
	}

	// Real TLS listener also honors opt-in hsts-hosts (including trailing dots)
	// and omits HSTS for non-matching hosts.
	tlsCfg, clientTLS := tlsTestConfig(t)
	tlsCfg.Origins = []string{"https://public.example", "https://box.tail123.ts.net"}
	tlsCfg.HSTSHosts = []string{"public.example"}
	tlsCfg.AuthEnabled = false
	tlsCfg.EmbeddedAssets = testAssets()
	tlsCfg.Engine = &fakeEngine{}
	tlsSrv, err := New(tlsCfg)
	if err != nil {
		t.Fatal(err)
	}
	tlsErr := make(chan error, 1)
	go func() { tlsErr <- tlsSrv.Serve() }()
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = tlsSrv.Shutdown(ctx)
		<-tlsErr
	})
	clientTLS.ServerName = "127.0.0.1"
	tlsClient := &http.Client{Transport: &http.Transport{TLSClientConfig: clientTLS}, Timeout: 3 * time.Second}
	for _, tc := range []struct {
		host string
		want string
	}{
		{"public.example", "max-age=31536000"},
		{"public.example.:3443", "max-age=31536000"},
		{"box.tail123.ts.net:3443", ""},
	} {
		req, err := http.NewRequest(http.MethodGet, "https://"+tlsSrv.Addr().String()+"/", nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Host = tc.host
		resp, err := tlsClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if got := resp.Header.Get("Strict-Transport-Security"); got != tc.want {
			t.Errorf("TLS host %q HSTS = %q, want %q", tc.host, got, tc.want)
		}
	}
}
