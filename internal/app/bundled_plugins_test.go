package app

import (
	"testing"

	"mygo-music/internal/music"
	"mygo-music/internal/plugin"
)

// Bundled plugins unpack into a fresh plugins directory and load with their expected playback modes.
func TestUnpackBundledPlugins(t *testing.T) {
	dir := t.TempDir()
	unpackBundledPlugins(dir)
	ps := plugin.Discover(dir, t.TempDir())
	defer func() {
		for _, p := range ps {
			p.Close()
		}
	}()
	byID := map[string]*plugin.Plugin{}
	for _, p := range ps {
		byID[p.Info().ID] = p
	}
	yt, ok := byID["youtube-music"]
	if !ok || yt.Info().Playback != music.PlaybackStream {
		t.Fatalf("youtube-music missing or wrong playback: %v", yt)
	}
	ne, ok := byID["netease-lyrics"]
	if !ok || ne.Info().Playback != music.PlaybackNone || !ne.Can("lyricsFor") {
		t.Fatalf("netease-lyrics missing or wrong capabilities: %v", ne)
	}
}
