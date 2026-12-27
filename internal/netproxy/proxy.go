package netproxy

import (
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

const (
	// ModeSystem follows the OS proxy settings and falls back to proxy
	// environment variables when none is active.
	ModeSystem = "system"
	// ModeCustom routes all non-loopback traffic through a user-chosen proxy.
	ModeCustom = "custom"
	// ModeDirect connects directly without using any proxy.
	ModeDirect = "direct"
)

// Config is the user's proxy preference.
type Config struct {
	Mode string
	URL  string
}

var (
	mu          sync.RWMutex
	activeMode  = ModeSystem
	customURL   *url.URL
	installOnce sync.Once

	sysMu         sync.Mutex
	sysCache      SystemProxy
	sysCachedAt   time.Time
	sysCacheTTL   = 2 * time.Second
	sysProxyRead  = readSystemProxy
)

// Install attaches ProxyFunc to http.DefaultTransport so every Go HTTP client
// using the default transport honors the configured proxy.
func Install() {
	installOnce.Do(func() {
		if tr, ok := http.DefaultTransport.(*http.Transport); ok {
			tr.Proxy = ProxyFunc
		}
	})
}

// Configure applies cfg to the global proxy state and closes idle connections
// on http.DefaultTransport so subsequent requests pick up the change at once.
func Configure(cfg Config) error {
	Install()
	mode := normalizeMode(cfg.Mode)
	var parsed *url.URL
	var parseErr error
	if mode == ModeCustom && strings.TrimSpace(cfg.URL) != "" {
		parsed, parseErr = ParseURL(cfg.URL)
	}

	mu.Lock()
	activeMode = mode
	customURL = parsed
	mu.Unlock()

	if tr, ok := http.DefaultTransport.(*http.Transport); ok {
		tr.CloseIdleConnections()
	}
	return parseErr
}

func normalizeMode(mode string) string {
	switch strings.ToLower(strings.TrimSpace(mode)) {
	case ModeCustom:
		return ModeCustom
	case ModeDirect:
		return ModeDirect
	default:
		return ModeSystem
	}
}

func currentSystemProxy() SystemProxy {
	sysMu.Lock()
	defer sysMu.Unlock()
	if time.Since(sysCachedAt) < sysCacheTTL {
		return sysCache
	}
	sysCache = sysProxyRead()
	sysCachedAt = time.Now()
	return sysCache
}

// ResetSystemCache drops the cached OS proxy reading (used in tests and when
// the user opens or refreshes network settings).
func ResetSystemCache() {
	sysMu.Lock()
	sysCachedAt = time.Time{}
	sysMu.Unlock()
}

// DetectedSummary returns a human-readable summary of the active OS proxy,
// or "" when no system proxy is enabled.
func DetectedSummary() string {
	ResetSystemCache()
	return currentSystemProxy().Summary()
}

// ProxyFunc resolves the proxy URL for req according to the active Config.
// Loopback hosts always bypass the proxy so local plugin helpers (such as
// ffmpeg or OAuth redirect listeners) keep working.
func ProxyFunc(req *http.Request) (*url.URL, error) {
	if req == nil || req.URL == nil {
		return nil, nil
	}
	host := req.URL.Hostname()
	if isLoopback(host) {
		return nil, nil
	}

	mu.RLock()
	mode := activeMode
	custom := customURL
	mu.RUnlock()

	switch mode {
	case ModeDirect:
		return nil, nil
	case ModeCustom:
		return custom, nil
	default:
		if sp := currentSystemProxy(); sp.Active() {
			if matchesBypass(host, sp.Bypass) {
				return nil, nil
			}
			target := selectSystemProxy(sp, req.URL.Scheme)
			if target == "" {
				return nil, nil
			}
			return url.Parse(target)
		}
		return http.ProxyFromEnvironment(req)
	}
}

func selectSystemProxy(sp SystemProxy, scheme string) string {
	switch strings.ToLower(scheme) {
	case "https", "wss":
		if sp.HTTPS != "" {
			return sp.HTTPS
		}
		if sp.SOCKS != "" {
			return sp.SOCKS
		}
		return sp.HTTP
	default:
		if sp.HTTP != "" {
			return sp.HTTP
		}
		if sp.SOCKS != "" {
			return sp.SOCKS
		}
		return sp.HTTPS
	}
}

// ApplyEnv returns a copy of environ with HTTP_PROXY, HTTPS_PROXY, ALL_PROXY,
// and NO_PROXY (both upper and lower case) updated to reflect the active proxy
// configuration, so spawned helpers (yt-dlp, ffmpeg, node) follow it too.
func ApplyEnv(environ []string) []string {
	mu.RLock()
	mode := activeMode
	custom := customURL
	mu.RUnlock()

	out := make([]string, 0, len(environ)+8)
	var existingProxy bool
	var keptProxy []string
	for _, kv := range environ {
		k, _, _ := strings.Cut(kv, "=")
		switch strings.ToUpper(k) {
		case "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY":
			existingProxy = true
			keptProxy = append(keptProxy, kv)
		case "NO_PROXY":
			keptProxy = append(keptProxy, kv)
		default:
			out = append(out, kv)
		}
	}

	switch mode {
	case ModeDirect:
		out = append(out, "NO_PROXY=*", "no_proxy=*")
		return out
	case ModeCustom:
		if custom == nil {
			return out
		}
		u := custom.String()
		const noProxy = "localhost,127.0.0.1,::1"
		return append(out,
			"HTTP_PROXY="+u, "http_proxy="+u,
			"HTTPS_PROXY="+u, "https_proxy="+u,
			"ALL_PROXY="+u, "all_proxy="+u,
			"NO_PROXY="+noProxy, "no_proxy="+noProxy,
		)
	default:
		if sp := currentSystemProxy(); sp.Active() {
			httpProxy := firstNonEmpty(sp.HTTP, sp.HTTPS, sp.SOCKS)
			httpsProxy := firstNonEmpty(sp.HTTPS, sp.HTTP, sp.SOCKS)
			allProxy := firstNonEmpty(sp.SOCKS, sp.HTTPS, sp.HTTP)
			if httpProxy != "" {
				out = append(out, "HTTP_PROXY="+httpProxy, "http_proxy="+httpProxy)
			}
			if httpsProxy != "" {
				out = append(out, "HTTPS_PROXY="+httpsProxy, "https_proxy="+httpsProxy)
			}
			if allProxy != "" {
				out = append(out, "ALL_PROXY="+allProxy, "all_proxy="+allProxy)
			}
			noProxy := buildNoProxy(sp.Bypass)
			out = append(out, "NO_PROXY="+noProxy, "no_proxy="+noProxy)
			return out
		}
		if existingProxy {
			out = append(out, keptProxy...)
		}
		return out
	}
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if v != "" {
			return v
		}
	}
	return ""
}

func buildNoProxy(bypass []string) string {
	seen := map[string]bool{
		"localhost": true,
		"127.0.0.1": true,
		"::1":       true,
	}
	parts := []string{"localhost", "127.0.0.1", "::1"}
	for _, entry := range bypass {
		e := strings.TrimSpace(entry)
		if e == "" || strings.EqualFold(e, "<local>") {
			continue
		}
		lower := strings.ToLower(e)
		if seen[lower] {
			continue
		}
		seen[lower] = true
		parts = append(parts, e)
	}
	return strings.Join(parts, ",")
}
