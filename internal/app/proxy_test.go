package app

import (
	"net/http"
	"net/url"
	"testing"

	"github.com/egoist/mygo/ui"

	"mygo-music/internal/netproxy"
)

// Choosing Custom in Network settings and submitting a proxy address saves the normalized URL and routes requests through it.
func TestNetworkProxySettings(t *testing.T) {
	defer func() {
		_ = netproxy.Configure(netproxy.Config{Mode: netproxy.ModeSystem})
	}()

	a := newTestApp()
	a.settingsPage.Set("network")

	tester := ui.NewTester(func() { a.settingsView() }, 780, 640)
	defer tester.Close()
	tester.Click(T("Custom"))

	if a.settings.ProxyMode != netproxy.ModeCustom {
		t.Fatalf("ProxyMode = %q, want %q", a.settings.ProxyMode, netproxy.ModeCustom)
	}

	a.proxyText.Set("127.0.0.1:7890")
	tester.Click(T("Proxy Address"))
	tester.Key(0, ui.KeyEnter)

	if a.settings.ProxyURL != "http://127.0.0.1:7890" {
		t.Fatalf("ProxyURL = %q, want http://127.0.0.1:7890", a.settings.ProxyURL)
	}
	if a.proxyErr.Peek() != "" {
		t.Fatalf("unexpected proxyErr: %q", a.proxyErr.Peek())
	}

	req := &http.Request{URL: &url.URL{Scheme: "https", Host: "music.youtube.com"}}
	got, err := netproxy.ProxyFunc(req)
	if err != nil || got == nil || got.String() != "http://127.0.0.1:7890" {
		t.Fatalf("ProxyFunc(youtube) = (%v, %v), want http://127.0.0.1:7890", got, err)
	}

	// An invalid address shows an error and keeps the previously saved URL.
	a.proxyText.Set("ftp://127.0.0.1:21")
	tester.Click(T("Proxy Address"))
	tester.Key(0, ui.KeyEnter)

	if a.proxyErr.Peek() == "" {
		t.Fatal("expected validation error for ftp:// proxy address")
	}
	if a.settings.ProxyURL != "http://127.0.0.1:7890" {
		t.Fatalf("invalid input overwrote ProxyURL: %q", a.settings.ProxyURL)
	}

	// Switching to Off disables proxying.
	tester.Click(T("Off"))
	if a.settings.ProxyMode != netproxy.ModeDirect {
		t.Fatalf("ProxyMode = %q, want %q", a.settings.ProxyMode, netproxy.ModeDirect)
	}
	if got, err := netproxy.ProxyFunc(req); err != nil || got != nil {
		t.Fatalf("ProxyFunc in Off mode = (%v, %v), want nil", got, err)
	}
}
