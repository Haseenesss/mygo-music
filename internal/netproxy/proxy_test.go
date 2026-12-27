package netproxy

import (
	"net/http"
	"net/url"
	"slices"
	"testing"
)

// ParseURL accepts bare host:port, :port, http/https/socks5 URLs and rejects invalid input.
func TestParseURL(t *testing.T) {
	valid := []struct {
		in   string
		want string
	}{
		{"127.0.0.1:7890", "http://127.0.0.1:7890"},
		{":7890", "http://127.0.0.1:7890"},
		{"  http://127.0.0.1:7890  ", "http://127.0.0.1:7890"},
		{"https://proxy.example.com:8443", "https://proxy.example.com:8443"},
		{"socks5://127.0.0.1:1080", "socks5://127.0.0.1:1080"},
		{"socks5h://127.0.0.1:1080", "socks5h://127.0.0.1:1080"},
		{"http://user:pass@127.0.0.1:7890", "http://user:pass@127.0.0.1:7890"},
	}
	for _, tc := range valid {
		u, err := ParseURL(tc.in)
		if err != nil {
			t.Errorf("ParseURL(%q) unexpected error: %v", tc.in, err)
			continue
		}
		if got := u.String(); got != tc.want {
			t.Errorf("ParseURL(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}

	invalid := []string{
		"",
		"   ",
		"ftp://127.0.0.1:21",
		"http://",
		"127.0.0.1:99999",
		"127.0.0.1:abc",
		"http://bad host:7890",
	}
	for _, in := range invalid {
		if u, err := ParseURL(in); err == nil {
			t.Errorf("ParseURL(%q) = %v, want error", in, u)
		}
	}
}

// parseWindowsProxy handles both single-endpoint and per-protocol Windows registry formats.
func TestParseWindowsProxy(t *testing.T) {
	sp := parseWindowsProxy("127.0.0.1:7890", "localhost;127.*;192.168.*;<local>")
	if sp.HTTP != "http://127.0.0.1:7890" || sp.HTTPS != "http://127.0.0.1:7890" {
		t.Fatalf("single endpoint parsed as %+v", sp)
	}
	if !slices.Equal(sp.Bypass, []string{"localhost", "127.*", "192.168.*", "<local>"}) {
		t.Fatalf("unexpected bypass list: %v", sp.Bypass)
	}

	sp2 := parseWindowsProxy("http=127.0.0.1:7890;https=127.0.0.1:7891;socks=127.0.0.1:7892", "")
	if sp2.HTTP != "http://127.0.0.1:7890" || sp2.HTTPS != "http://127.0.0.1:7891" || sp2.SOCKS != "socks5://127.0.0.1:7892" {
		t.Fatalf("per-protocol parsed as %+v", sp2)
	}
}

// parseDarwinScutil extracts enabled HTTP, HTTPS, SOCKS proxies and ExceptionsList entries.
func TestParseDarwinScutil(t *testing.T) {
	sample := `<dictionary> {
  ExceptionsList : <array> {
    0 : *.local
    1 : 169.254/16
    2 : 127.0.0.1
  }
  HTTPEnable : 1
  HTTPPort : 7890
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 7890
  HTTPSProxy : 127.0.0.1
  SOCKSEnable : 1
  SOCKSPort : 7891
  SOCKSProxy : 127.0.0.1
}`
	sp := parseDarwinScutil(sample)
	if sp.HTTP != "http://127.0.0.1:7890" || sp.HTTPS != "http://127.0.0.1:7890" || sp.SOCKS != "socks5://127.0.0.1:7891" {
		t.Fatalf("scutil parsed as %+v", sp)
	}
	if !slices.Equal(sp.Bypass, []string{"*.local", "169.254/16", "127.0.0.1"}) {
		t.Fatalf("unexpected bypass list: %v", sp.Bypass)
	}
}

// matchesBypass always skips loopback and matches wildcards, CIDRs and <local>.
func TestMatchesBypass(t *testing.T) {
	patterns := []string{"*.local", "192.168.*", "169.254/16", "<local>", "internal.example.com"}
	for _, host := range []string{"localhost", "127.0.0.1", "::1", "mybox.local", "192.168.1.10", "169.254.10.2", "intranet", "internal.example.com"} {
		if !matchesBypass(host, patterns) {
			t.Errorf("matchesBypass(%q) = false, want true", host)
		}
	}
	for _, host := range []string{"music.youtube.com", "www.youtube.com", "8.8.8.8"} {
		if matchesBypass(host, patterns) {
			t.Errorf("matchesBypass(%q) = true, want false", host)
		}
	}
}

// ProxyFunc routes requests according to system, custom and direct modes while keeping loopback direct.
func TestProxyFuncModes(t *testing.T) {
	origRead := sysProxyRead
	defer func() {
		sysProxyRead = origRead
		ResetSystemCache()
		_ = Configure(Config{Mode: ModeSystem})
	}()

	sysProxyRead = func() SystemProxy {
		return SystemProxy{
			HTTP:   "http://127.0.0.1:7890",
			HTTPS:  "http://127.0.0.1:7890",
			SOCKS:  "socks5://127.0.0.1:7891",
			Bypass: []string{"*.local"},
		}
	}
	ResetSystemCache()

	ytReq := &http.Request{URL: &url.URL{Scheme: "https", Host: "music.youtube.com"}}
	localReq := &http.Request{URL: &url.URL{Scheme: "http", Host: "127.0.0.1:23456"}}
	bypassReq := &http.Request{URL: &url.URL{Scheme: "https", Host: "nas.local"}}

	if err := Configure(Config{Mode: ModeSystem}); err != nil {
		t.Fatal(err)
	}
	if u, err := ProxyFunc(ytReq); err != nil || u == nil || u.String() != "http://127.0.0.1:7890" {
		t.Fatalf("system mode ytReq = (%v, %v), want http://127.0.0.1:7890", u, err)
	}
	if u, err := ProxyFunc(localReq); err != nil || u != nil {
		t.Fatalf("system mode localReq = (%v, %v), want nil", u, err)
	}
	if u, err := ProxyFunc(bypassReq); err != nil || u != nil {
		t.Fatalf("system mode bypassReq = (%v, %v), want nil", u, err)
	}

	if err := Configure(Config{Mode: ModeCustom, URL: "socks5://127.0.0.1:10808"}); err != nil {
		t.Fatal(err)
	}
	if u, err := ProxyFunc(ytReq); err != nil || u == nil || u.String() != "socks5://127.0.0.1:10808" {
		t.Fatalf("custom mode ytReq = (%v, %v), want socks5://127.0.0.1:10808", u, err)
	}
	if u, err := ProxyFunc(localReq); err != nil || u != nil {
		t.Fatalf("custom mode localReq = (%v, %v), want nil", u, err)
	}

	if err := Configure(Config{Mode: ModeDirect}); err != nil {
		t.Fatal(err)
	}
	if u, err := ProxyFunc(ytReq); err != nil || u != nil {
		t.Fatalf("direct mode ytReq = (%v, %v), want nil", u, err)
	}
}

// ApplyEnv injects matching proxy variables for system and custom modes and disables them in direct mode.
func TestApplyEnvModes(t *testing.T) {
	origRead := sysProxyRead
	defer func() {
		sysProxyRead = origRead
		ResetSystemCache()
		_ = Configure(Config{Mode: ModeSystem})
	}()

	sysProxyRead = func() SystemProxy {
		return SystemProxy{
			HTTP:   "http://127.0.0.1:7890",
			HTTPS:  "http://127.0.0.1:7890",
			SOCKS:  "socks5://127.0.0.1:7891",
			Bypass: []string{"192.168.*", "<local>"},
		}
	}
	ResetSystemCache()

	base := []string{"PATH=/usr/bin", "HTTP_PROXY=http://old:1234", "https_proxy=http://old:1234"}

	_ = Configure(Config{Mode: ModeSystem})
	env := envMap(ApplyEnv(base))
	if env["HTTPS_PROXY"] != "http://127.0.0.1:7890" || env["ALL_PROXY"] != "socks5://127.0.0.1:7891" {
		t.Fatalf("system env = %v", env)
	}
	if env["NO_PROXY"] != "localhost,127.0.0.1,::1,192.168.*" {
		t.Fatalf("system NO_PROXY = %q", env["NO_PROXY"])
	}

	_ = Configure(Config{Mode: ModeCustom, URL: "127.0.0.1:9090"})
	env = envMap(ApplyEnv(base))
	if env["HTTP_PROXY"] != "http://127.0.0.1:9090" || env["HTTPS_PROXY"] != "http://127.0.0.1:9090" {
		t.Fatalf("custom env = %v", env)
	}

	_ = Configure(Config{Mode: ModeDirect})
	env = envMap(ApplyEnv(base))
	if env["HTTP_PROXY"] != "" || env["HTTPS_PROXY"] != "" || env["NO_PROXY"] != "*" {
		t.Fatalf("direct env = %v", env)
	}
}

func envMap(kv []string) map[string]string {
	m := make(map[string]string, len(kv))
	for _, s := range kv {
		for i := 0; i < len(s); i++ {
			if s[i] == '=' {
				m[s[:i]] = s[i+1:]
				break
			}
		}
	}
	return m
}
