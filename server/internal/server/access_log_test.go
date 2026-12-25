package server

import (
	"bytes"
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"bcwebmux/server/internal/daemon"
	"github.com/coder/websocket"
)

func TestAccessLogFields(t *testing.T) {
	var logs bytes.Buffer
	instance, _ := startTestServer(t, Config{
		Host: "127.0.0.1", AuthEnabled: true, AuthFile: filepath.Join(t.TempDir(), "auth.json"),
		Logger: slog.New(slog.NewJSONHandler(&logs, nil)),
	})
	for _, tc := range []struct {
		peer, path, route, cf string
		status                int
	}{
		{"127.0.0.1:42", "/api/sessions/hidden-id?hidden-query", "/api/sessions/:id", "192.0.2.99", 401},
		{"192.0.2.123:42", "/login", "/login", "", 200},
		{"127.0.0.1:42", "/hidden-asset", "asset", "192.0.2.99", 302},
	} {
		logs.Reset()
		r := httptest.NewRequest(http.MethodGet, instance.Origin()+tc.path, nil)
		r.RemoteAddr = tc.peer
		r.Header.Set("Cookie", "test=hidden-cookie")
		r.Header.Set("CF-Connecting-IP", "192.0.2.99")
		w := httptest.NewRecorder()
		instance.ServeHTTP(w, r)
		var event map[string]any
		if err := json.Unmarshal(logs.Bytes(), &event); err != nil {
			t.Fatal(err)
		}
		if event["msg"] != "http access" || event["route"] != tc.route || event["origin"] != instance.Origin() ||
			event["peer"] != tc.peer || event["status"] != float64(tc.status) || tc.status != w.Code ||
			strings.Contains(logs.String(), "hidden") {
			t.Errorf("response %d log %s", w.Code, &logs)
		}
		if got, _ := event["reported_cf_ip"].(string); got != tc.cf {
			t.Errorf("reported_cf_ip = %q", got)
		}
	}
}

type auditEngine struct{ fakeEngine }

func (*auditEngine) OpenSocket() (daemon.Socket, error) { return &testNativeSocket{}, nil }

func TestRevocationClosesAnOpenWebSocket(t *testing.T) {
	file := filepath.Join(t.TempDir(), "auth.json")
	bootstrapTOTP(t, file, time.Now())
	logPath := filepath.Join(t.TempDir(), "access.log")
	logFile, err := os.Create(logPath)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { logFile.Close() })
	instance, _ := startTestServer(t, Config{
		Host: "127.0.0.1", AuthEnabled: true, AuthFile: file, Engine: &auditEngine{},
		Logger: slog.New(slog.NewJSONHandler(logFile, nil)),
	})
	value, err := instance.auth.issueToken(authTokenSession, authFactorTOTP, "", nil)
	if err != nil {
		t.Fatal(err)
	}
	headers := http.Header{}
	headers.Set("Origin", instance.Origin())
	headers.Set("Cookie", authSessionCookie+"="+value)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	ws, resp, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(instance.Origin(), "http")+"/ws", &websocket.DialOptions{HTTPHeader: headers, Subprotocols: []string{daemon.Protocol}})
	if err != nil {
		t.Fatal(err)
	}
	defer ws.CloseNow()
	if resp.StatusCode != http.StatusSwitchingProtocols {
		t.Fatal(resp.Status)
	}
	// A long-lived terminal must be visible in the access log while it is open.
	logs, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatal(err)
	}
	var upgrades int
	for line := range bytes.Lines(logs) {
		var event map[string]any
		if err := json.Unmarshal(line, &event); err != nil {
			t.Fatal(err)
		}
		if event["msg"] == "http access" && event["route"] == "/ws" && event["status"] == float64(http.StatusSwitchingProtocols) {
			upgrades++
		}
	}
	if upgrades != 1 {
		t.Fatalf("got %d logged upgrades", upgrades)
	}
	if _, _, err := instance.auth.removeTOTP(); err != nil {
		t.Fatal(err)
	}
	if _, _, err := ws.Read(ctx); err == nil || ctx.Err() != nil {
		t.Fatalf("revoked socket read %v, context %v", err, ctx.Err())
	}
}
