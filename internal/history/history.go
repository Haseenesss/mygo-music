// Package history records cross-source playback history to an append-only
// JSONL file and provides filtering and listening-stats aggregation for MCP
// agents and future reports.
package history

import (
	"bufio"
	"encoding/json"
	"log"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"mygo-music/internal/music"
)

const (
	// minListened is the minimum active playback duration required to record a
	// track, filtering out accidental skips.
	minListened = 10 * time.Second
	// minRatio allows short tracks (<20s) to be recorded when at least half of
	// the track was listened to.
	minRatio = 0.5
	// completedRatio marks a track as completed when at least 80% was heard.
	completedRatio = 0.8
)

// Entry is a single recorded play of a track from any source.
type Entry struct {
	PlayedAt   time.Time `json:"playedAt"`
	FinishedAt time.Time `json:"finishedAt"`
	Source     string    `json:"source"`
	TrackID    string    `json:"trackId"`
	Name       string    `json:"name"`
	Artists    []string  `json:"artists,omitempty"`
	Album      string    `json:"album,omitempty"`
	DurationMs int64     `json:"durationMs,omitempty"`
	ListenedMs int64     `json:"listenedMs"`
	Completed  bool      `json:"completed"`
}

// QueryOptions filters stored playback history.
type QueryOptions struct {
	From          time.Time
	To            time.Time
	Source        string
	Query         string
	CompletedOnly bool
	Offset        int
	Limit         int
}

// StatsOptions scopes listening statistics aggregation.
type StatsOptions struct {
	From   time.Time
	To     time.Time
	Source string
	Top    int
}

// RankedTrack summarizes listens for a single song.
type RankedTrack struct {
	Source     string   `json:"source"`
	TrackID    string   `json:"trackId"`
	Name       string   `json:"name"`
	Artists    []string `json:"artists,omitempty"`
	Album      string   `json:"album,omitempty"`
	Plays      int      `json:"plays"`
	ListenedMs int64    `json:"listenedMs"`
}

// RankedArtist summarizes listens for an artist.
type RankedArtist struct {
	Name       string `json:"name"`
	Plays      int    `json:"plays"`
	ListenedMs int64  `json:"listenedMs"`
}

// PeriodStat summarizes listens in a calendar month (YYYY-MM).
type PeriodStat struct {
	Period     string `json:"period"`
	Plays      int    `json:"plays"`
	ListenedMs int64  `json:"listenedMs"`
}

// SourceStat summarizes listens for a music source.
type SourceStat struct {
	Source     string `json:"source"`
	Plays      int    `json:"plays"`
	ListenedMs int64  `json:"listenedMs"`
}

// Stats is an aggregated summary of playback history over a period.
type Stats struct {
	TotalPlays      int            `json:"totalPlays"`
	CompletedPlays  int            `json:"completedPlays"`
	TotalListenedMs int64          `json:"totalListenedMs"`
	UniqueTracks    int            `json:"uniqueTracks"`
	UniqueArtists   int            `json:"uniqueArtists"`
	FirstPlay       *time.Time     `json:"firstPlay,omitempty"`
	LastPlay        *time.Time     `json:"lastPlay,omitempty"`
	TopTracks       []RankedTrack  `json:"topTracks,omitempty"`
	TopArtists      []RankedArtist `json:"topArtists,omitempty"`
	ByHour          [24]int        `json:"byHour"`
	ByMonth         []PeriodStat   `json:"byMonth,omitempty"`
	BySource        []SourceStat   `json:"bySource,omitempty"`
	DataPath        string         `json:"dataPath"`
}

type activePlay struct {
	track     music.Track
	startedAt time.Time
	resumedAt time.Time
	listened  time.Duration
	playing   bool
}

// Store tracks active playback and appends completed plays to plays.jsonl.
type Store struct {
	mu     sync.Mutex
	path   string
	now    func() time.Time
	active *activePlay
}

// New creates a playback history store under dir (storing plays.jsonl).
func New(dir string) *Store {
	return &Store{
		path: filepath.Join(dir, "plays.jsonl"),
		now:  time.Now,
	}
}

// Path returns the JSONL file path where history entries are stored.
func (s *Store) Path() string { return s.path }

// Sync updates the active track and playback state. Call it whenever the
// player's current track or playing/paused state changes.
func (s *Store) Sync(track *music.Track, playing bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()

	if track == nil {
		s.flushLocked(now, false)
		return
	}

	if s.active != nil && (s.active.track.Source != track.Source || s.active.track.ID != track.ID) {
		s.flushLocked(now, false)
	}

	if s.active == nil {
		if !playing {
			return
		}
		s.active = &activePlay{
			track:     *track,
			startedAt: now,
			resumedAt: now,
			playing:   true,
		}
		return
	}

	// Keep metadata fresh in case the track's details loaded after play began.
	s.active.track = *track
	if playing && !s.active.playing {
		s.active.resumedAt = now
		s.active.playing = true
	} else if !playing && s.active.playing {
		if d := now.Sub(s.active.resumedAt); d > 0 {
			s.active.listened += d
		}
		s.active.playing = false
	}
}

// MarkEnded records a natural completion of track (including each loop of
// RepeatOne) and resets active tracking for the next play.
func (s *Store) MarkEnded(track music.Track) {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()
	if s.active == nil || s.active.track.Source != track.Source || s.active.track.ID != track.ID {
		return
	}
	s.active.track = track
	s.flushLocked(now, true)
}

// Close flushes any in-progress play before the app exits.
func (s *Store) Close() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.flushLocked(s.now(), false)
}

func (s *Store) flushLocked(now time.Time, naturalEnd bool) {
	if s.active == nil {
		return
	}
	cur := s.active
	s.active = nil

	listened := cur.listened
	if cur.playing {
		if d := now.Sub(cur.resumedAt); d > 0 {
			listened += d
		}
	}
	dur := time.Duration(cur.track.Duration) * time.Millisecond
	if dur > 0 && listened > dur {
		listened = dur
	}

	qualifies := listened >= minListened || (dur > 0 && float64(listened) >= float64(dur)*minRatio)
	if !qualifies && !naturalEnd {
		return
	}
	if listened <= 0 {
		return
	}

	completed := naturalEnd || (dur > 0 && float64(listened) >= float64(dur)*completedRatio)
	artists := make([]string, 0, len(cur.track.Artists))
	for _, a := range cur.track.Artists {
		if name := strings.TrimSpace(a.Name); name != "" {
			artists = append(artists, name)
		}
	}
	entry := Entry{
		PlayedAt:   cur.startedAt,
		FinishedAt: now,
		Source:     cur.track.Source,
		TrackID:    cur.track.ID,
		Name:       cur.track.Name,
		Artists:    artists,
		Album:      cur.track.Album.Name,
		DurationMs: cur.track.Duration,
		ListenedMs: listened.Milliseconds(),
		Completed:  completed,
	}
	if err := s.appendLocked(entry); err != nil {
		log.Printf("history: %v", err)
	}
}

func (s *Store) appendLocked(e Entry) error {
	if err := os.MkdirAll(filepath.Dir(s.path), 0o755); err != nil {
		return err
	}
	f, err := os.OpenFile(s.path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	defer f.Close()
	b, err := json.Marshal(e)
	if err != nil {
		return err
	}
	_, err = f.Write(append(b, '\n'))
	return err
}

// Append writes an entry directly to the store (useful for tests or imports).
func (s *Store) Append(e Entry) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.appendLocked(e)
}

func (s *Store) readAll() ([]Entry, error) {
	// Held across the read, so it never sees a write half done.
	s.mu.Lock()
	defer s.mu.Unlock()

	f, err := os.Open(s.path)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, err
	}
	defer f.Close()

	var entries []Entry
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 0, 64*1024), 1024*1024)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" {
			continue
		}
		var e Entry
		if err := json.Unmarshal([]byte(line), &e); err != nil {
			continue
		}
		entries = append(entries, e)
	}
	return entries, sc.Err()
}

// Query returns matching entries ordered newest-first, plus the total match count.
func (s *Store) Query(opts QueryOptions) ([]Entry, int, error) {
	all, err := s.readAll()
	if err != nil {
		return nil, 0, err
	}
	q := strings.ToLower(strings.TrimSpace(opts.Query))
	src := strings.TrimSpace(opts.Source)

	var matched []Entry
	for i := len(all) - 1; i >= 0; i-- {
		e := all[i]
		if !opts.From.IsZero() && e.PlayedAt.Before(opts.From) {
			continue
		}
		if !opts.To.IsZero() && !e.PlayedAt.Before(opts.To) {
			continue
		}
		if src != "" && e.Source != src {
			continue
		}
		if opts.CompletedOnly && !e.Completed {
			continue
		}
		if q != "" && !matchesQuery(e, q) {
			continue
		}
		matched = append(matched, e)
	}

	total := len(matched)
	offset := max(opts.Offset, 0)
	if offset >= total {
		return nil, total, nil
	}
	limit := opts.Limit
	if limit <= 0 {
		limit = 50
	}
	if limit > 500 {
		limit = 500
	}
	end := min(offset+limit, total)
	return matched[offset:end], total, nil
}

func matchesQuery(e Entry, q string) bool {
	if strings.Contains(strings.ToLower(e.Name), q) {
		return true
	}
	if strings.Contains(strings.ToLower(e.Album), q) {
		return true
	}
	for _, a := range e.Artists {
		if strings.Contains(strings.ToLower(a), q) {
			return true
		}
	}
	return false
}

// Stats aggregates listening statistics over entries matching opts.
func (s *Store) Stats(opts StatsOptions) (*Stats, error) {
	all, err := s.readAll()
	if err != nil {
		return nil, err
	}
	src := strings.TrimSpace(opts.Source)
	topN := opts.Top
	if topN <= 0 {
		topN = 10
	}
	if topN > 50 {
		topN = 50
	}

	st := &Stats{DataPath: s.path}
	tracks := map[string]*RankedTrack{}
	artists := map[string]*RankedArtist{}
	months := map[string]*PeriodStat{}
	sources := map[string]*SourceStat{}

	for _, e := range all {
		if !opts.From.IsZero() && e.PlayedAt.Before(opts.From) {
			continue
		}
		if !opts.To.IsZero() && !e.PlayedAt.Before(opts.To) {
			continue
		}
		if src != "" && e.Source != src {
			continue
		}

		st.TotalPlays++
		if e.Completed {
			st.CompletedPlays++
		}
		st.TotalListenedMs += e.ListenedMs

		t := e.PlayedAt
		if st.FirstPlay == nil || t.Before(*st.FirstPlay) {
			cp := t
			st.FirstPlay = &cp
		}
		if st.LastPlay == nil || t.After(*st.LastPlay) {
			cp := t
			st.LastPlay = &cp
		}
		st.ByHour[t.Hour()]++

		ym := t.Format("2006-01")
		ms := months[ym]
		if ms == nil {
			ms = &PeriodStat{Period: ym}
			months[ym] = ms
		}
		ms.Plays++
		ms.ListenedMs += e.ListenedMs

		ss := sources[e.Source]
		if ss == nil {
			ss = &SourceStat{Source: e.Source}
			sources[e.Source] = ss
		}
		ss.Plays++
		ss.ListenedMs += e.ListenedMs

		tkKey := e.Source + "\x00" + e.TrackID
		if e.TrackID == "" {
			tkKey = e.Source + "\x00" + strings.ToLower(e.Name)
		}
		rt := tracks[tkKey]
		if rt == nil {
			rt = &RankedTrack{
				Source:  e.Source,
				TrackID: e.TrackID,
				Name:    e.Name,
				Artists: e.Artists,
				Album:   e.Album,
			}
			tracks[tkKey] = rt
		}
		rt.Plays++
		rt.ListenedMs += e.ListenedMs

		for _, a := range e.Artists {
			key := strings.ToLower(strings.TrimSpace(a))
			if key == "" {
				continue
			}
			ra := artists[key]
			if ra == nil {
				ra = &RankedArtist{Name: a}
				artists[key] = ra
			}
			ra.Plays++
			ra.ListenedMs += e.ListenedMs
		}
	}

	st.UniqueTracks = len(tracks)
	st.UniqueArtists = len(artists)

	trackList := make([]RankedTrack, 0, len(tracks))
	for _, rt := range tracks {
		trackList = append(trackList, *rt)
	}
	sort.Slice(trackList, func(i, j int) bool {
		if trackList[i].Plays != trackList[j].Plays {
			return trackList[i].Plays > trackList[j].Plays
		}
		if trackList[i].ListenedMs != trackList[j].ListenedMs {
			return trackList[i].ListenedMs > trackList[j].ListenedMs
		}
		return trackList[i].Name < trackList[j].Name
	})
	if len(trackList) > topN {
		trackList = trackList[:topN]
	}
	st.TopTracks = trackList

	artistList := make([]RankedArtist, 0, len(artists))
	for _, ra := range artists {
		artistList = append(artistList, *ra)
	}
	sort.Slice(artistList, func(i, j int) bool {
		if artistList[i].Plays != artistList[j].Plays {
			return artistList[i].Plays > artistList[j].Plays
		}
		if artistList[i].ListenedMs != artistList[j].ListenedMs {
			return artistList[i].ListenedMs > artistList[j].ListenedMs
		}
		return artistList[i].Name < artistList[j].Name
	})
	if len(artistList) > topN {
		artistList = artistList[:topN]
	}
	st.TopArtists = artistList

	monthList := make([]PeriodStat, 0, len(months))
	for _, ms := range months {
		monthList = append(monthList, *ms)
	}
	sort.Slice(monthList, func(i, j int) bool { return monthList[i].Period < monthList[j].Period })
	st.ByMonth = monthList

	sourceList := make([]SourceStat, 0, len(sources))
	for _, ss := range sources {
		sourceList = append(sourceList, *ss)
	}
	sort.Slice(sourceList, func(i, j int) bool {
		if sourceList[i].Plays != sourceList[j].Plays {
			return sourceList[i].Plays > sourceList[j].Plays
		}
		return sourceList[i].Source < sourceList[j].Source
	})
	st.BySource = sourceList

	return st, nil
}
