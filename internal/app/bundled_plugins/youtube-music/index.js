// YouTube Music, for personal use. The catalog comes from the API its website
// calls. A track's audio is found as YouTube's app for the Vision Pro asks for
// it, which is given addresses that play as they are, and ffmpeg turns it into
// the MP3 the app can play, as neither AAC nor Opus is something it decodes.
// Should YouTube stop answering that app, yt-dlp finds the audio instead, if
// it's installed. Your library takes your own session, which signing in on
// Google's page in your browser gives, as its cookies, read by yt-dlp.

const site = "https://music.youtube.com";
const webUA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";

// What the plugin says is in the listener's language, from locales/zh-CN.json.
const t = host.t;

function fail(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

// The session's cookies, as a Cookie header, kept in the plugin's storage.
const cookie = () => host.storage.get("cookie") || "";

function cookieValue(name, session = cookie()) {
  for (const part of session.split(";")) {
    const at = part.indexOf("=");
    if (part.slice(0, at).trim() === name) return part.slice(at + 1).trim();
  }
  return "";
}

function needAccount() {
  if (!cookie()) throw fail("signIn");
}

function sha1(text) {
  const bytes = [...new TextEncoder().encode(text)];
  const bits = bytes.length * 8;
  bytes.push(0x80);
  while (bytes.length % 64 !== 56) bytes.push(0);
  for (let i = 7; i >= 0; i--) bytes.push(i >= 4 ? 0 : (bits >>> (i * 8)) & 0xff);
  const rotl = (x, n) => (x << n) | (x >>> (32 - n));
  const h = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0];
  for (let at = 0; at < bytes.length; at += 64) {
    const w = [];
    for (let i = 0; i < 16; i++) {
      w[i] = (bytes[at + i * 4] << 24) | (bytes[at + i * 4 + 1] << 16) | (bytes[at + i * 4 + 2] << 8) | bytes[at + i * 4 + 3];
    }
    for (let i = 16; i < 80; i++) w[i] = rotl(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
    let [a, b, c, d, e] = h;
    for (let i = 0; i < 80; i++) {
      const [f, k] =
        i < 20 ? [(b & c) | (~b & d), 0x5a827999]
        : i < 40 ? [b ^ c ^ d, 0x6ed9eba1]
        : i < 60 ? [(b & c) | (b & d) | (c & d), 0x8f1bbcdc]
        : [b ^ c ^ d, 0xca62c1d6];
      const t = (rotl(a, 5) + f + e + k + w[i]) | 0;
      [e, d, c, b, a] = [d, c, rotl(b, 30), a, t];
    }
    [a, b, c, d, e].forEach((v, i) => (h[i] = (h[i] + v) | 0));
  }
  return h.map((v) => (v >>> 0).toString(16).padStart(8, "0")).join("");
}

// What the website sends to say whose session this is, to the site at origin.
function authHeaders(origin = site, session = cookie()) {
  const sapisid = cookieValue("__Secure-3PAPISID", session) || cookieValue("SAPISID", session);
  if (!sapisid) return {};
  const now = Math.floor(Date.now() / 1000);
  return {
    cookie: session,
    authorization: `SAPISIDHASH ${now}_${sha1(`${now} ${sapisid} ${origin}`)}`,
    "x-goog-authuser": "0",
  };
}

function clientVersion() {
  const d = new Date().toISOString().slice(0, 10).replaceAll("-", "");
  return `1.${d}.01.00`;
}

// The apps the service tells apart, as a request says it's from one of them.
const remix = {
  get client() {
    // YouTube's own titles, such as its shelves', come in the listener's language.
    return { clientName: "WEB_REMIX", clientVersion: clientVersion(), hl: host.language() === "zh-CN" ? "zh-CN" : "en" };
  },
};

// Standard YouTube web client: used for player playbackTracking where WEB_REMIX
// now returns UNPLAYABLE without a live browser session.
const webSite = "https://www.youtube.com";
const web = {
  origin: webSite,
  get client() {
    return { clientName: "WEB", clientVersion: "2.20250101.00.00", hl: host.language() === "zh-CN" ? "zh-CN" : "en" };
  },
};

// Its Android app, which is told when each line of the lyrics is sung, where
// the website only gets the words.
const android = {
  client: { clientName: "ANDROID_MUSIC", clientVersion: "7.21.50", androidSdkVersion: 34 },
  headers: { "user-agent": "com.google.android.apps.youtube.music/7.21.50 (Linux; U; Android 14) gzip" },
  // Ask as a visitor: with a session, YouTube answers ANDROID_MUSIC 400.
  anonymous: true,
};

// YouTube's app for the Vision Pro, which is given audio at addresses that need
// no signature worked out, nor YouTube's JavaScript run. It asks as a visitor:
// a session is turned down.
const visionUA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15";
const visionOS = (visitor) => ({
  client: {
    clientName: "VISIONOS",
    clientVersion: "1.02",
    deviceMake: "Apple",
    deviceModel: "RealityDevice17,1",
    userAgent: visionUA,
    osName: "visionOS",
    osVersion: "26.5.23O471",
    visitorData: visitor,
  },
  headers: {
    "user-agent": visionUA,
    "x-goog-visitor-id": visitor,
    "x-youtube-client-name": "101",
    "x-youtube-client-version": "1.02",
  },
  anonymous: true,
});

// call asks the service as the website, or as another of its apps. An
// anonymous call leaves the session out; one with a session of its own tries
// that one, and leaves the one kept alone.
async function call(endpoint, body, as = remix, again = false) {
  const session = as.session;
  const gen = sessionGen;
  const origin = as.origin || site;
  const res = await fetch(`${origin}/youtubei/v1/${endpoint}?prettyPrint=false`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "user-agent": webUA,
      origin,
      "x-origin": origin,
      ...(as.anonymous ? {} : authHeaders(origin, session ?? cookie())),
      ...as.headers,
    },
    body: JSON.stringify({ context: { client: as.client }, ...body }),
  });
  if (res.status === 401) {
    // Signed out, or in anew, while this was out: it was of a session that's
    // gone, and isn't asked again of another, which may be someone else's.
    if (session !== undefined || gen !== sessionGen) throw fail("signIn");
    const renewed = !as.anonymous && !again && (await refreshSession());
    // Another sign-in may have ended while it was renewed: what's kept is
    // someone else's, maybe, so this isn't asked again.
    if (gen !== sessionGen) throw fail("signIn");
    if (renewed) return call(endpoint, body, as, true);
    endSession();
    throw fail("signIn", t("Your YouTube Music session has ended: sign in again"));
  }
  if (!res.ok) throw new Error(`${endpoint}: ${res.status}`);
  return res.json();
}

const browseId = (id) => call("browse", { browseId: id });

// Answers are deep and change shape, so what's in them is found by name.

function findAll(node, name, out = []) {
  if (Array.isArray(node)) {
    for (const item of node) findAll(item, name, out);
  } else if (node && typeof node === "object") {
    for (const key of Object.keys(node)) {
      if (key === name) out.push(node[key]);
      else findAll(node[key], name, out);
    }
  }
  return out;
}
const findOne = (node, name) => findAll(node, name)[0];

const textOf = (t) => (t ? t.simpleText || (t.runs || []).map((r) => r.text).join("") : "");

// Covers come in the size asked for in their address.
function imageOf(node) {
  const list = node && findOne(node, "thumbnails");
  const url = list && list.length ? list[list.length - 1].url : "";
  if (!url) return undefined;
  return url.replace(/=w\d+-h\d+[^/]*$/, "=w544-h544-l90-rj");
}

function msOf(text) {
  if (!text || !/^\d+(:\d+)+$/.test(text)) return 0;
  return text.split(":").reduce((sum, n) => sum * 60 + Number(n), 0) * 1000;
}

const pageTypeOf = (nav) =>
  nav?.browseEndpoint?.browseEndpointContextSupportedConfigs?.browseEndpointContextMusicConfig?.pageType || "";

const plainPlaylistId = (id) => (id || "").replace(/^VL/, "");

// What a line of credits names: who, on which album, and for how long.
function creditsOf(runs) {
  const out = { artists: [], album: null, duration: 0, names: [] };
  for (const run of runs || []) {
    const text = run.text;
    if (!text || /^\s*[•·,&、，]\s*$/.test(text)) continue;
    const nav = run.navigationEndpoint;
    const type = pageTypeOf(nav);
    if (type === "MUSIC_PAGE_TYPE_ARTIST" || type === "MUSIC_PAGE_TYPE_USER_CHANNEL") {
      out.artists.push({ id: nav.browseEndpoint.browseId, name: text });
    } else if (type === "MUSIC_PAGE_TYPE_ALBUM" || type === "MUSIC_PAGE_TYPE_AUDIOBOOK") {
      out.album = { id: nav.browseEndpoint.browseId, name: text };
    } else if (msOf(text)) {
      out.duration = msOf(text);
    } else {
      out.names.push(text);
    }
  }
  return out;
}

function trackFrom(id, name, credits, image, unavailable) {
  // A track whose artist has no page of their own only has them as words, the
  // first of which may be its kind in a list of everything.
  const artists = credits.artists.length
    ? credits.artists
    : credits.names.slice(0, 1).map((n) => ({ id: "", name: n }));
  return {
    id,
    name,
    artists,
    album: credits.album ? { ...credits.album, imageUrl: image } : { id: "", name: "", imageUrl: image },
    duration: credits.duration,
    url: `${site}/watch?v=${id}`,
    unavailable: unavailable || undefined,
  };
}

// A row of a list: a song, or what a search for other things finds.
function rowOf(r) {
  const columns = (r.flexColumns || []).map((c) => c.musicResponsiveListItemFlexColumnRenderer?.text);
  const name = textOf(columns[0]);
  const nav = columns[0]?.runs?.[0]?.navigationEndpoint;
  const videoId = r.playlistItemData?.videoId || nav?.watchEndpoint?.videoId;
  const runs = columns.slice(1).flatMap((c) => [...(c?.runs || []), { text: "•" }]);
  const fixed = (r.fixedColumns || []).map((c) => textOf(c.musicResponsiveListItemFixedColumnRenderer?.text));
  const credits = creditsOf(runs);
  credits.duration = credits.duration || msOf(fixed[0]);
  const image = imageOf(r.thumbnail);
  if (videoId) {
    const grey = r.musicItemRendererDisplayPolicy === "MUSIC_ITEM_RENDERER_DISPLAY_POLICY_GREY_OUT";
    return { kind: "track", value: trackFrom(videoId, name, credits, image, grey) };
  }
  const target = r.navigationEndpoint;
  return collectionOf(target, name, runs, image);
}

// A card: anything at all, by where it leads.
function cardOf(r) {
  const name = textOf(r.title);
  const runs = r.subtitle?.runs || [];
  const image = imageOf(r.thumbnailRenderer);
  const nav = r.navigationEndpoint;
  if (nav?.watchEndpoint?.videoId) {
    const credits = creditsOf(runs);
    // On a card, words come first that say what it is.
    credits.names = credits.names.slice(1);
    return { kind: "track", value: trackFrom(nav.watchEndpoint.videoId, name, credits, image) };
  }
  return collectionOf(nav, name, runs, image);
}

function collectionOf(nav, name, runs, image) {
  const id = nav?.browseEndpoint?.browseId;
  if (!id) return null;
  const credits = creditsOf(runs);
  switch (pageTypeOf(nav)) {
    case "MUSIC_PAGE_TYPE_ARTIST":
    case "MUSIC_PAGE_TYPE_USER_CHANNEL":
      return { kind: "artist", value: { id, name, imageUrl: image } };
    case "MUSIC_PAGE_TYPE_ALBUM":
    case "MUSIC_PAGE_TYPE_AUDIOBOOK":
      return { kind: "album", value: { id, name, imageUrl: image, artists: credits.artists, released: yearOf(credits.names), kind: albumKindOf(credits.names[0]) } };
    case "MUSIC_PAGE_TYPE_PLAYLIST": {
      // Who made it comes after what it is, "Playlist • its maker". A mix's
      // card, and the home page's playlists', say instead whom it's of, a list
      // of them with commas, which names no maker.
      const listed = runs.some((r) => /^\s*[,、，]\s*$/.test(r.text));
      const owner = listed ? "" : credits.artists[0]?.name || credits.names[1] || "";
      return { kind: "playlist", value: { id: plainPlaylistId(id), name, imageUrl: image, owner } };
    }
  }
  return null;
}

// The year in a subtitle's words, as "2024", or "2024年" in Chinese.
function yearOf(names) {
  return names.map((n) => /^(\d{4})年?$/.exec(n)?.[1]).find(Boolean);
}

// What kind of album a subtitle's first word says it is, if it says.
function albumKindOf(word) {
  if (/^(EP|迷你专辑)$/i.test(word || "")) return "ep";
  if (/^(Single|单曲)$/i.test(word || "")) return "single";
  if (/^(Album|专辑)$/i.test(word || "")) return "album";
  return undefined;
}

function itemsOf(list) {
  const out = [];
  for (const item of list || []) {
    const row = item.musicResponsiveListItemRenderer;
    const card = item.musicTwoRowItemRenderer;
    const got = row ? rowOf(row) : card ? cardOf(card) : null;
    if (got) out.push(got);
  }
  return out;
}

const ofKind = (items, kind) => items.filter((i) => i.kind === kind).map((i) => i.value);

// Some lists leave out how long a song is, and the app needs that to seek and
// to know when it ends. The queue answers for many at once.
async function withDurations(tracks) {
  const missing = tracks.filter((t) => !t.duration).map((t) => t.id);
  if (!missing.length) return tracks;
  const known = {};
  try {
    const r = await call("music/get_queue", { videoIds: [...new Set(missing)].slice(0, 100) });
    for (const v of findAll(r, "playlistPanelVideoRenderer")) known[v.videoId] = msOf(textOf(v.lengthText));
  } catch (e) {
    console.warn(`get_queue: ${e.message}`);
  }
  for (const t of tracks) t.duration = t.duration || known[t.id] || 0;
  return tracks;
}

function shelfTitle(shelf) {
  return textOf(shelf.title) || textOf(findOne(shelf.header, "title"));
}

// The sections of a page of shelves, in their order.
async function sectionsOf(answer) {
  const sections = [];
  for (const list of findAll(answer, "sectionListRenderer").concat(findAll(answer, "sectionListContinuation"))) {
    for (const entry of list.contents || []) {
      const shelf =
        entry.musicCarouselShelfRenderer || entry.musicShelfRenderer || entry.musicPlaylistShelfRenderer || entry.gridRenderer;
      if (!shelf) continue;
      const items = itemsOf(shelf.contents || shelf.items);
      if (!items.length) continue;
      sections.push({
        title: shelfTitle(shelf),
        // Its "See all", a page of everything it's the start of.
        more: findOne(shelf.title || shelf.header, "browseEndpoint")?.browseId || shelf.bottomEndpoint?.browseEndpoint?.browseId || "",
        tracks: await withDurations(ofKind(items, "track")),
        albums: ofKind(items, "album"),
        artists: ofKind(items, "artist"),
        playlists: ofKind(items, "playlist"),
      });
    }
  }
  return sections;
}

// A next page's token, in either of the ways it's given.
function nextToken(node) {
  if (!node) return "";
  const old = findOne(node, "nextContinuationData");
  if (old?.continuation) return old.continuation;
  return findOne(node, "continuationCommand")?.token || "";
}

// The app asks for pages by how much it has, the service by a token: this is
// which token goes with how much.
const tokens = new Map();
function pageToken(key, offset) {
  return offset > 0 ? tokens.get(`${key}\0${offset}`) : null;
}
function keepToken(key, offset, token) {
  if (token) tokens.set(`${key}\0${offset}`, token);
  return Boolean(token);
}

// What a page's rows are, and its next token. Those of a next page aren't where
// the first page's are.
function rowsOf(answer) {
  const further = findOne(answer, "onResponseReceivedActions") || findOne(answer, "musicShelfContinuation") || findOne(answer, "musicPlaylistShelfContinuation");
  if (further) {
    const list = findAll(further, "continuationItems")[0] || further.contents || [];
    return { items: itemsOf(list), token: nextToken(further) };
  }
  const shelf = findOne(answer, "musicPlaylistShelfRenderer") || findOne(answer, "musicShelfRenderer");
  return { items: itemsOf(shelf?.contents), token: nextToken(shelf) };
}

// Account.

export async function account() {
  if (!cookie()) return null;
  return accountIn(await call("account/account_menu", {}));
}

// Who a session is, before it's kept: null when YouTube Music doesn't take it.
// What else goes wrong, as the network does or a rate limit, is thrown, to try
// again.
async function accountOf(session) {
  try {
    return accountIn(await call("account/account_menu", {}, { __proto__: remix, session }));
  } catch (e) {
    if (e.code === "signIn" || /: 403$/.test(e.message)) return null;
    throw e;
  }
}

function accountIn(r) {
  const header = findOne(r, "activeAccountHeaderRenderer");
  if (!header) return null;
  const name = textOf(header.accountName);
  const handle = textOf(header.channelHandle);
  return { id: handle || name, name, imageUrl: imageOf(header.accountPhoto), handle };
}

// Keeps a session YouTube Music took for me, read from the browser spec when
// it was one.
// Its channel's handle is kept too, as the one way to know it's the same
// account when the session is read again: names aren't unique.
function keepSession(session, me, spec) {
  sessionGen++;
  host.storage.set("cookie", session);
  if (me.handle) host.storage.set("accountId", me.handle);
  else host.storage.remove("accountId");
  if (spec) host.storage.set("cookieFrom", spec);
  else host.storage.remove("cookieFrom");
  likedSet = null;
}

// Signing in is on Google's own page, as YouTube Music's website signs in. By
// default it's in the listener's own browser, where they may well be signed in
// already, and the session is read from that browser's cookies by yt-dlp. The
// "browser" setting names another browser, or "app" for a window of the app.
const signInPage =
  "https://accounts.google.com/ServiceLogin?ltmpl=music&service=youtube&uilel=3&passive=true" +
  "&continue=https%3A%2F%2Fwww.youtube.com%2Fsignin%3Faction_handle_signin%3Dtrue%26app%3Ddesktop%26next%3Dhttps%253A%252F%252Fmusic.youtube.com%252F";

// What the sign-in dialog shows to open by hand, in whichever browser.
const signInShort = "https://music.youtube.com";

// Google turns down signing in on a page it takes for one inside an app, so it's
// told the page is the system's own browser.
const browserUA =
  host.platform === "darwin"
    ? "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Safari/605.1.15"
    : "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0";

// The browsers yt-dlp reads cookies from, by its names for them.
const browserNames = {
  brave: "Brave",
  chrome: "Chrome",
  chromium: "Chromium",
  edge: "Edge",
  firefox: "Firefox",
  opera: "Opera",
  safari: "Safari",
  vivaldi: "Vivaldi",
  whale: "Whale",
};

// The default browser, by its macOS bundle ID or Linux desktop file.
const browserIds = [
  [/^com\.google\.chrome$|^google-chrome/, "chrome"],
  [/^com\.apple\.safari$/, "safari"],
  [/^org\.mozilla\.firefox|^firefox/, "firefox"],
  [/^com\.microsoft\.edgemac$|^microsoft-edge/, "edge"],
  [/^com\.brave\.browser$|^brave-browser/, "brave"],
  [/^org\.chromium\.chromium$|^chromium/, "chromium"],
  [/^com\.operasoftware\.opera$|^opera/, "opera"],
  [/^com\.vivaldi\.vivaldi$|^vivaldi/, "vivaldi"],
  [/^com\.naver\.whale$|^naver-whale/, "whale"],
];

// Answers what a program writes, and what it said otherwise, given input and
// giving up on it after timeout.
async function run(path, args, { input = "", timeout = 15000 } = {}) {
  const proc = host.spawn(path, args);
  if (input) proc.write(input);
  proc.closeStdin();
  const timer = setTimeout(() => proc.kill(), timeout);
  const lines = [];
  for (let line; (line = await proc.readLine()) !== null; ) lines.push(line);
  const code = await proc.wait();
  clearTimeout(timer);
  return { code, lines, errors: proc.errorOutput() };
}

// The listener's default browser, as yt-dlp names it, or "" when it isn't one
// yt-dlp reads.
async function defaultBrowser() {
  let id = "";
  try {
    if (host.platform === "darwin") {
      const { code, lines } = await run("/usr/bin/defaults", [
        "read", "com.apple.LaunchServices/com.apple.launchservices.secure", "LSHandlers",
      ]);
      // Never chosen, it's Safari.
      if (code !== 0) return "safari";
      id = httpsHandler(lines.join("\n")) || "com.apple.safari";
    } else if (host.platform === "linux") {
      const { lines } = await run("xdg-settings", ["get", "default-web-browser"]);
      id = (lines[0] || "").trim();
    }
  } catch (e) {
    if (/allowed/.test(e.message)) throw fail("setup", t("Allow YouTube Music to start programs in its settings"));
    return "";
  }
  id = id.toLowerCase();
  return browserIds.find(([re]) => re.test(id))?.[1] || "";
}

// The app that opens https links, in what `defaults read` lists of LaunchServices.
function httpsHandler(plist) {
  let depth = 0;
  let start = -1;
  for (let i = 0; i < plist.length; i++) {
    const c = plist[i];
    if (c === "{" && ++depth === 1) start = i;
    if (c === "}" && --depth === 0 && start >= 0) {
      const entry = plist.slice(start, i);
      if (/LSHandlerURLScheme = "?https"?;/.test(entry)) {
        for (const m of entry.matchAll(/LSHandlerRoleAll = "?([^";]+)"?;/g)) {
          if (m[1] !== "-") return m[1];
        }
      }
      start = -1;
    }
  }
  return "";
}

// Which browser to sign in with, as yt-dlp takes it, such as "chrome" or
// "chrome:Profile 1", or "app" for a window of the app. Defaults to the app's
// own window so sessions stay independent of system browsers and don't need
// macOS Full Disk Access or suffer browser cookie rotation.
async function signInBrowser() {
  const asked = (host.setting("browser") || "").trim();
  if (!asked || asked.toLowerCase() === "app") return "app";
  const name = asked.split(/[:+]/)[0].toLowerCase();
  if (!browserNames[name]) {
    throw fail("setup", t("Unknown browser in the settings: use chrome, safari, firefox, edge, brave, chromium, opera, vivaldi, whale or app"));
  }
  return name + asked.slice(name.length);
}

const browserName = (spec) => browserNames[spec.split(/[:+]/)[0]] || spec;

// The browsers' apps on macOS, to open the sign-in page in the one whose
// cookies are read, should it not be the default browser.
const browserApps = {
  brave: "Brave Browser",
  chrome: "Google Chrome",
  chromium: "Chromium",
  edge: "Microsoft Edge",
  firefox: "Firefox",
  opera: "Opera",
  safari: "Safari",
  vivaldi: "Vivaldi",
  whale: "Whale",
};

// Opens the sign-in page in the browser it's read from, where there's a way to,
// or else wherever links open, when that's the browser: the default one, not
// named in the settings. Answers whether it opened there.
async function openSignInPage(spec) {
  const app = host.platform === "darwin" && spec && browserApps[spec.split(/[:+]/)[0]];
  if (app) {
    // A Chrome-like browser's profile, as yt-dlp takes it: its folder's name, or
    // its path. Others open where they are.
    const profile = (spec.match(/^[^:]*:([^:]+)/)?.[1] || "").split("/").filter(Boolean).pop() || "";
    const args = profile && !/^(firefox|safari)/.test(spec)
      ? ["-n", "-a", app, "--args", `--profile-directory=${profile}`, signInPage]
      : ["-a", app, signInPage];
    try {
      if ((await run("/usr/bin/open", args)).code === 0) return true;
    } catch (e) {}
  }
  if (spec && (host.setting("browser") || "").trim()) return false;
  try {
    host.openURL(signInPage);
    return true;
  } catch (e) {
    return false;
  }
}

// yt-dlp is handed what a site's own page would be, with no network, and prints
// the cookies of the browser that a request to its address would send: the ones
// that apply to music.youtube.com and are still good, and nothing else.
const cookiesPage = JSON.stringify({
  id: "session",
  title: "session",
  extractor: "generic",
  extractor_key: "Generic",
  webpage_url: `${site}/`,
  url: `${site}/`,
  ext: "mp4",
  formats: [{ format_id: "0", url: `${site}/`, ext: "mp4" }],
});

// A Cookie header from what yt-dlp prints of a page's cookies, as in
// `A="x y"; Domain=.youtube.com; Path=/; Secure; Expires=…; B=z; …`, with values
// quoted as Python's http.cookies does. The first of a name, the most
// particular, is the one kept. "" is no session.
function sessionOf(printed) {
  const attributes = new Set(["domain", "path", "secure", "expires", "version", "httponly", "max-age", "samesite", "comment"]);
  const seen = new Set();
  const parts = [];
  for (const token of printed.trim().split("; ")) {
    const at = token.indexOf("=");
    const name = at < 0 ? token : token.slice(0, at);
    if (at < 0 || attributes.has(name.toLowerCase()) || seen.has(name)) continue;
    seen.add(name);
    parts.push(`${name}=${unquote(token.slice(at + 1))}`);
  }
  const session = parts.join("; ");
  return /(^|; )SAPISID=/.test(session) && /(^|; )__Secure-3PSID=/.test(session) ? session : "";
}

function unquote(value) {
  if (value.length < 2 || value[0] !== '"' || value[value.length - 1] !== '"') return value;
  return value
    .slice(1, -1)
    .replace(/\\([0-3][0-7][0-7])|\\(.)/g, (_, octal, c) => (octal ? String.fromCharCode(parseInt(octal, 8)) : c));
}

// Reads YouTube's session from a browser's cookies, with yt-dlp. Answers ""
// while the browser isn't signed in.
async function browserSession(spec) {
  const ytdlp = await program("yt-dlp", "--version");
  if (!ytdlp) throw fail("setup", t("Signing in from your browser needs yt-dlp: install it with Homebrew"));
  // The browser may ask for the keychain first, which waits for the listener.
  const { lines, errors } = await run(
    ytdlp,
    [
      "--ignore-config", "--quiet", "--skip-download",
      "--cookies-from-browser", spec,
      "--load-info-json", "-",
      "--print", "%(cookies)s",
    ],
    { input: cookiesPage, timeout: 120000 },
  );
  const session = sessionOf(lines.join(" "));
  if (session) return session;
  const why = errors.split("\n").find((l) => /^ERROR:/.test(l)) || "";
  if (/Operation not permitted|Permission denied/i.test(errors)) {
    throw new Error(t("Allow MyGo Music Full Disk Access in System Settings > Privacy & Security to read Safari's cookies"));
  }
  if (/keychain|keyring|cannot decrypt|failed to decrypt/i.test(errors)) {
    throw new Error(t("Couldn't read the browser's cookies: allow access to its key in the keychain prompt, and try again"));
  }
  if (/could not find .*(cookies database|profile)|unsupported browser|failed to load cookies/i.test(why)) {
    // macOS hides other apps' folders from an app it hasn't given Full Disk
    // Access, and yt-dlp then finds no database where there is one.
    const hint = host.platform === "darwin" && /could not find .*cookies database/i.test(why)
      ? t("Couldn't find that browser's cookies: allow MyGo Music Full Disk Access in System Settings > Privacy & Security, or paste the cookie below")
      : t("Couldn't find that browser's cookies: name another in the settings");
    throw fail("setup", `${hint} (${why.replace(/^ERROR:\s*/, "")})`);
  }
  return "";
}

// Copies text to the clipboard where there's a way to.
async function copy(text) {
  if (host.platform !== "darwin") return false;
  try {
    const proc = host.spawn("/usr/bin/pbcopy", []);
    proc.write(text);
    proc.closeStdin();
    return (await proc.wait()) === 0;
  } catch (e) {
    return false;
  }
}

// Counts sign-ins, so that one started anew stops the one before waiting.
let signingIn = 0;
// The app gives up on a sign-in after five minutes; this one ends before, and
// keeps nothing the app wouldn't take anymore.
const signInFor = 4.5 * 60 * 1000;

// attempt, from the app, says which sign-in host.signInInput is of.
export async function signIn({ attempt } = {}) {
  const gen = ++signingIn;
  const spec = await signInBrowser();
  if (gen !== signingIn) throw new Error(t("Another sign-in started"));
  if (spec === "app") return signInInApp(gen);
  // An app without host.signInInput shows text alone in its dialog: no link
  // to copy, and nothing to paste in.
  if (typeof host.signInInput !== "function") return signInWithText(spec, gen);

  const deadline = Date.now() + signInFor;
  const wanted = () => gen === signingIn && Date.now() < deadline;
  const name = spec ? browserName(spec) : "";
  let tried = "";
  let reading = !!spec;
  let why = spec ? "" : t("Your default browser isn't one yt-dlp reads: name a browser in the settings, or app");

  // Signed in there already, it's done without opening a page.
  if (reading) {
    host.signInPrompt({ text: t("Reading your YouTube session from %s…").replace("%s", name) });
    try {
      const me = await trySession(spec, () => tried, (s) => (tried = s), wanted);
      if (me) return me;
    } catch (e) {
      reading = false;
      why = e.message;
    }
  }
  if (gen !== signingIn) throw new Error(t("Another sign-in started"));

  const opened = await openSignInPage(spec);
  if (gen !== signingIn) throw new Error(t("Another sign-in started"));
  const prompt = (problem) =>
    host.signInPrompt({
      text: [
        problem,
        reading
          ? (opened
              ? t("Sign in to YouTube Music on the page that opened in %s: this goes on by itself once you have.")
              : t("Open the link below in %s and sign in to YouTube Music: this goes on by itself once you have.")
            ).replace("%s", name)
          : t("Sign in to YouTube Music in your browser, on the page that opened or at the link below."),
        t("Or copy the Cookie of a request to music.youtube.com from the browser's developer tools (Network), and paste it here."),
      ]
        .filter(Boolean)
        .join("\n"),
      url: signInPage,
      input: t("Cookie of music.youtube.com"),
      submit: t("Sign In"),
    });
  prompt(why);

  let answer = host.signInInput(attempt);
  while (Date.now() < deadline) {
    const pasted = await Promise.race([answer.then((text) => ({ text })), sleep(3000).then(() => null)]);
    if (gen !== signingIn) throw new Error(t("Another sign-in started"));
    if (pasted) {
      answer = host.signInInput(attempt);
      const me = await tryPasted(pasted.text, wanted);
      if (typeof me === "string") {
        prompt(me);
        continue;
      }
      return me;
    }
    if (!reading) continue;
    try {
      const me = await trySession(spec, () => tried, (s) => (tried = s), wanted);
      if (me) return me;
    } catch (e) {
      if (gen !== signingIn) throw e;
      reading = false;
      prompt(e.message);
    }
  }
  throw new Error(t("Didn't see you sign in to YouTube Music in time: try again"));
}

// A session from what the listener pasted: a Cookie header, with or without
// its name, or a request copied as cURL. Answers who it is, or else what's
// wrong with it.
async function tryPasted(text, wanted) {
  let header = text.trim();
  const curl =
    header.match(/(?:-H|--header)\s+(['"])cookie:\s*([\s\S]*?)\1/i) || header.match(/(?:-b|--cookie)\s+(['"])([\s\S]*?)\1/);
  if (curl) header = curl[2];
  header = header.replace(/^cookie:\s*/i, "");
  const session = header
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.indexOf("=") > 0)
    .join("; ");
  if (!/(^|; )SAPISID=/.test(session) || !/(^|; )__Secure-3PSID=/.test(session)) {
    return t("That isn't YouTube's session: it needs the SAPISID and __Secure-3PSID cookies");
  }
  let me;
  try {
    me = await accountOf(session);
  } catch (e) {
    return `${t("Couldn't reach YouTube Music: try again")} (${e.message})`;
  }
  if (!me) return t("YouTube Music didn't take that sign-in: try again");
  if (!wanted()) throw new Error(t("Another sign-in started"));
  keepSession(session, me, "");
  return me;
}

// Signing in from the browser with a dialog that shows text alone.
async function signInWithText(spec, gen) {
  if (!spec) {
    throw fail("setup", t("Your default browser isn't one yt-dlp reads: name a browser in the settings, or app"));
  }
  const deadline = Date.now() + signInFor;
  const wanted = () => gen === signingIn && Date.now() < deadline;
  const name = browserName(spec);

  host.signInPrompt({ text: t("Reading your YouTube session from %s…").replace("%s", name) });
  let tried = "";
  const me = await trySession(spec, () => tried, (s) => (tried = s), wanted);
  if (me) return me;

  const opened = await openSignInPage(spec);
  const copied = await copy(signInPage);
  host.signInPrompt({
    text: [
      opened
        ? t("Sign in to YouTube Music on the page that opened in %s.").replace("%s", name)
        : t("Sign in to YouTube Music in %s.").replace("%s", name),
      (copied ? t("The sign-in link is copied, or open:") : t("Or open:")) + ` ${signInShort}`,
      t("This finishes on its own once you're signed in there. Signed in in another browser? Name it in the settings."),
    ].join("\n"),
  });

  while (Date.now() < deadline) {
    await sleep(3000);
    if (gen !== signingIn) throw new Error(t("Another sign-in started"));
    const me = await trySession(spec, () => tried, (s) => (tried = s), wanted);
    if (me) return me;
  }
  throw new Error(t("Didn't see you sign in to YouTube Music in time: try again"));
}

// Takes the browser's session, if it has one not turned down before and YouTube
// Music takes it, and answers who it is. One that couldn't be checked, as when
// the network is down, is tried again.
async function trySession(spec, last, setLast, wanted) {
  const session = await browserSession(spec);
  if (!session || session === last()) return null;
  const me = await accountOf(session).catch(() => undefined);
  if (me === undefined) return null;
  if (!me) {
    setLast(session);
    return null;
  }
  if (!wanted()) throw new Error(t("Another sign-in started"));
  keepSession(session, me, spec);
  return me;
}

// Signing in in a window of the app, as it was before, for Windows, where
// yt-dlp can't hand over a browser's cookies, or when the listener asks.
async function signInInApp(gen) {
  const { cookie: session } = await host.webSignIn({
    url: signInPage,
    cookiesOf: site,
    until: ["SAPISID", "__Secure-3PSID"],
    userAgent: browserUA,
  });
  if (gen !== signingIn) throw new Error(t("Another sign-in started"));
  const me = await accountOf(session);
  if (!me) throw new Error(t("YouTube Music didn't take that sign-in: try again"));
  if (gen !== signingIn) throw new Error(t("Another sign-in started"));
  keepSession(session, me, "");
  return me;
}

// A session read from a browser goes on there, and Google renews its cookies
// as it's used, so the one kept here can end before the browser's does: it's
// read from there again, once, before giving up on it.
// It's taken only for the same account, as another may have signed in there
// since, and not once this session ended, as on signing out meanwhile.
let refreshing = null;
let refreshingGen = -1;
let sessionGen = 0;
async function refreshSession() {
  const spec = host.storage.get("cookieFrom");
  const handle = host.storage.get("accountId");
  if (!spec || !handle) return false;
  const gen = sessionGen;
  if (refreshingGen !== gen) refreshing = null;
  refreshingGen = gen;
  refreshing ||= (async () => {
    const session = await browserSession(spec);
    if (!session || session === cookie()) return false;
    const me = await accountOf(session);
    if (!me || me.handle !== handle || gen !== sessionGen) return false;
    host.storage.set("cookie", session);
    likedSet = null;
    return true;
  })()
    .catch(() => false)
    .finally(() =>
      setTimeout(() => {
        if (refreshingGen === gen) refreshing = null;
      }, 60000),
    );
  return refreshing;
}

export function signOut() {
  signingIn++;
  endSession();
}

// What's kept of a session goes with it.
function endSession() {
  sessionGen++;
  host.storage.remove("cookie");
  host.storage.remove("cookieFrom");
  host.storage.remove("accountId");
  likedSet = null;
}

// Pages.

// Shelves whose purpose is explicitly revisiting songs the listener already knows.
const revisitShelf = /listen again|forgotten favorites|from your library|replay|再听一遍|老歌重温|重温|最近播放|资料库/i;

function recentPlayedIds() {
  const saved = host.storage.get("recentPlayed");
  const list = Array.isArray(saved) ? saved.filter((x) => typeof x === "string" && x) : [];
  const last = host.storage.get("lastPlayed");
  if (typeof last === "string" && last && !list.includes(last)) {
    list.unshift(last);
  }
  return list;
}

function recordLocalPlayed(id) {
  if (!id) return;
  host.storage.set("lastPlayed", id);
  const next = [id, ...recentPlayedIds().filter((x) => x !== id)].slice(0, 30);
  host.storage.set("recentPlayed", next);
}

// Fetch similar tracks from YouTube Music's automix endpoint for up to a few
// seed video IDs, excluding already-heard or duplicate tracks.
async function similarTracks(seeds, exclude, limit = 12) {
  const seen = new Set(exclude);
  const picked = [];
  for (const seed of seeds) {
    if (!seed || picked.length >= limit) break;
    seen.add(seed);
    try {
      const answer = await call("next", {
        videoId: seed,
        playlistId: `RDAMVM${seed}`,
        isAudioOnly: true,
        enablePersistentPlaylistPanel: true,
        tunerSettingValue: "AUTOMIX_SETTING_NORMAL",
      });
      const candidates = findAll(answer, "playlistPanelVideoRenderer").map(panelTrack);
      for (const tr of candidates) {
        if (!tr.id || seen.has(tr.id)) continue;
        seen.add(tr.id);
        picked.push(tr);
        if (picked.length >= limit) break;
      }
    } catch (e) {
      console.warn(`similarTracks(${seed}): ${e.message}`);
    }
  }
  return picked.length ? await withDurations(picked) : [];
}

export async function home() {
  const answer = await browseId("FEmusic_home");
  const rawSections = await sectionsOf(answer);
  // It comes in a few pages. Two more make a page that's worth scrolling.
  let token = nextToken(findOne(answer, "sectionListRenderer"));
  for (let i = 0; token && i < 2; i++) {
    const more = await call("browse", { continuation: token });
    rawSections.push(...(await sectionsOf(more)));
    token = nextToken(findOne(more, "sectionListContinuation"));
  }

  const recentIds = recentPlayedIds();
  const recentSet = new Set(recentIds);

  // Build a fresh "similar to what you've been listening to" shelf from the
  // user's most recent in-app plays, excluding tracks they just heard.
  let similarSection = null;
  if (recentIds.length > 0) {
    const similar = await similarTracks(recentIds.slice(0, 3), recentSet, 12);
    if (similar.length > 0) {
      similarSection = {
        title: t("Similar to what you've been listening to"),
        more: "",
        tracks: similar,
        albums: [],
        artists: [],
        playlists: [],
      };
    }
  }

  // Deduplicate tracks across recommendation shelves so the same songs don't
  // dominate multiple sections, while keeping explicit revisit shelves intact.
  const seenTracks = new Set(similarSection ? similarSection.tracks.map((tr) => tr.id) : []);
  const sections = [];
  for (const sec of rawSections) {
    if (!sec.tracks.length) {
      sections.push(sec);
      continue;
    }
    const isRevisit = revisitShelf.test(sec.title || "");
    if (isRevisit) {
      for (const tr of sec.tracks) seenTracks.add(tr.id);
      sections.push(sec);
      continue;
    }
    // Prefer fresh tracks not yet shown in earlier shelves and not recently played.
    const fresh = [];
    const fallback = [];
    const localSeen = new Set();
    for (const tr of sec.tracks) {
      if (!tr.id || localSeen.has(tr.id)) continue;
      localSeen.add(tr.id);
      if (seenTracks.has(tr.id)) continue;
      if (recentSet.has(tr.id)) {
        fallback.push(tr);
      } else {
        fresh.push(tr);
      }
    }
    const chosen = fresh.length >= 3 ? fresh : fresh.concat(fallback);
    if (!chosen.length && !sec.albums.length && !sec.artists.length && !sec.playlists.length) {
      continue;
    }
    for (const tr of chosen) seenTracks.add(tr.id);
    sections.push({ ...sec, tracks: chosen });
  }

  if (similarSection) {
    // Place right after the leading revisit shelf if one exists, otherwise first.
    const insertAt = sections.length > 0 && revisitShelf.test(sections[0].title || "") ? 1 : 0;
    sections.splice(insertAt, 0, similarSection);
  }

  return { title: t("Home"), sections };
}

export async function browse({ page }) {
  const ids = { charts: ["FEmusic_charts", "Charts"], new: ["FEmusic_new_releases", "New Releases"] };
  const known = ids[page];
  if (known) return { title: t(known[1]), sections: await sectionsOf(await browseId(known[0])) };
  throw fail("unavailable", t("no such page"));
}

// Search. Each kind has its filter, which the website sends in this form.

const filters = {
  tracks: "EgWKAQIIAWoMEA4QChADEAQQCRAF",
  albums: "EgWKAQIYAWoMEA4QChADEAQQCRAF",
  artists: "EgWKAQIgAWoMEA4QChADEAQQCRAF",
  playlists: "EgeKAQQoAEABagwQDhAKEAMQBBAJEAU%3D",
};

export async function search({ query, kind, offset }) {
  const filter = filters[kind];
  if (!filter) return { [kind]: [], more: false };
  const key = `search\0${kind}\0${query}`;
  const token = pageToken(key, offset);
  if (offset > 0 && !token) return { [kind]: [], more: false };
  const answer = await call("search", token ? { continuation: token } : { query, params: decodeURIComponent(filter) });
  const { items, token: next } = rowsOf(answer);
  const single = { tracks: "track", albums: "album", artists: "artist", playlists: "playlist" }[kind];
  const found = ofKind(items, single);
  if (kind === "tracks") await withDurations(found);
  return { [kind]: found, more: keepToken(key, offset + found.length, next) };
}

export async function suggest({ query }) {
  const r = await call("music/get_search_suggestions", { input: query });
  return findAll(r, "searchSuggestionRenderer").map((s) => textOf(s.suggestion)).filter(Boolean);
}

// Albums and artists.

function headerOf(answer) {
  return findOne(answer, "musicResponsiveHeaderRenderer") || findOne(answer, "musicDetailHeaderRenderer") || {};
}

async function albumPage({ id }) {
  const answer = await browseId(id);
  const header = headerOf(answer);
  const credits = creditsOf([...(header.straplineTextOne?.runs || []), ...(header.subtitle?.runs || [])]);
  const album = {
    id,
    name: textOf(header.title),
    imageUrl: imageOf(header.thumbnail),
    artists: credits.artists,
    released: textOf(header.subtitle).match(/\b\d{4}\b/)?.[0],
  };
  const shelf = findOne(answer, "musicShelfRenderer");
  const tracks = ofKind(itemsOf(shelf?.contents), "track").map((t) => ({
    ...t,
    // An album's rows only name who's on them if that's someone else.
    artists: t.artists.length ? t.artists : album.artists,
    album: { id, name: album.name, imageUrl: album.imageUrl },
  }));
  return { album, tracks: await withDurations(tracks) };
}

// The shelf of an artist's singles and EPs, by its title in either language.
const singlesShelf = /single|\bEPs?\b|单曲|迷你专辑/i;

async function artistPage({ id }) {
  const answer = await browseId(id);
  const header = findOne(answer, "musicImmersiveHeaderRenderer") || findOne(answer, "musicVisualHeaderRenderer") || {};
  const sections = await sectionsOf(answer);
  // Their top songs come first, five of them, with a page of the rest; the
  // shelves of videos and live performances after them aren't songs.
  const top = sections.find((s) => s.tracks.length);
  let tracks = top?.tracks || [];
  if (top?.more) {
    try {
      const all = ofKind(rowsOf(await browseId(top.more)).items, "track");
      if (all.length) tracks = await withDurations(all);
    } catch {
      // The five on their page do.
    }
  }
  // Their albums, and on a shelf of their own, their singles and EPs, which
  // say so but on the artist's page only by the shelf they're on.
  const albums = sections.flatMap((s) => {
    const kind = singlesShelf.test(s.title) ? "single" : "album";
    return s.albums.map((a) => ({ ...a, kind: a.kind || kind }));
  });
  return {
    artist: { id, name: textOf(header.title), imageUrl: imageOf(header.thumbnail || header.foregroundThumbnail) },
    tracks,
    albums,
  };
}

export { albumPage as album, artistPage as artist };

// Playlists and the library.

// A long playlist comes in pages: this many is thousands of songs.
const pagesAtMost = 30;

async function tracksOfAll(answer, pages = pagesAtMost) {
  const out = [];
  let { items, token } = rowsOf(answer);
  out.push(...ofKind(items, "track"));
  for (let i = 0; token && i < pages; i++) {
    ({ items, token } = rowsOf(await call("browse", { continuation: token })));
    out.push(...ofKind(items, "track"));
  }
  return out;
}

async function playlistPage({ id }) {
  const answer = await browseId(`VL${id}`);
  const header = headerOf(answer);
  // A mix, as the home page's Supermix is, goes on for as long as it's asked,
  // more of it the same songs again: its 30 pages took as long as the app
  // waits. Its first hundred are what the website shows before it's scrolled.
  const tracks = await withDurations(await tracksOfAll(answer, id.startsWith("RD") ? 0 : pagesAtMost));
  return {
    id,
    name: textOf(header.title),
    imageUrl: imageOf(header.thumbnail),
    description: textOf(findOne(header.description, "description") || header.description),
    owner: textOf(header.straplineTextOne),
    trackCount: tracks.length,
    tracks,
  };
}
export { playlistPage as playlist };

// The app loads this for its sidebar as it starts: no account is no playlists,
// rather than asking someone who's only browsing to sign in.
export async function playlists() {
  if (!cookie()) return [];
  const items = (await sectionsOf(await browseId("FEmusic_liked_playlists"))).flatMap((s) => s.playlists);
  // Liked Music has an entry of its own, and episodes for later aren't songs.
  return items.filter((p) => p.id !== "LM" && p.id !== "SE").map((p) => ({ ...p, saved: true }));
}

export async function liked({ offset }) {
  needAccount();
  const token = pageToken("liked", offset);
  if (offset > 0 && !token) return { tracks: [], more: false };
  const answer = token ? await call("browse", { continuation: token }) : await browseId("VLLM");
  const { items, token: next } = rowsOf(answer);
  const tracks = await withDurations(ofKind(items, "track"));
  return { tracks, more: keepToken("liked", offset + tracks.length, next) };
}

// The service can't say of many songs at once which are liked, so the first few
// pages of liked songs answer, for a few minutes at a time.
let likedSet = null;
let likedAt = 0;
const likedFor = 5 * 60 * 1000;

async function likedIds() {
  if (likedSet && Date.now() - likedAt < likedFor) return likedSet;
  const set = new Set();
  let { items, token } = rowsOf(await browseId("VLLM"));
  for (let i = 0; ; i++) {
    for (const t of ofKind(items, "track")) set.add(t.id);
    if (!token || i >= 5) break;
    ({ items, token } = rowsOf(await call("browse", { continuation: token })));
  }
  likedSet = set;
  likedAt = Date.now();
  return set;
}

export async function isLiked({ ids }) {
  const set = cookie() ? await likedIds() : new Set();
  return Object.fromEntries(ids.map((id) => [id, set.has(id)]));
}

export async function like({ id, on }) {
  needAccount();
  await call(on ? "like/like" : "like/removelike", { target: { videoId: id } });
  if (likedSet) {
    if (on) likedSet.add(id);
    else likedSet.delete(id);
  }
}

export async function recent() {
  if (!cookie()) return [];
  const sections = await sectionsOf(await browseId("FEmusic_history"));
  return sections.flatMap((s) => s.tracks).slice(0, 50);
}

// Radio: songs like the one last played.

const radio = { id: "radio", name: "Radio", description: "Songs like the one you played last." };

export function stations() {
  return [radio];
}

// What's played also goes in your history on YouTube Music, which its
// recommendations are made from, as its own player would put it there.
export async function played({ id }) {
  recordLocalPlayed(id);
  if (!cookie()) return;
  try {
    await report(id);
  } catch (e) {
    console.warn(`reporting ${id} as played: ${e.message}`);
  }
}

function trackingUrl(raw) {
  if (!raw) return null;
  const url = new URL(raw);
  // The session goes with it, so it goes to YouTube alone.
  if (url.protocol !== "https:" || !/(^|\.)youtube\.com$/.test(url.hostname)) {
    throw new Error(`not sending your session to ${url.hostname}`);
  }
  return url;
}

async function report(id) {
  const body = { videoId: id, playbackContext: { contentPlaybackContext: { signatureTimestamp: 20073 } } };
  // WEB returns playbackTracking reliably; WEB_REMIX often responds UNPLAYABLE
  // without a live browser session, so keep it only as a fallback.
  let r = await call("player", body, web);
  if (!r.playbackTracking?.videostatsPlaybackUrl?.baseUrl) {
    r = await call("player", body, remix);
  }
  const pbUrl = trackingUrl(r.playbackTracking?.videostatsPlaybackUrl?.baseUrl);
  if (!pbUrl) throw new Error(t("YouTube gave no address to report it to"));
  const cpn = playbackNonce();
  pbUrl.searchParams.set("ver", "2");
  pbUrl.searchParams.set("c", "WEB_REMIX");
  pbUrl.searchParams.set("cpn", cpn);
  const res = await fetch(pbUrl.href, {
    headers: { "user-agent": webUA, referer: `${site}/`, ...authHeaders(pbUrl.origin) },
  });
  if (!res.ok) throw new Error(`${res.status}`);

  // Also send a watchtime ping so YouTube Music reliably records the track in
  // FEmusic_history and uses it for recommendations.
  const wtRaw = r.playbackTracking?.videostatsWatchtimeUrl?.baseUrl;
  if (wtRaw) {
    try {
      const wtUrl = trackingUrl(wtRaw);
      wtUrl.searchParams.set("ver", "2");
      wtUrl.searchParams.set("c", "WEB_REMIX");
      wtUrl.searchParams.set("cpn", cpn);
      wtUrl.searchParams.set("st", "0");
      wtUrl.searchParams.set("et", "30");
      wtUrl.searchParams.set("cmt", "30");
      wtUrl.searchParams.set("state", "playing");
      await fetch(wtUrl.href, {
        headers: { "user-agent": webUA, referer: `${site}/`, ...authHeaders(wtUrl.origin) },
      });
    } catch (e) {
      console.warn(`reporting watchtime for ${id}: ${e.message}`);
    }
  }
}

// The 16 characters a player sends to tell one playback from another.
function playbackNonce() {
  const alphabet = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_";
  let out = "";
  for (let i = 0; i < 16; i++) out += alphabet[Math.floor(Math.random() * 64)];
  return out;
}

function panelTrack(v) {
  const credits = creditsOf(v.longBylineText?.runs);
  credits.duration = msOf(textOf(v.lengthText));
  return trackFrom(v.videoId, textOf(v.title), credits, imageOf(v.thumbnail));
}

// Session-scoped dedupe and drift state for Radio so consecutive refills keep
// exploring similar music instead of repeating the same tracks.
const stationSeen = [];
const stationSeenSet = new Set();
let stationLastInputSeed = "";
let stationDriftSeed = "";

function markStationSeen(ids) {
  for (const id of ids) {
    if (!id || stationSeenSet.has(id)) continue;
    stationSeen.push(id);
    stationSeenSet.add(id);
  }
  while (stationSeen.length > 200) {
    stationSeenSet.delete(stationSeen.shift());
  }
}

// Each batch starts from what's playing by then, so a radio drifts as a radio
// does. With nothing played yet, the first song of Home will do. Nothing to go
// on is an empty batch, which the app asks again for: Home isn't the same each time.
export async function stationNext() {
  const lastPlayed = host.storage.get("lastPlayed") || "";
  let seed = "";
  if (lastPlayed && lastPlayed !== stationLastInputSeed) {
    seed = lastPlayed;
    stationLastInputSeed = lastPlayed;
  } else if (stationDriftSeed) {
    seed = stationDriftSeed;
  } else {
    seed = lastPlayed;
  }
  if (!seed) {
    const { sections } = await home();
    seed = sections.flatMap((s) => s.tracks)[0]?.id;
    if (!seed) return [];
  }
  const answer = await call("next", {
    videoId: seed,
    playlistId: `RDAMVM${seed}`,
    isAudioOnly: true,
    enablePersistentPlaylistPanel: true,
    tunerSettingValue: "AUTOMIX_SETTING_NORMAL",
  });
  const recentSet = new Set(recentPlayedIds());
  const raw = findAll(answer, "playlistPanelVideoRenderer").map(panelTrack);
  const fresh = [];
  const fallback = [];
  const batchSeen = new Set([seed]);
  for (const tr of raw) {
    if (!tr.id || batchSeen.has(tr.id)) continue;
    batchSeen.add(tr.id);
    if (!stationSeenSet.has(tr.id) && !recentSet.has(tr.id)) {
      fresh.push(tr);
    } else if (!stationSeenSet.has(tr.id)) {
      fallback.push(tr);
    }
  }
  const picked = fresh.length >= 5 ? fresh : fresh.concat(fallback);
  const out = picked.length ? picked : raw.filter((tr) => tr.id && tr.id !== seed);
  markStationSeen([seed, ...out.map((tr) => tr.id)]);
  if (out.length > 0) {
    stationDriftSeed = out[Math.min(out.length - 1, 7)].id;
  }
  return out;
}

// Lyrics, which the app only shows when they're timed. Better Lyrics times each
// word, where YouTube times each line, so it goes first, and YouTube's are there
// for what it doesn't have.

export async function lyrics({ id }) {
  const next = await call("next", { videoId: id, isAudioOnly: true }, android);
  const playing = findAll(next, "playlistPanelVideoRenderer").find((v) => v.videoId === id);
  const [better, own] = await Promise.allSettled([
    playing ? betterLyrics(panelTrack(playing)) : null,
    youtubeLyrics(next),
  ]);
  if (better.status === "rejected") console.warn(`Better Lyrics: ${better.reason?.message}`);
  if (better.value?.lines.length) return better.value;
  if (own.status === "rejected") throw own.reason;
  return own.value;
}

// Better Lyrics answers only for songs it has kept, and says so with a status:
// none, not kept, or too busy are all no lyrics.
async function betterLyrics(track) {
  const query = new URLSearchParams({ s: track.name, a: track.artists.map((a) => a.name).join(", ") });
  if (track.album.name) query.set("al", track.album.name);
  if (track.duration) query.set("d", String(Math.round(track.duration / 1000)));
  const res = await fetch(`https://api.betterlyrics.org/getLyrics?${query}`, {
    headers: { "user-agent": "MyGo Music (https://github.com/egoist/mygo-music)" },
  });
  if (!res.ok) return null;
  const lines = linesOfTTML((await res.json()).ttml || "");
  return lines.length ? { lines } : null;
}

const entities = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const unescapeXML = (s) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (all, e) =>
    e[0] !== "#" ? (entities[e] ?? all) : String.fromCodePoint(e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : Number(e.slice(1))),
  );

// A time as TTML writes it, such as 1:02.500 or 62.5, in milliseconds.
function clockOf(value) {
  if (!value) return null;
  const parts = value.trim().replace(/s$/, "").split(":");
  if (parts.length > 3 || parts.some((p) => p === "" || !(Number(p) >= 0))) return null;
  return Math.round(parts.reduce((sum, p) => sum * 60 + Number(p), 0) * 1000);
}

const attrOf = (attrs, name) => attrs.match(new RegExp(`\\s${name}="([^"]*)"`))?.[1];

// The lines of a TTML document: each <p> is a line, and each <span> in it with a
// time is a word, or part of one. The text between them is the spacing, which
// goes with the word before it. A span with no time only groups others, such
// as background vocals, and its words are the line's own.
function linesOfTTML(ttml) {
  const lines = [];
  for (const [, pAttrs, body] of ttml.matchAll(/<p\b([^>]*)>([\s\S]*?)<\/p>/g)) {
    const words = [];
    let text = "";
    let lead = ""; // what comes before the first word
    let word = null; // the word being read, and how many spans deep in it
    let depth = 0;
    for (const [, close, name, attrs, chars] of body.matchAll(/<(\/?)([\w:.-]+)([^>]*?)\/?>|([^<]+)/g)) {
      if (chars !== undefined) {
        const s = unescapeXML(chars);
        text += s;
        if (word) word.text += s;
        else if (words.length) words[words.length - 1].text += s;
        else lead += s;
        continue;
      }
      if (name !== "span") continue;
      if (close) {
        if (word && --depth === 0) {
          words.push(word);
          word = null;
        }
      } else if (word) {
        depth++;
      } else {
        const start = clockOf(attrOf(attrs, "begin"));
        if (start === null) continue;
        word = { start, end: clockOf(attrOf(attrs, "end")) ?? start, text: lead.trimStart() };
        lead = "";
        depth = 1;
      }
    }
    const start = clockOf(attrOf(pAttrs, "begin")) ?? words[0]?.start;
    const end = clockOf(attrOf(pAttrs, "end")) ?? words[words.length - 1]?.end ?? 0;
    text = text.replace(/\s+/g, " ").trim();
    // A line with no time can't be followed.
    if (text && start != null) lines.push({ start, end, text, words: words.length ? words : undefined });
  }
  return lines;
}

async function youtubeLyrics(next) {
  const lyricsId = findAll(next, "browseId").find((b) => /^MPLY/.test(b));
  if (!lyricsId) return { lines: [] };
  const r = await call("browse", { browseId: lyricsId }, android);
  const timed = findOne(r, "timedLyricsData") || [];
  return {
    lines: timed
      .filter((l) => l.lyricLine)
      .map((l) => ({
        start: Number(l.cueRange?.startTimeMilliseconds) || 0,
        end: Number(l.cueRange?.endTimeMilliseconds) || 0,
        text: l.lyricLine,
      })),
  };
}

// Playing.

const installed = {};

// GUI apps don't get a shell's PATH, so where Homebrew installs programs is
// tried too. Those are the places the process permission in plugin.json names,
// so a new one goes there as well. Starting one is the only way a plugin can
// tell it's there.
async function program(name, versionFlag) {
  if (installed[name]) return installed[name];
  const places = [name, `/opt/homebrew/bin/${name}`, `/usr/local/bin/${name}`];
  for (const path of places) {
    try {
      const proc = host.spawn(path, [versionFlag]);
      proc.closeStdin();
      while ((await proc.readLine()) !== null) {}
      if ((await proc.wait()) === 0) {
        installed[name] = path;
        return path;
      }
    } catch (e) {
      if (/allowed/.test(e.message)) {
        throw fail("setup", t("Allow YouTube Music to start programs in its settings"));
      }
    }
  }
  return null;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Where a track's audio is, and how loud it is. Its address lasts for hours.
const located = new Map();
const locatedFor = 60 * 60 * 1000;

const childPath = (dir, name) => `${String(dir).replace(/[\\/]+$/, "")}/${name}`;

// The YMusic way: a headless browser opens the track's page, and the page's
// own player data and SABR request are used to fetch the audio alone (an
// audio-only SABR stream) — no ads are ever played, and nothing has to be
// signed. headless.mjs is the little Node program that drives the browser.
async function throughHeadless(id) {
  const node = await program("node", "--version");
  if (!node) throw new Error(t("Node.js 22 or newer is needed for the headless player"));
  const file = childPath(host.dataDir, `audio-${id}.webm`);
  const args = [childPath(host.dir, "headless.mjs"), id, file];
  const browser = (host.setting("browserPath") || "").trim();
  if (browser) args.push("--browser", browser);
  const proc = host.spawn(node, args);
  proc.closeStdin();
  let done = null;
  for (let line; (line = await proc.readLine()) !== null; ) {
    if (line.startsWith("ok ")) done = JSON.parse(line.slice(3));
  }
  const code = await proc.wait();
  if (code !== 0 || !done) {
    const said = (proc.errorOutput() || "").trim().split("\n").filter(Boolean).pop() || "";
    throw new Error(said.replace(/^headless:\s*/, "") || t("the headless player stopped"));
  }
  return { file, gain: done.gain, direct: true, web: true };
}

async function locate(id) {
  const known = located.get(id);
  if (known && Date.now() - known.at < locatedFor) return known;
  let found;
  try {
    found = await throughHeadless(id);
  } catch (e) {
    console.warn(`playing ${id} as a headless browser: ${e.message}`);
    found = await secondChoice(id);
  }
  found.at = Date.now();
  located.set(id, found);
  return found;
}

// What plays a track when the headless browser can't: the Vision Pro app's
// direct audio, or yt-dlp, signed in from a browser.
async function secondChoice(id) {
  let found;
  try {
    found = await direct(id);
  } catch (e) {
    // What YouTube won't play, yt-dlp can't either, but for what it keeps for
    // Premium: the Vision Pro's app asks as a visitor, and yt-dlp, with the
    // session, as its member.
    if (e.code === "unavailable" && !(cookie() && /premium/i.test(e.message))) throw e;
    console.warn(`finding ${id}'s audio: ${e.message}`);
    visitor = "";
    found = await throughYtdlp(id, e);
  }
  return found;
}

// A visit gets an ID before it's given any audio, or it's asked if it's a bot.
let visitor = "";

async function visitorData() {
  if (visitor) return visitor;
  const r = await call("visitor_id", {}, { ...remix, anonymous: true });
  visitor = r.responseContext?.visitorData || "";
  if (!visitor) throw new Error(t("YouTube gave this visit no ID"));
  return visitor;
}

// The audio of the highest bit rate, as yt-dlp picks it: in the track's own
// language, and as it was mixed, rather than the copy with its range
// compressed, which YouTube lists beside it.
async function direct(id) {
  const r = await call("player", { videoId: id, contentCheckOk: true, racyCheckOk: true }, visionOS(await visitorData()));
  const status = r.playabilityStatus || {};
  if (status.status !== "OK") {
    const why = status.reason || `YouTube says ${status.status || "nothing"} of this`;
    throw status.status === "UNPLAYABLE" || status.status === "ERROR" ? fail("unavailable", why) : new Error(why);
  }
  // A live stream, as the stations of the home page's "Listen together" are,
  // gives its audio in pieces at addresses that each need the piece's number,
  // which ffmpeg can't read as one file. Its HLS playlist it reads as it goes.
  const hls = r.streamingData?.hlsManifestUrl;
  if (r.videoDetails?.isLive && hls) {
    return { url: await liveAudio(hls), http_headers: { "User-Agent": webUA }, direct: true };
  }
  let best = null;
  for (const f of r.streamingData?.adaptiveFormats || []) {
    if (!f.mimeType?.startsWith("audio/") || !f.url || f.isDrc) continue;
    if (f.audioTrack && !f.audioTrack.audioIsDefault) continue;
    if (!best || f.bitrate > best.bitrate) best = f;
  }
  if (!best) throw new Error(t("YouTube listed no audio to play as it is"));
  return { url: best.url, http_headers: { "User-Agent": webUA }, gain: gainOf(r.playerConfig?.audioConfig), direct: true };
}

// A live stream's playlist of its audio alone, in AAC rather than the HE-AAC
// of its smallest videos. Given the playlist of all of them, ffmpeg tries each
// video before it starts, which takes it seconds.
async function liveAudio(manifest) {
  const res = await fetch(manifest, { headers: { "user-agent": webUA } });
  if (!res.ok) throw new Error(`hls: ${res.status}`);
  const lines = (await res.text()).split("\n").map((l) => l.trim());
  const attr = (line, name) => line.match(new RegExp(`${name}="([^"]*)"`))?.[1] || "";
  const audio = {};
  lines.filter((l) => l.startsWith("#EXT-X-MEDIA:") && /TYPE=AUDIO/.test(l)).forEach((l) => (audio[attr(l, "GROUP-ID")] = attr(l, "URI")));
  const groups = Object.keys(audio).filter((g) => audio[g]);
  const plain = lines.find((l) => l.startsWith("#EXT-X-STREAM-INF:") && /mp4a\.40\.2/.test(attr(l, "CODECS")) && audio[attr(l, "AUDIO")]);
  return (plain && audio[attr(plain, "AUDIO")]) || audio[groups[groups.length - 1]] || manifest;
}

// The app's gain is ReplayGain's, which brings a track to -18 LUFS, and YouTube
// says how loud a track is.
function gainOf(audio) {
  const lkfs = audio?.trackAbsoluteLoudnessLkfs ?? audio?.perceptualLoudnessDb;
  if (typeof lkfs !== "number" || !lkfs) return undefined;
  return Math.round((-18 - lkfs) * 100) / 100;
}

// The cookie goes to yt-dlp on its standard input, as anyone on this machine can
// read the arguments of a program.
function ytdlpConfig() {
  const c = cookie();
  return c ? `--add-headers "Cookie:${c.replace(/[\\"]/g, "\\$&")}"\n` : "";
}

const ytdlpTimeout = 25000;

// yt-dlp finds the audio as YouTube's website does, which takes it a few
// seconds, and a JavaScript runtime to work out YouTube's challenges. Without
// it, what went wrong without it stands.
async function throughYtdlp(id, why) {
  const ytdlp = await program("yt-dlp", "--version");
  if (!ytdlp) throw why;
  const args = [
    "--config-locations", "-",
    "--no-warnings", "--no-playlist", "--no-progress",
    ...whatYtdlpAsks(),
    "--print", "%(.{url,http_headers})j",
  ];
  for (const runtime of ["deno", "node", "bun"]) {
    const path = await program(runtime, "--version");
    if (path) {
      args.push("--js-runtimes", `${runtime}:${path}`);
      break;
    }
  }
  args.push(`https://www.youtube.com/watch?v=${id}`);

  const proc = host.spawn(ytdlp, args);
  proc.write(ytdlpConfig());
  proc.closeStdin();
  const timer = setTimeout(() => proc.kill(), ytdlpTimeout);
  const lines = [];
  for (let line; (line = await proc.readLine()) !== null; ) lines.push(line);
  const code = await proc.wait();
  clearTimeout(timer);
  if (code !== 0 || !lines.length) throw ytdlpFailure(proc.errorOutput());
  return { ...JSON.parse(lines[lines.length - 1]), direct: false };
}

// Which of YouTube's apps yt-dlp asks as, and for what. Signed out, its own
// choice works, and the audio alone, as one file. With a session it asks as the
// embedded player, whose addresses YouTube now turns down with no token from
// its JavaScript, which yt-dlp can't make. Safari's are good, but only as HLS,
// with video: at 360p, its audio is the AAC YouTube has on its own.
function whatYtdlpAsks() {
  if (!cookie()) {
    return ["--extractor-args", "youtube:skip=hls,dash", "--format", "bestaudio[protocol^=http]/bestaudio"];
  }
  return [
    "--extractor-args", "youtube:player_client=web_safari",
    "--format", "bestaudio[protocol^=m3u8]/93/94/92/95/91",
  ];
}

function ytdlpFailure(output) {
  const said = output.split("\n").reverse().find((l) => l.startsWith("ERROR:")) || output.trim() || "yt-dlp stopped";
  const why = said.replace(/^ERROR:\s*(\[[^\]]*\]\s*)?(\S+:\s*)?/, "");
  if (/not a bot|sign in|cookies/i.test(why)) {
    return fail("signIn", cookie() ? t("YouTube turned down your session: sign in again") : t("YouTube asks you to sign in to play this"));
  }
  if (/unavailable|private|removed|not available|premium/i.test(why)) return fail("unavailable", why);
  return new Error(why);
}

// YouTube's own player asks for its audio a piece at a time, and serves one
// request for all of it slowly. An older ffmpeg can't ask that way.
let ranged = null;

async function asksInPieces(ffmpeg) {
  if (ranged !== null) return ranged;
  const proc = host.spawn(ffmpeg, ["-hide_banner", "-h", "protocol=http"]);
  proc.closeStdin();
  let found = false;
  for (let line; (line = await proc.readLine()) !== null; ) found ||= line.includes("-request_size");
  await proc.wait();
  return (ranged = found);
}

// ffmpeg serves the MP3 itself, to the one request that comes for it, and so
// lets the track start before all of it is there. No more than a few wait at a
// time, for what was skipped before it was ever asked for.
const serving = [];
const servingAtMost = 3;
const servedWithin = 10 * 60 * 1000;

function stopWaiting() {
  while (serving.length >= servingAtMost) serving.shift().kill();
}

async function serve(source, bitRate) {
  const ffmpeg = await program("ffmpeg", "-version");
  // Not "setup": that takes the listener to the plugin's settings, to fill in
  // what it asks for, and there's nothing there that installs ffmpeg (#3).
  // An error the app doesn't know it shows in the plugin's own words.
  if (!ffmpeg) {
    throw fail("noFfmpeg", t("YouTube Music plays through ffmpeg: install it with Homebrew, or so that it's on the PATH"));
  }
  const pieces = await asksInPieces(ffmpeg);
  stopWaiting();
  const headers = source.http_headers || {};
  const port = 20000 + Math.floor(Math.random() * 40000);
  // The headless player leaves the audio in a file already, which ffmpeg reads
  // as it is; a fetched address is read over HTTP with the newer flags.
  const remote = !source.file;
  const proc = host.spawn(ffmpeg, [
    "-nostdin", "-hide_banner", "-nostats",
    ...(remote
      ? [
          "-reconnect", "1", "-reconnect_streamed", "1", "-reconnect_delay_max", "5",
          "-rw_timeout", "15000000",
          ...(pieces ? ["-request_size", String(10 << 20)] : []),
          ...(headers["User-Agent"] ? ["-user_agent", headers["User-Agent"]] : []),
        ]
      : []),
    "-i", source.file || source.url,
    "-vn", "-c:a", "libmp3lame", "-b:a", `${bitRate}k`, "-id3v2_version", "0", "-write_xing", "0",
    "-f", "mp3", "-listen", "1", `http://127.0.0.1:${port}/`,
  ]);
  proc.closeStdin();
  let stopped = false;
  serving.push(proc);
  const timer = setTimeout(() => proc.kill(), servedWithin);
  proc.wait().then(() => {
    stopped = true;
    clearTimeout(timer);
    const at = serving.indexOf(proc);
    if (at >= 0) serving.splice(at, 1);
  });
  // It says what it's reading right before it opens the port. Trying the port
  // isn't a way to find out: it would take the one request ffmpeg answers.
  const until = Date.now() + 15000;
  while (!proc.errorOutput().includes("Input #0")) {
    if (stopped) throw new Error(`ffmpeg stopped: ${proc.errorOutput().trim().split("\n").pop()}`);
    if (Date.now() > until) {
      proc.kill();
      throw new Error(t("the audio didn't start in time"));
    }
    await sleep(30);
  }
  // Once the request for it has come, it no longer waits, and has as long as
  // it's listened to: a live stream goes on for hours. It writes out what it
  // serves right as it starts serving it.
  (async () => {
    while (!stopped && !proc.errorOutput().includes("Output #0")) await sleep(500);
    if (stopped) return;
    clearTimeout(timer);
    const at = serving.indexOf(proc);
    if (at >= 0) serving.splice(at, 1);
  })();
  await sleep(100);
  return `http://127.0.0.1:${port}/`;
}

export async function stream({ id, quality }) {
  const kbps = quality === "standard" ? 128 : 192;
  let source = await locate(id);
  let url;
  try {
    url = await serve(source, kbps);
  } catch (e) {
    // An address may stop working before it said it would, and YouTube now and
    // then turns down one it just gave out: yt-dlp may find one that works.
    located.delete(id);
    if (!source.direct || e.code === "setup" || e.code === "noFfmpeg") throw e;
    console.warn(`playing ${id} as YouTube gave it: ${e.message}`);
    source = { ...(await throughYtdlp(id, e)), gain: source.gain, at: Date.now() };
    url = await serve(source, kbps);
    located.set(id, source);
  }
  return {
    url,
    type: "mp3",
    quality: kbps === 128 ? "standard" : "high",
    bitRate: kbps * 1000,
    gain: source.gain,
  };
}
