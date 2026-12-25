package app

import (
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"

	"mygo-music/internal/i18n"
	"mygo-music/internal/music"
)

// Pages a source makes up itself: what its Home shows, and any other, opened
// from a link, a section's "see all" or an entry it adds to the sidebar. A page
// goes in rows of a list, built only as they scroll into view: a library's
// albums can be thousands.

// browseData is what the app has of a page, kept as it loads anew.
type browseData struct {
	page    *music.Browse
	at      time.Time // when page came
	loading bool
	err     string
}

// loadBrowse loads a page, unless it has, or again. One loaded longer than
// listsFresh ago is asked for anew, as it may change as the app plays, such
// as songs played lately, and shows as it was while it is.
func (a *app) loadBrowse(lib *library, page string, again bool) {
	if lib == nil {
		return
	}
	d := lib.browses[page]
	if d == nil {
		d = &browseData{}
		lib.browses[page] = d
		trimCache(lib.browses, 24, page)
	}
	if d.loading || d.page != nil && !again && time.Since(d.at) <= listsFresh {
		return
	}
	d.loading, d.err = true, ""
	bump(lib.pageRev)
	go func() {
		b, err := answered(lib.src.Browse(page))
		a.post(func() {
			d.loading = false
			if err != nil {
				d.err = a.problem(lib, err, T("Couldn't load this page"))
				bump(lib.pageRev)
				return
			}
			d.page, d.at = b, time.Now()
			bump(lib.pageRev)
		})
	}()
}

func (a *app) browsePage() {
	lib := a.library
	id := a.route.Peek().id
	ui.Dynamic(func() {
		lib.pageRev.Get()
		d := lib.browses[id]
		if d == nil || d.page == nil {
			if d != nil && !d.loading {
				a.centered(d.err, func() { a.loadBrowse(lib, id, true) })
				return
			}
			a.trackSkeleton(a.pageShimmer(), true, func() {})
			return
		}
		a.browseRows(d.page, id, func() { a.browseHeader(d.page) })
	})
}

// browseHeader heads a page the source made up: its title, and what it says
// of it, a line to each line. With a picture, it's of someone, and headed as
// an artist's page is.
func (a *app) browseHeader(page *music.Browse) {
	p := a.pal
	var lines []string
	for line := range strings.SplitSeq(page.Description, "\n") {
		if line = strings.TrimSpace(line); line != "" {
			lines = append(lines, line)
		}
	}
	about := func() {
		for i, line := range lines {
			t := ui.Text(line).Key(i).Style(style.FontSize(13), style.TextColor(p.muted), style.MaxLines(2), style.LineHeight(1.45))
			if i == 0 {
				t.Style(style.Margin(2, 0, 0, 0))
			}
		}
	}
	if page.ImageURL == "" {
		if len(lines) == 0 {
			if page.Title != "" {
				a.heading(page.Title, page.Subtitle)
			}
			return
		}
		ui.Column().Style(style.Gap(4), style.Margin(0, 0, 18, 0)).Children(func() {
			if page.Subtitle != "" {
				ui.Text(page.Subtitle).Style(style.FontSize(12), style.FontWeight(600), style.TextColor(p.muted), style.LetterSpacing(0.4))
			}
			ui.Text(page.Title).Style(style.FontSize(30), style.FontWeight(700), style.LetterSpacing(-0.6))
			about()
		})
		return
	}
	// As far below as an artist's sections are, as its first title keeps
	// none of its own.
	ui.Row().Style(style.Gap(28), style.Align(style.End), style.Margin(0, 0, 34, 0)).Children(func() {
		ui.Box().Style(style.Width(artistPhotoSize), style.Height(artistPhotoSize), style.Radius(artistPhotoSize/2), style.Shadow(style.BoxShadow{X: 0, Y: 18, Blur: 40, Spread: -10, Color: p.cardShade})).Children(func() {
			a.coverFill(page.ImageURL, 600, artistPhotoSize/2)
		})
		ui.Column().Style(style.Grow(1), style.Shrink(1), style.MinWidth(0), style.Gap(8)).Children(func() {
			if page.Subtitle != "" {
				ui.Text(page.Subtitle).Style(style.FontSize(12), style.FontWeight(600), style.TextColor(p.accent))
			}
			ui.Text(page.Title).Style(style.FontSize(30), style.FontWeight(800), style.LetterSpacing(-0.6), style.MaxLines(2), style.LineHeight(1.2))
			about()
		})
	})
}

// A browseRow is a row of a page: a section's title, or its tracks one to a
// row, or its cards so many to a row.
type browseRow struct {
	kind     rowKind
	section  int
	from, to int
}

type rowKind int

const (
	rowFeature rowKind = iota
	rowTitle
	rowTrack
	rowCards
	rowEmpty
)

// homeCards is how many cards a section of Home shows until the listener asks
// for all of it.
const homeCards = 8

// cardCount is how many cards a section has, of whatever kinds: they fill its
// rows one after another, so a few of one kind don't take a row of their own.
func cardCount(sec *music.Section) int {
	return len(sec.Albums) + len(sec.Artists) + len(sec.Playlists) + len(sec.Shows) + len(sec.Stations) + len(sec.Links)
}

// homeCapped reports whether a section of Home has more cards than it shows
// until the listener asks, with no page of its own to show them on.
func homeCapped(sec *music.Section, pageID string) bool {
	return pageID == "" && sec.MorePage == "" && cardCount(sec) > homeCards
}

// browseLayout lays out page in rows. The first section of Home, if tracks, is
// the card that leads it. A section of Home shows homeCards of its cards, but
// those open says to show all of.
func browseLayout(page *music.Browse, pageID string, cols int, open func(sec *music.Section) bool) []browseRow {
	var rows []browseRow
	for s := range page.Sections {
		sec := &page.Sections[s]
		if s == 0 && pageID == "" && len(sec.Tracks) > 0 {
			rows = append(rows, browseRow{rowFeature, s, 0, 0})
			if cardCount(sec) == 0 {
				continue
			}
		} else if sec.Title != "" || sec.MorePage != "" || homeCapped(sec, pageID) {
			rows = append(rows, browseRow{rowTitle, s, 0, 0})
		}
		// A section of songs with a few cards among them, as a mix in Listen
		// Again, has the cards under its title: after all its songs, they sat
		// apart from it, over the next section's title.
		n := cardCount(sec)
		if homeCapped(sec, pageID) && !open(sec) {
			n = homeCards
		}
		for from := 0; from < n; from += cols {
			rows = append(rows, browseRow{rowCards, s, from, min(from+cols, n)})
		}
		if s != 0 || pageID != "" {
			for i := range sec.Tracks {
				rows = append(rows, browseRow{rowTrack, s, i, i})
			}
		}
		if sec.Empty != "" && len(sec.Tracks)+cardCount(sec) == 0 {
			rows = append(rows, browseRow{rowEmpty, s, 0, 0})
		}
	}
	return rows
}

// homeSectionOpen reports whether the listener asked for all of a section of
// Home's cards.
func (a *app) homeSectionOpen(sec *music.Section) bool {
	return slices.Contains(a.homeOpen.Get(), sec.Title)
}

type browseListItem struct {
	header      bool
	row         browseRow
	cols        int
	featureNext bool
}

// browseRows shows a page under a header, which scrolls with it.
func (a *app) browseRows(page *music.Browse, pageID string, header func()) {
	c := ui.Current()
	top, bottom := a.insets()
	now := c.Now()
	items := ui.NewMemoFunc(func() []browseListItem {
		cols := a.columns(156)
		layout := browseLayout(page, pageID, cols, a.homeSectionOpen)
		out := make([]browseListItem, 0, len(layout)+1)
		out = append(out, browseListItem{header: true, cols: cols})
		for i, r := range layout {
			nextSame := i+1 < len(layout) && layout[i+1].section == r.section
			out = append(out, browseListItem{row: r, cols: cols, featureNext: nextSame})
		}
		return out
	}, nil)

	l := ui.List(items, func(it browseListItem) browseListItem { return it }, func(it browseListItem, _ ui.ListRow) {
		if it.header {
			ui.Column().Style(style.Padding(0, 12, 0, 12)).Children(header)
			return
		}
		r := it.row
		sec := &page.Sections[r.section]
		switch r.kind {
		case rowFeature:
			// What else its section has follows it untitled, as the card has
			// the title, so the card keeps it off as rows of cards keep apart.
			below := float32(0)
			if it.featureNext {
				below = cardRowGap
			}
			ui.Box().Style(style.Padding(0, 12, below, 12)).Children(func() { a.featureCard(sec, pageID, r.section, now) })
		case rowTitle:
			a.browseTitle(sec, r.section == 0, homeCapped(sec, pageID))
		case rowTrack:
			a.trackRow(sec.Tracks, r.from, true, "")
		case rowEmpty:
			ui.Column().Style(style.Margin(0, 12, cardRowGap, 12)).Children(func() { a.empty(sec.Empty) })
		default:
			a.cardRow(sec, r, it.cols)
		}
	}).Style(
		style.Grow(1),
		style.Padding(top+pageGap, pagePad-12, bottom+32, pagePad-12),
	)
	l.Key(a.route.Peek()).TrackScroll(a.pageScroll).ScrollbarInsets(style.Pad(top, 0, bottom, 0))
}

// browseTitle is a section's title, with a way to all of it if there's more:
// its page, or for a section of Home with more cards than it shows, the rest
// of them in place.
func (a *app) browseTitle(sec *music.Section, first, capped bool) {
	margin := float32(34)
	if first {
		margin = 0
	}
	ui.Row().Style(style.Margin(margin, 12, 14, 12), style.Align(style.Baseline)).Children(func() {
		ui.Text(sec.Title).Style(style.FontSize(19), style.FontWeight(700), style.LetterSpacing(-0.3), style.Grow(1), style.Shrink(1), style.MinWidth(0))
		if sec.MorePage == "" && !capped {
			return
		}
		label := T("See All")
		if capped && a.homeSectionOpen(sec) {
			label = T("Show Less")
		}
		more := ui.ButtonBase().Key("more").Style(
			style.Padding(2, 8), style.Radius(6),
			style.Hover(style.Background(a.pal.hover)),
		).FocusRing(false).Label(label)
		more.Children(func() {
			ui.Text(label).Style(style.FontSize(13), style.TextColor(a.pal.muted))
		})
		more.OnClick(func() {
			if sec.MorePage != "" {
				a.open(route{page: pageBrowse, id: sec.MorePage})
				return
			}
			a.toggleHomeSection(sec.Title)
		})
	})
}

// toggleHomeSection shows all of a section of Home's cards, or only the first
// of them again.
func (a *app) toggleHomeSection(title string) {
	open := slices.Clone(a.homeOpen.Peek())
	for i, t := range open {
		if t == title {
			a.homeOpen.Set(slices.Delete(open, i, i+1))
			return
		}
	}
	a.homeOpen.Set(append(open, title))
}

// cardRowGap is the room under a row of cards.
const cardRowGap = 28

// cardRow is a row of a section's cards, which keep their columns whatever
// the number in the last row.
func (a *app) cardRow(sec *music.Section, r browseRow, cols int) {
	ui.Box().Style(style.Columns(style.Repeat(cols, style.Fr(1))), style.GapX(20), style.Margin(0, 12, cardRowGap, 12)).Children(func() {
		for i := r.from; i < r.to; i++ {
			a.sectionCard(sec, i)
		}
	})
}

// sectionCard is a section's card i, counting its albums, then its artists,
// playlists, shows, stations and links.
func (a *app) sectionCard(sec *music.Section, i int) {
	if i < len(sec.Albums) {
		a.albumCard(&sec.Albums[i])
		return
	}
	i -= len(sec.Albums)
	if i < len(sec.Artists) {
		a.artistCard(&sec.Artists[i])
		return
	}
	i -= len(sec.Artists)
	if i < len(sec.Playlists) {
		a.playlistCard(&sec.Playlists[i])
		return
	}
	i -= len(sec.Playlists)
	if i < len(sec.Shows) {
		a.showCard(&sec.Shows[i])
		return
	}
	i -= len(sec.Shows)
	if i < len(sec.Stations) {
		a.stationCard(&sec.Stations[i])
		return
	}
	i -= len(sec.Stations)
	if i < len(sec.Links) {
		l := &sec.Links[i]
		page := l.Page
		a.coverCard(l.Title, l.ImageURL, l.Subtitle, nil, func() {
			a.open(route{page: pageBrowse, id: page})
		}).Key(page)
	}
}

// sectionOf finds the section a section's page shows.
func (a *app) sectionOf(r route) *music.Section {
	page := a.library.home
	if r.id != "" {
		if d := a.library.browses[r.id]; d != nil {
			page = d.page
		}
	}
	at, err := strconv.Atoi(r.query)
	if page == nil || err != nil || at < 0 || at >= len(page.Sections) {
		return nil
	}
	return &page.Sections[at]
}

// sectionPage lists the tracks of a section the feature card shows only a few
// of. It's headed as the card is: the day over the first cover's colors, and
// the day's date over the title.
func (a *app) sectionPage() {
	c := ui.Current()
	r := a.route.Peek()
	lib := a.library
	now := c.Now()
	ui.Dynamic(func() {
		lib.homeRev.Get()
		lib.pageRev.Get()
		sec := a.sectionOf(r)
		if sec == nil {
			a.centered(T("This page is gone"), nil)
			return
		}
		p := a.pal
		title := sec.PageTitle
		if title == "" {
			title = sec.Title
		}
		about := i18n.Songs(len(sec.Tracks))
		if sec.Subtitle != "" {
			about += " · " + sec.Subtitle
		}
		a.trackRows(sec.Tracks, true, func() {
			ui.Row().Style(style.Gap(28), style.Align(style.End), style.Padding(0, 0, 26, 0)).Children(func() {
				a.dayCover(sec.Tracks, now)
				ui.Column().Style(style.Grow(1), style.Shrink(1), style.MinWidth(0), style.Gap(8)).Children(func() {
					ui.Text(i18n.Today(now)).Style(style.FontSize(12), style.FontWeight(600), style.LetterSpacing(0.3), style.TextColor(p.muted), style.MaxLines(1))
					ui.Text(title).Style(style.FontSize(30), style.FontWeight(800), style.LetterSpacing(-0.6), style.MaxLines(2), style.LineHeight(1.2))
					ui.Text(about).Style(style.FontSize(13), style.TextColor(p.muted), style.MaxLines(2))
					ui.Row().Style(style.Gap(10), style.Margin(8, 0, 0, 0)).Children(func() { a.playButtons(sec.Tracks) })
				})
			})
		})
	})
}
