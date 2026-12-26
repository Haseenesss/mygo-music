package history

import (
	"testing"
	"time"

	"mygo-music/internal/music"
)

// Playback tracking records active listening time across pauses, ignores brief skips, and splits RepeatOne loops.
func TestStoreTrackLifecycle(t *testing.T) {
	s := New(t.TempDir())
	clock := time.Date(2026, 12, 26, 22, 0, 0, 0, time.FixedZone("JST", 9*3600))
	s.now = func() time.Time { return clock }

	shortSkip := &music.Track{
		ID:       "skip1",
		Source:   "youtube-music",
		Name:     "Accidental Click",
		Artists:  []music.Artist{{Name: "Someone"}},
		Duration: 180000,
	}
	songA := &music.Track{
		ID:       "a1",
		Source:   "youtube-music",
		Name:     "Lemon",
		Artists:  []music.Artist{{Name: "米津玄師"}},
		Album:    music.Album{Name: "STRAY SHEEP"},
		Duration: 255000,
	}

	// Brief 4-second listen should be ignored.
	s.Sync(shortSkip, true)
	clock = clock.Add(4 * time.Second)
	s.Sync(songA, true)

	// Listen 20s, pause 60s, listen 30s -> total 50s (not completed).
	clock = clock.Add(20 * time.Second)
	s.Sync(songA, false)
	clock = clock.Add(60 * time.Second)
	s.Sync(songA, true)
	clock = clock.Add(30 * time.Second)
	s.Close()

	// Simulate two RepeatOne loops of songA.
	clock = clock.Add(time.Minute)
	s.Sync(songA, true)
	clock = clock.Add(255 * time.Second)
	s.MarkEnded(*songA)
	s.Sync(songA, true)
	clock = clock.Add(255 * time.Second)
	s.MarkEnded(*songA)

	entries, total, err := s.Query(QueryOptions{})
	if err != nil {
		t.Fatalf("Query: %v", err)
	}
	if total != 3 || len(entries) != 3 {
		t.Fatalf("got %d entries (total %d), want 3", len(entries), total)
	}
	// Newest first: entries[2] is the paused 50s play; entries[0..1] are completed loops.
	if entries[2].ListenedMs != 50000 || entries[2].Completed {
		t.Fatalf("first play = %+v, want 50000ms completed=false", entries[2])
	}
	if !entries[0].Completed || !entries[1].Completed {
		t.Fatalf("repeat loops should be completed: %+v %+v", entries[0], entries[1])
	}
}

// Query filters by date range, source, and text, and Stats aggregates top tracks, artists, hours, and months.
func TestQueryAndStats(t *testing.T) {
	s := New(t.TempDir())
	jst := time.FixedZone("JST", 9*3600)
	entries := []Entry{
		{
			PlayedAt:   time.Date(2026, 11, 10, 23, 30, 0, 0, jst),
			FinishedAt: time.Date(2026, 11, 10, 23, 34, 0, 0, jst),
			Source:     "youtube-music",
			TrackID:    "t1",
			Name:       "Haruhikage",
			Artists:    []string{"MyGO!!!!!"},
			Album:      "Meisekiha",
			DurationMs: 240000,
			ListenedMs: 240000,
			Completed:  true,
		},
		{
			PlayedAt:   time.Date(2026, 12, 26, 10, 0, 0, 0, jst),
			FinishedAt: time.Date(2026, 12, 26, 10, 4, 0, 0, jst),
			Source:     "youtube-music",
			TrackID:    "t1",
			Name:       "Haruhikage",
			Artists:    []string{"MyGO!!!!!"},
			Album:      "Meisekiha",
			DurationMs: 240000,
			ListenedMs: 240000,
			Completed:  true,
		},
		{
			PlayedAt:   time.Date(2026, 12, 26, 10, 10, 0, 0, jst),
			FinishedAt: time.Date(2026, 12, 26, 10, 12, 0, 0, jst),
			Source:     "local",
			TrackID:    "l1",
			Name:       "Silhouette",
			Artists:    []string{"KANA-BOON"},
			DurationMs: 240000,
			ListenedMs: 120000,
			Completed:  false,
		},
	}
	for _, e := range entries {
		if err := s.Append(e); err != nil {
			t.Fatalf("Append: %v", err)
		}
	}

	got, total, err := s.Query(QueryOptions{
		From:  time.Date(2026, 12, 1, 0, 0, 0, 0, jst),
		Query: "mygo",
	})
	if err != nil {
		t.Fatalf("Query: %v", err)
	}
	if total != 1 || len(got) != 1 || got[0].TrackID != "t1" {
		t.Fatalf("filtered query = %+v (total %d), want 1 entry t1", got, total)
	}

	st, err := s.Stats(StatsOptions{Top: 5})
	if err != nil {
		t.Fatalf("Stats: %v", err)
	}
	if st.TotalPlays != 3 || st.CompletedPlays != 2 || st.TotalListenedMs != 600000 {
		t.Fatalf("unexpected totals: %+v", st)
	}
	if st.UniqueTracks != 2 || st.UniqueArtists != 2 {
		t.Fatalf("unexpected uniques: tracks=%d artists=%d", st.UniqueTracks, st.UniqueArtists)
	}
	if len(st.TopTracks) != 2 || st.TopTracks[0].Name != "Haruhikage" || st.TopTracks[0].Plays != 2 {
		t.Fatalf("unexpected TopTracks: %+v", st.TopTracks)
	}
	if st.ByHour[23] != 1 || st.ByHour[10] != 2 {
		t.Fatalf("unexpected ByHour: 23=%d 10=%d", st.ByHour[23], st.ByHour[10])
	}
	if len(st.ByMonth) != 2 || st.ByMonth[0].Period != "2026-11" || st.ByMonth[1].Period != "2026-12" {
		t.Fatalf("unexpected ByMonth: %+v", st.ByMonth)
	}
}
