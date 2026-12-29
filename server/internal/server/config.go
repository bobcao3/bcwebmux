package server

import (
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"net"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"bcwebmux/server/internal/daemon"
)

const (
	DefaultHost        = "127.0.0.1"
	DefaultMaxSessions = 16
	DefaultWebPQuality = 90
	MaxRequestBytes    = daemon.MaxRequestBytes
	MaxHeaderBytes     = 16 * 1024
	MaxAssetBytes      = 16 * 1024 * 1024
	ShutdownTimeout    = 5 * time.Second
)

// Config contains transport and native-engine configuration. EmbeddedAssets
// must contain a top-level web directory (as produced by //go:embed web).
type Config struct {
	Listen        []string
	Origins       []string
	Host          string
	Port          int
	WebRoot       string
	SessionSocket string
	DaemonOptions []string
	Shell         string
	Term          string
	KittyGraphics bool
	Origin        string
	MaxSessions   uint64
	TLSCert       string
	TLSKey        string
	HTTP3         bool
	Worker        string

	AllowAnyOrigin bool

	// WebPQuality optionally re-encodes Kitty images as WebP, lossy at this
	// quality (1-100), before browsers receive them. A quality of 0 disables
	// optional transcoding; resolution clamping remains active.
	WebPQuality int
	// FileServiceURL and FileServicePrefix configure the local file service
	// the browser resolves file:// links through.
	FileServiceURL    string
	FileServicePrefix string
	MetadataFile      string
	// AuthEnabled requires a signed-in session, including during initial setup.
	// AuthFile holds the enrolled factors and session signing key.
	AuthEnabled    bool
	AuthFile       string
	AuthSessionTTL time.Duration
	// AuthSessionMaxAge is the absolute browser session lifetime: renewals
	// extend a session, but never past this long after its first sign-in.
	AuthSessionMaxAge time.Duration
	// TrustedProxies lists proxy IPs or CIDRs whose forwarded client IP headers
	// (CF-Connecting-IP / X-Forwarded-For) may key authentication rate limiters.
	TrustedProxies []string
	// HSTSHosts lists hostnames (or *.domain suffixes, or *) for which HTTPS
	// responses emit Strict-Transport-Security: max-age=31536000. Empty by
	// default so shared multi-port hosts are not locked into HSTS.
	HSTSHosts      []string
	EmbeddedAssets fs.FS
	Engine         daemon.Engine
	Logger         *slog.Logger
}

// ParseConfig parses the server's stable command-line interface. It does not
// bind a socket or start the native engine.
func ParseConfig(args []string) (Config, bool, error) {
	return parseConfig(args, true)
}

// parseConfig parses the same interface. Validation of listeners is skipped
// for the authentication subcommands, which only need the state file location
// and must keep working when this machine's addresses changed.
func parseConfig(args []string, validateListeners bool) (Config, bool, error) {
	// Port stays -1 until the listeners or origins name one.
	cfg := Config{Port: -1, MaxSessions: DefaultMaxSessions, Term: "xterm-ghostty", KittyGraphics: true, WebPQuality: DefaultWebPQuality, AuthEnabled: true}
	flags := flag.NewFlagSet("bcwebmux-server", flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	flags.StringVar(&cfg.WebRoot, "web-root", "", "asset directory")
	flags.StringVar(&cfg.SessionSocket, "session-socket", "", "session daemon Unix socket")
	flags.StringVar(&cfg.Shell, "shell", "", "shell")
	flags.StringVar(&cfg.Term, "term", cfg.Term, "TERM for session shells")
	flags.BoolVar(&cfg.KittyGraphics, "kitty-graphics", cfg.KittyGraphics, "advertise Kitty graphics to session shells")
	flags.IntVar(&cfg.WebPQuality, "webp-quality", cfg.WebPQuality, "optionally re-encode Kitty images as WebP, lossy at this quality (1-100); 0 disables optional transcoding while resolution clamping remains active")
	flags.BoolVar(&cfg.AuthEnabled, "auth", cfg.AuthEnabled, "require sign-in with an enrolled authenticator app or security key")
	flags.BoolVar(&cfg.AllowAnyOrigin, "allow-any-origin", false, "disable Origin checks (requires --auth=false; only behind an authenticated forwarder)")
	flags.StringVar(&cfg.AuthFile, "auth-file", "", "FIDO2 authentication state file")
	flags.StringVar(&cfg.MetadataFile, "metadata-file", "", "session metadata state file")
	flags.DurationVar(&cfg.AuthSessionTTL, "auth-session-ttl", 0, "browser login session lifetime (default 168h)")
	flags.DurationVar(&cfg.AuthSessionMaxAge, "auth-session-max-age", 0, "absolute browser login lifetime across renewals (default 720h)")
	var origins, listens, trustedProxies, hstsHosts []string
	var configPath string
	flags.StringVar(&configPath, "config", "", "TOML config file")
	flags.Func("trusted-proxy", "repeatable trusted reverse-proxy IP or CIDR for auth rate limiting", func(v string) error {
		if v == "" {
			return errors.New("empty trusted-proxy")
		}
		trustedProxies = append(trustedProxies, v)
		return nil
	})
	flags.Func("hsts-host", "repeatable hostname, *.domain suffix, or * to enable HSTS for", func(v string) error {
		if v == "" {
			return errors.New("empty hsts-host")
		}
		hstsHosts = append(hstsHosts, v)
		return nil
	})
	flags.Func("listen", "repeatable bind HOST[:PORT] | IP | CIDR", func(v string) error {
		if v == "" {
			return errors.New("empty listen")
		}
		listens = append(listens, v)
		return nil
	})
	flags.Func("origin", "repeatable exact allowed origin", func(v string) error {
		if v == "" {
			return errors.New("empty origin")
		}
		origins = append(origins, v)
		return nil
	})
	flags.Uint64Var(&cfg.MaxSessions, "max-sessions", cfg.MaxSessions, "maximum live sessions")
	flags.StringVar(&cfg.TLSCert, "tls-cert", "", "TLS certificate")
	flags.StringVar(&cfg.TLSKey, "tls-key", "", "TLS key")
	flags.BoolVar(&cfg.HTTP3, "http3", false, "enable HTTP/3 alongside HTTPS (requires TLS)")
	flags.StringVar(&cfg.Worker, "worker", "", "worker executable")
	flags.StringVar(&cfg.FileServiceURL, "file-service-url", "", "local file service URL or {host}/{path} template")
	flags.StringVar(&cfg.FileServicePrefix, "file-service-prefix", "", "local path prefix the file service serves")
	if err := flags.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return cfg, true, nil
		}
		return Config{}, false, err
	}
	if flags.NArg() != 0 {
		return Config{}, false, fmt.Errorf("unexpected positional argument %q", flags.Arg(0))
	}
	var emptyOption string
	flags.Visit(func(f *flag.Flag) {
		if f.Name != "listen" && f.Name != "origin" && f.Name != "trusted-proxy" && f.Name != "hsts-host" && f.Value.String() == "" {
			emptyOption = f.Name
		}
	})
	if emptyOption != "" {
		return Config{}, false, fmt.Errorf("--%s requires a non-empty argument", emptyOption)
	}
	cli := cfg
	if err := loadConfig(&cfg, configPath); err != nil {
		return Config{}, false, err
	}
	flags.Visit(func(f *flag.Flag) {
		switch f.Name {
		case "shell", "term", "kitty-graphics", "webp-quality", "max-sessions", "worker":
			cfg.DaemonOptions = append(cfg.DaemonOptions, f.Name)
		}
		switch f.Name {
		case "web-root":
			cfg.WebRoot = cli.WebRoot
		case "session-socket":
			cfg.SessionSocket = cli.SessionSocket
		case "shell":
			cfg.Shell = cli.Shell
		case "term":
			cfg.Term = cli.Term
		case "kitty-graphics":
			cfg.KittyGraphics = cli.KittyGraphics
		case "webp-quality":
			cfg.WebPQuality = cli.WebPQuality
		case "auth":
			cfg.AuthEnabled = cli.AuthEnabled
		case "allow-any-origin":
			cfg.AllowAnyOrigin = cli.AllowAnyOrigin
		case "auth-file":
			cfg.AuthFile = cli.AuthFile
		case "metadata-file":
			cfg.MetadataFile = cli.MetadataFile
		case "auth-session-ttl":
			cfg.AuthSessionTTL = cli.AuthSessionTTL
		case "auth-session-max-age":
			cfg.AuthSessionMaxAge = cli.AuthSessionMaxAge
		case "max-sessions":
			cfg.MaxSessions = cli.MaxSessions
		case "tls-cert":
			cfg.TLSCert = cli.TLSCert
		case "tls-key":
			cfg.TLSKey = cli.TLSKey
		case "http3":
			cfg.HTTP3 = cli.HTTP3
		case "worker":
			cfg.Worker = cli.Worker
		case "file-service-url":
			cfg.FileServiceURL = cli.FileServiceURL
		case "file-service-prefix":
			cfg.FileServicePrefix = cli.FileServicePrefix
		}
	})
	if len(listens) > 0 {
		cfg.Listen = listens
	}
	if len(trustedProxies) > 0 {
		cfg.TrustedProxies = trustedProxies
	}
	if len(hstsHosts) > 0 {
		cfg.HSTSHosts = hstsHosts
	}
	if len(origins) > 0 {
		cfg.Origin = origins[0]
		cfg.Origins = origins[1:]
	}
	// The bind port is the one --listen names, else the browser-facing port the
	// origins name, else the default.
	if len(cfg.Listen) > 0 {
		hosts, port, err := listenTargets(cfg.Listen)
		if err != nil {
			return Config{}, false, err
		}
		cfg.Listen = hosts
		if port >= 0 {
			cfg.Port = port
		}
	}
	if cfg.Port < 0 {
		port, ok, err := originPort(cfg.origins())
		if err != nil {
			return Config{}, false, err
		}
		if !ok {
			if validateListeners {
				return Config{}, false, errors.New("no port: pass --listen HOST:PORT or an origin with a port")
			}
			port = 0
		}
		cfg.Port = port
	}
	if cfg.Port < 0 || cfg.Port > 65535 {
		return Config{}, false, fmt.Errorf("invalid port %d", cfg.Port)
	}
	if cfg.MaxSessions == 0 || cfg.MaxSessions > uint64(^uint32(0)) {
		return Config{}, false, fmt.Errorf("invalid max sessions %d", cfg.MaxSessions)
	}
	if cfg.WebPQuality < 0 || cfg.WebPQuality > 100 {
		return Config{}, false, fmt.Errorf("invalid WebP quality %d: use 1-100, or 0 to disable optional transcoding (resolution clamping remains active)", cfg.WebPQuality)
	}
	if cfg.Term == "" || len(cfg.Term) > 256 || strings.ContainsAny(cfg.Term, "\x00\r\n= \t") {
		return Config{}, false, fmt.Errorf("invalid term %q", cfg.Term)
	}
	if err := validateFileService(cfg.FileServiceURL, cfg.FileServicePrefix); err != nil {
		return Config{}, false, err
	}
	if (cfg.TLSCert == "") != (cfg.TLSKey == "") {
		return Config{}, false, errors.New("--tls-cert and --tls-key must be supplied together")
	}
	if cfg.HTTP3 && cfg.TLSCert == "" {
		return Config{}, false, errors.New("--http3 requires TLS")
	}
	if validateListeners {
		if err := validateBindings(cfg); err != nil {
			return Config{}, false, err
		}
	}
	if cfg.Shell == "" {
		cfg.Shell = os.Getenv("SHELL")
		if cfg.Shell == "" {
			cfg.Shell = "/bin/sh"
		}
	}
	if cfg.AuthSessionTTL < 0 {
		return Config{}, false, fmt.Errorf("invalid session lifetime %s", cfg.AuthSessionTTL)
	}
	if cfg.AuthSessionMaxAge < 0 {
		return Config{}, false, fmt.Errorf("invalid session maximum age %s", cfg.AuthSessionMaxAge)
	}
	if err := validateSessionLifetimes(cfg.AuthSessionTTL, cfg.AuthSessionMaxAge); err != nil {
		return Config{}, false, err
	}
	if _, err := parseTrustedProxies(cfg.TrustedProxies); err != nil {
		return Config{}, false, err
	}
	if _, err := parseHSTSHosts(cfg.HSTSHosts); err != nil {
		return Config{}, false, err
	}
	if cfg.AuthFile == "" {
		cfg.AuthFile = defaultAuthFile()
	}
	if cfg.SessionSocket == "" {
		cfg.SessionSocket = filepath.Join("/tmp", fmt.Sprintf("bcwebmux-%d", os.Geteuid()), "session.sock")
	}
	if cfg.MetadataFile == "" {
		cfg.MetadataFile = defaultMetadataFile()
		if cfg.MetadataFile == "" {
			return Config{}, false, errors.New("cannot determine session metadata state directory")
		}
	}
	return cfg, false, nil
}

// validateSessionLifetimes rejects a maximum age shorter than one session, which
// would expire every session before its first renewal; zero means the default.
func validateSessionLifetimes(ttl, maxAge time.Duration) error {
	if ttl == 0 {
		ttl = authSessionTTLDefault
	}
	if maxAge == 0 {
		maxAge = authSessionMaxAgeDefault
	}
	if maxAge < ttl {
		return fmt.Errorf("auth-session-max-age %s is shorter than auth-session-ttl %s", maxAge, ttl)
	}
	return nil
}

// ValidateHost rejects malformed bind names before they reach DNS or the
// listener. Literal IPv4/IPv6 addresses and conventional DNS names are valid.
func ValidateHost(host string) error {
	if host == "" || len(host) > 253 || strings.TrimSpace(host) != host || strings.ContainsAny(host, "/\\\x00") {
		return fmt.Errorf("invalid host %q", host)
	}
	if ip := net.ParseIP(host); ip != nil {
		return nil
	}
	if strings.HasPrefix(host, ".") || strings.HasSuffix(host, ".") || strings.Contains(host, "..") {
		return fmt.Errorf("invalid host %q", host)
	}
	for _, label := range strings.Split(host, ".") {
		if label == "" || len(label) > 63 || label[0] == '-' || label[len(label)-1] == '-' {
			return fmt.Errorf("invalid host %q", host)
		}
		for _, r := range label {
			if !(r == '-' || r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9') {
				return fmt.Errorf("invalid host %q", host)
			}
		}
	}
	return nil
}

// ValidateOrigin validates an exact browser Origin value. The origin is
// intentionally not normalized: the value received in the request must match
// Config.Origin byte-for-byte.
func ValidateOrigin(origin string, tlsEnabled bool) error {
	if origin == "" {
		return nil
	}
	u, err := url.Parse(origin)
	if err != nil || u.Scheme == "" || u.Host == "" || u.Opaque != "" || u.User != nil || u.Path != "" || u.RawQuery != "" || u.Fragment != "" {
		return fmt.Errorf("invalid origin %q", origin)
	}
	// Origin describes the browser-facing endpoint, not necessarily this listener.
	if u.Scheme != "http" && u.Scheme != "https" {
		return fmt.Errorf("origin scheme must be http or https")
	}
	if tlsEnabled && u.Scheme != "https" {
		return fmt.Errorf("origin scheme must be https")
	}
	if err := ValidateHost(u.Hostname()); err != nil {
		return fmt.Errorf("invalid origin host: %w", err)
	}
	if port := u.Port(); port != "" {
		value, err := strconv.Atoi(port)
		if err != nil || value < 1 || value > 65535 {
			return fmt.Errorf("invalid origin port %q", port)
		}
	}
	return nil
}

func HostIsLoopback(host string) bool {
	if strings.EqualFold(host, "localhost") {
		return true
	}
	if ip := net.ParseIP(host); ip != nil {
		return ip.IsLoopback()
	}
	return false
}

func OriginFor(host string, port int, tlsEnabled bool) string {
	scheme := "http"
	if tlsEnabled {
		scheme = "https"
	}
	return scheme + "://" + net.JoinHostPort(host, strconv.Itoa(port))
}

// splitListenTarget splits a HOST[:PORT] bind target, where HOST is a hostname,
// IP literal, or CIDR. IPv6 literals and ranges must be bracketed to carry a
// port. The port is -1 when the target names none.
func splitListenTarget(value string) (string, int, error) {
	if value == "" {
		return "", -1, errors.New("empty listen")
	}
	host, portText := value, ""
	switch {
	case strings.HasPrefix(value, "["):
		end := strings.LastIndex(value, "]")
		if end < 0 {
			return "", -1, fmt.Errorf("invalid listen %q", value)
		}
		host, portText = value[1:end], value[end+1:]
	case strings.Contains(value, "/"):
		if colon := strings.LastIndex(value, ":"); colon >= 0 {
			if _, err := strconv.Atoi(value[colon+1:]); err == nil {
				host, portText = value[:colon], value[colon:]
			}
		}
	case strings.Count(value, ":") == 1:
		before, after, _ := strings.Cut(value, ":")
		host, portText = before, ":"+after
	}
	if portText == "" {
		return host, -1, nil
	}
	if !strings.HasPrefix(portText, ":") {
		return "", -1, fmt.Errorf("invalid listen %q", value)
	}
	port, err := strconv.Atoi(portText[1:])
	if err != nil || port < 0 || port > 65535 {
		return "", -1, fmt.Errorf("invalid listen port in %q", value)
	}
	return host, port, nil
}

// listenTargets normalizes bind targets into bare hosts and the one port every
// target names.
func listenTargets(specs []string) ([]string, int, error) {
	hosts := make([]string, 0, len(specs))
	port := -1
	for _, spec := range specs {
		host, target, err := splitListenTarget(spec)
		if err != nil {
			return nil, -1, err
		}
		if host == "" {
			return nil, -1, fmt.Errorf("invalid listen %q", spec)
		}
		if target < 0 {
			return nil, -1, fmt.Errorf("listen %q needs a port, e.g. %s:8443", spec, spec)
		}
		if port >= 0 && port != target {
			return nil, -1, fmt.Errorf("--listen ports must agree (got %d and %d)", port, target)
		}
		port = target
		hosts = append(hosts, host)
	}
	return hosts, port, nil
}

// originPort returns the browser-facing port the origins agree on, falling back
// to the scheme default (443/80) when an origin omits it. It reports false when
// no origin is configured.
func originPort(origins []string) (int, bool, error) {
	if len(origins) == 0 {
		return 0, false, nil
	}
	port := 0
	for _, origin := range origins {
		parsed, err := url.Parse(origin)
		if err != nil || parsed.Host == "" {
			return 0, false, fmt.Errorf("invalid origin %q", origin)
		}
		current := 80
		if parsed.Scheme == "https" {
			current = 443
		}
		if text := parsed.Port(); text != "" {
			current, err = strconv.Atoi(text)
			if err != nil {
				return 0, false, fmt.Errorf("invalid origin port %q", text)
			}
		}
		if port != 0 && port != current {
			return 0, false, fmt.Errorf("origins must share one port when --port is not set (got %d and %d)", port, current)
		}
		port = current
	}
	return port, true, nil
}

func Usage(program string) string {
	// Never print the path the binary happens to live at.
	name := filepath.Base(program)
	if name == "." || name == string(filepath.Separator) {
		name = "bcwebmux-server"
	}
	return fmt.Sprintf("%s - remote terminal server for browsers\n"+
		"\n"+
		"USAGE:\n"+
		"  %s [OPTIONS]\n"+
		"  %s auth <COMMAND> [OPTIONS]\n"+
		"\n"+
		"OPTIONS:\n"+
		"  --origin URL                 browser-facing origin, scheme://host[:port];\n"+
		"                               repeatable (also binds that host); required\n"+
		"                               for non-loopback unless --allow-any-origin\n"+
		"  --allow-any-origin[=false]    disable WebSocket and API Origin checks\n"+
		"                               (default: false); requires --auth=false\n"+
		"                               UNSAFE except behind an authenticated forwarder\n"+
		"  --listen TARGET              bind address override: HOST:PORT, IP:PORT,\n"+
		"                               or CIDR:PORT; repeatable, one shared port\n"+
		"  --config FILE                TOML config file (default: XDG/HOME discovery)\n"+
		"  --web-root DIR               web assets directory\n"+
		"  --session-socket FILE        session daemon Unix socket\n"+
		"  --tls-cert FILE              TLS certificate\n"+
		"  --tls-key FILE               TLS key\n"+
		"  --http3                      serve HTTPS over HTTP/3 too (requires TLS)\n"+
		"  --auth[=false]               require a sign-in with an enrolled factor\n"+
		"                               (default: true)\n"+
		"  --auth-file FILE             authentication state file\n"+
		"                               (default: $XDG_STATE_HOME/bcwebmux/auth.json)\n"+
		"  --metadata-file FILE         session metadata state file\n"+
		"                               (default: $XDG_STATE_HOME/bcwebmux/metadata.json)\n"+
		"  --auth-session-ttl DURATION  browser login lifetime (default: 168h)\n"+
		"  --auth-session-max-age DURATION\n"+
		"                               absolute login lifetime across renewals\n"+
		"                               (default: 720h)\n"+
		"  --trusted-proxy IP|CIDR      proxy address whose forwarded client IP keys\n"+
		"                               auth rate limiters (repeatable)\n"+
		"  --hsts-host HOST             hostname, *.domain suffix, or * to send HSTS\n"+
		"                               for on HTTPS responses (off by default;\n"+
		"                               repeatable)\n"+
		"  Session options such as --shell and --max-sessions belong to\n"+
		"  bcwebmux-sessiond, not the web frontend.\n"+
		"  --file-service-url URL        local file service for file:// links, with\n"+
		"                               {host} and {path} tokens\n"+
		"  --file-service-prefix PATH    local path prefix that service serves\n"+
		"\n"+
		"COMMANDS (each also accepts the options above):\n"+
		"  auth totp [--rotate] [--no-qr] [--account LABEL]\n"+
		"      enroll the authenticator app (baseline factor)\n"+
		"  auth list\n"+
		"      list enrolled factors\n"+
		"  auth remove [--totp | --id ID | --all]\n"+
		"      remove an enrolled factor\n"+
		"  auth unlock\n"+
		"      clear active authentication rate limiters on the running server\n",
		name, name, name)
}

// defaultAuthFile is the per-user authentication state file, following the
// XDG state directory so a restore or backup can treat it as machine state.
func defaultAuthFile() string {
	base := os.Getenv("XDG_STATE_HOME")
	if !filepath.IsAbs(base) {
		if home, err := os.UserHomeDir(); err == nil && filepath.IsAbs(home) {
			base = filepath.Join(home, ".local", "state")
		} else {
			return ""
		}
	}
	return filepath.Join(base, "bcwebmux", "auth.json")
}

func parseTrustedProxies(specs []string) ([]netip.Prefix, error) {
	prefixes := make([]netip.Prefix, 0, len(specs))
	for _, spec := range specs {
		trimmed := strings.TrimSpace(spec)
		if trimmed == "" {
			return nil, errors.New("trusted-proxy must not be empty")
		}
		if strings.Contains(trimmed, "/") {
			prefix, err := netip.ParsePrefix(trimmed)
			if err != nil {
				return nil, fmt.Errorf("invalid trusted-proxy %q: %w", spec, err)
			}
			prefixes = append(prefixes, prefix.Masked())
			continue
		}
		addr, err := netip.ParseAddr(trimmed)
		if err != nil || addr.Zone() != "" {
			return nil, fmt.Errorf("invalid trusted-proxy %q", spec)
		}
		unmapped := addr.Unmap()
		prefixes = append(prefixes, netip.PrefixFrom(unmapped, unmapped.BitLen()))
	}
	return prefixes, nil
}

type hostMatcher struct {
	all      bool
	exact    map[string]bool
	suffixes []string
}

func parseHSTSHosts(specs []string) (hostMatcher, error) {
	var matcher hostMatcher
	for _, spec := range specs {
		trimmed := strings.TrimSpace(spec)
		if trimmed == "" {
			return hostMatcher{}, errors.New("hsts-host must not be empty")
		}
		if trimmed == "*" {
			matcher.all = true
			continue
		}
		if strings.HasPrefix(trimmed, "*.") {
			suffix := trimmed[2:]
			if err := ValidateHost(suffix); err != nil || net.ParseIP(suffix) != nil {
				return hostMatcher{}, fmt.Errorf("invalid hsts-host %q", spec)
			}
			matcher.suffixes = append(matcher.suffixes, "."+strings.ToLower(suffix))
			continue
		}
		if err := ValidateHost(trimmed); err != nil {
			return hostMatcher{}, fmt.Errorf("invalid hsts-host %q: %w", spec, err)
		}
		key := strings.ToLower(trimmed)
		if ip := net.ParseIP(trimmed); ip != nil {
			key = ip.String()
		}
		if matcher.exact == nil {
			matcher.exact = make(map[string]bool)
		}
		matcher.exact[key] = true
	}
	return matcher, nil
}

func (m hostMatcher) matches(host string) bool {
	if m.all {
		return true
	}
	if host == "" {
		return false
	}
	if ip := net.ParseIP(host); ip != nil {
		host = ip.String()
	}
	if m.exact[host] {
		return true
	}
	for _, suffix := range m.suffixes {
		if len(host) > len(suffix) && strings.HasSuffix(host, suffix) {
			return true
		}
	}
	return false
}

func defaultMetadataFile() string {
	base := os.Getenv("XDG_STATE_HOME")
	if !filepath.IsAbs(base) {
		if home, err := os.UserHomeDir(); err == nil && filepath.IsAbs(home) {
			base = filepath.Join(home, ".local", "state")
		} else {
			return ""
		}
	}
	return filepath.Join(base, "bcwebmux", "metadata.json")
}
