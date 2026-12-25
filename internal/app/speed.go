package app

import (
	"strconv"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"

	"mygo-music/internal/player"
)

// speedLabel is a speed as it's written, such as 1.5×.
func speedLabel(s float64) string { return strconv.FormatFloat(s, 'f', -1, 64) + "×" }

// setSpeed plays at speed s from now on, and keeps it for the next time the
// app opens.
func (a *app) setSpeed(s float64) {
	a.pl.SetSpeed(s)
	a.settings.Speed = a.pl.Speed()
	a.settings.save()
	a.speed.Set(a.pl.Speed())
	if a.win != nil {
		// The Controls menu checks the speed it plays at.
		a.setMenu()
	}
	a.redraw()
}

// speedButton says how fast what's playing plays, in color, or in fg at 1,
// and its menu changes it. color is read where it shows, for an accent that
// follows the cover.
func (a *app) speedButton(fg style.Color, color func() style.Color, hover style.Color) {
	b := ui.ButtonBase().Key("speed").Style(
		style.Height(28), style.Padding(0, 6, 0, 6), style.Radius(6),
		style.Align(style.Center), style.Justify(style.Center),
		style.Hover(style.Background(hover)),
	).FocusRing(false).Label(T("Playback Speed")).Tooltip(T("Playback Speed"))
	b.Children(func() {
		ui.Text(func() string { return speedLabel(a.speed.Get()) }).Style(
			style.FontSize(12), style.FontWeight(600), style.FontFeatures("tnum"),
			style.TextColor(func() style.Color {
				if a.speed.Get() == 1 {
					return fg
				}
				return color()
			}),
		)
	})
	b.Menu(func(m *ui.Menu) {
		speed := a.speed.Peek()
		for _, s := range player.Speeds {
			m.Item(speedLabel(s)).Checked(s == speed).OnClick(func() {
				a.setSpeed(s)
			})
		}
	})
}

// speedMenu is the Controls menu's speeds, the one it plays at checked.
func (a *app) speedMenu(run func(func()) func(*mygo.MenuItem, *mygo.Window)) []*mygo.MenuItem {
	items := make([]*mygo.MenuItem, len(player.Speeds))
	for i, s := range player.Speeds {
		items[i] = &mygo.MenuItem{Label: speedLabel(s), Type: mygo.MenuItemRadio, Checked: s == a.pl.Speed(), Click: run(func() { a.setSpeed(s) })}
	}
	return items
}
