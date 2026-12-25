package app

import (
	"errors"
	"image"
	"image/draw"
	"os"
	"testing"
	"time"

	"github.com/egoist/mygo/ui"

	"mygo-music/internal/music"
)

// Clicking the account row drops its menu, which takes the focus so the
// arrows walk its items, and Escape or a second click puts it away.
func TestAccountMenu(t *testing.T) {
	a := newTestApp()
	a.account = &music.Account{ID: "1", Name: "小明"}
	tt := ui.NewTester(a.view, 1000, 700)
	tt.Frame()

	if err := tt.Click("小明"); err != nil {
		t.Fatal(err)
	}
	tt.Frame()
	if !a.accountOpen.Peek() || !tt.HasText("Sign Out") {
		t.Fatalf("menu not open: %v", a.accountOpen.Peek())
	}
	if !tt.Focused("Settings…") {
		t.Fatal("the first item has no focus")
	}
	tt.Key(0, ui.KeyDown)
	tt.Frame()
	if !tt.Focused("Sign Out") {
		t.Fatal("Down did not move to signing out")
	}
	tt.Key(0, ui.KeyEscape)
	tt.Frame()
	if a.accountOpen.Peek() {
		t.Fatal("Escape left the menu open")
	}

	tt.Click("小明")
	tt.Frame()
	tt.Click("小明")
	tt.Frame()
	if a.accountOpen.Peek() {
		t.Fatal("a second click left the menu open")
	}
}

// My Page in the account menu opens the listener's own page at the source,
// and loads it anew each time, as what they follow changes on other pages.
func TestAccountMyPage(t *testing.T) {
	a := newTestApp()
	ch := posts(a)
	a.account = &music.Account{ID: "1", Name: "小明", Page: "user:1"}
	asked := make(chan string, 4)
	fake(a).browse = func(page string) (*music.Browse, error) {
		asked <- page
		return &music.Browse{Title: "小明", ImageURL: "https://example.com/a.jpg", Description: "3 关注 · 5 粉丝\n你好",
			Sections: []music.Section{{Title: "创建的歌单", Empty: "暂无公开歌单"}}}, nil
	}
	tt := ui.NewTester(a.view, 1000, 700)
	tt.Frame()

	tt.Click("小明")
	tt.Frame()
	if !tt.Focused("My Page") {
		t.Fatal("My Page isn't first in the menu")
	}
	if err := tt.Click("My Page"); err != nil {
		t.Fatal(err)
	}
	tt.Frame()
	if want := (route{page: pageBrowse, id: "user:1", src: "fake"}); a.route.Peek() != want || a.accountOpen.Peek() {
		t.Fatalf("route %+v, menu open %v", a.route.Peek(), a.accountOpen.Peek())
	}
	if got := wait(t, asked, "the page"); got != "user:1" {
		t.Fatalf("asked for %q", got)
	}
	runPost(t, ch)
	tt.Frame()

	a.open(route{page: pageHome})
	tt.Frame()
	tt.Click("小明")
	tt.Frame()
	tt.Click("My Page")
	wait(t, asked, "the page again")
}

// With MM_FRAMES set, saves the foot of the sidebar with the account menu
// open, light and dark.
func TestAccountMenuFrames(t *testing.T) {
	dir := os.Getenv("MM_FRAMES")
	if dir == "" {
		t.Skip()
	}
	for _, dark := range []bool{false, true} {
		a := newTestApp()
		a.account = &music.Account{ID: "1", Name: "小明"}
		tt := ui.NewTester(a.view, 1000, 600)
		tt.SetDark(dark)
		tt.Frame()
		tt.Click("小明")
		tt.Advance(time.Second)
		tt.Frame()
		img := tt.Image()
		s := float32(img.Bounds().Dx()) / 1000
		crop := image.Rect(0, int(400*s), int((sidebarWidth+20)*s), img.Bounds().Dy())
		out := image.NewRGBA(image.Rect(0, 0, crop.Dx(), crop.Dy()))
		draw.Draw(out, out.Bounds(), img, crop.Min, draw.Src)
		name := "account-light.png"
		if dark {
			name = "account-dark.png"
		}
		saveFrame(t, dir, name, out)
	}
}

// TestSignInLinkFrames saves the sign-in dialog with a link to copy and a
// field to fill in, light and dark, to MM_FRAMES.
func TestSignInLinkFrames(t *testing.T) {
	dir := os.Getenv("MM_FRAMES")
	if dir == "" {
		t.Skip()
	}
	for _, dark := range []bool{false, true} {
		a := newTestApp()
		ch := posts(a)
		release := make(chan struct{})
		src := &answeringSource{promptingSource: &promptingSource{fakeSource: newFakeSource("YouTube Music")}, answers: make(chan string, 1)}
		src.signIn = func() (*music.Account, error) {
			src.show(music.SignInPrompt{
				Text:   "请在 Chrome 中打开的页面登录 YouTube Music，登录后这里会自动继续。\n也可以在浏览器开发者工具的“网络”中，复制任一发往 music.youtube.com 的请求的 Cookie，粘贴到这里。",
				URL:    "https://accounts.google.com/ServiceLogin?ltmpl=music&service=youtube&uilel=3&passive=true&continue=https%3A%2F%2Fwww.youtube.com%2Fsignin",
				Input:  "music.youtube.com 的 Cookie",
				Submit: "完成登录",
			})
			<-release
			return nil, errors.New("closed")
		}
		lib := addFake(a, src)
		a.homeLoading = true
		a.promptSignIn(lib)
		tt := ui.NewTester(a.view, 1000, 640)
		tt.SetDark(dark)
		settled(tt)
		if err := tt.Click("Sign In"); err != nil {
			t.Fatal(err)
		}
		runPost(t, ch)
		settled(tt)
		tt.Advance(time.Second)
		tt.Frame()
		name := "signin-link-light.png"
		if dark {
			name = "signin-link-dark.png"
		}
		saveFrame(t, dir, name, tt.Image())
		close(release)
	}
}
