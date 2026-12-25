// NetEase Cloud Music standalone lyrics plugin for MyGo Music.
// Looks up timed lyrics and Chinese translations for tracks from any source
// by name, artists, and duration.

const webUA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const neteaseHeaders = {
  referer: "https://music.163.com/",
  "user-agent": webUA,
};

// A name as it's compared: without what's in brackets, such as (feat. ...) or
// (Remastered), and without spaces, marks or case.
const plainName = (s) =>
  (s || "")
    .toLowerCase()
    .replace(/[(（\[【][^)）\]】]*[)）\]】]/g, "")
    .replace(/[\s\p{P}\p{S}]/gu, "");

// How well a song NetEase found matches the track: 0 for one that isn't it.
function neteaseMatch(song, track) {
  const name = plainName(track.name);
  const found = plainName(song.name);
  if (!name || !found) return 0;
  const same = name === found || name.includes(found) || found.includes(name);
  const off = track.duration ? Math.abs((song.dt || 0) - track.duration) : 0;
  // NetEase writes Chinese names in simplified characters where other sources
  // may have traditional ones: a name of the same length, with enough of its
  // characters the same, of a song just as long.
  const theirs = [...found];
  const variant =
    !same &&
    /\p{Script=Han}/u.test(name) &&
    [...name].length === theirs.length &&
    [...name].filter((c, i) => c === theirs[i]).length >= theirs.length * 0.4 &&
    off <= 1500;
  if (!same && !variant) return 0;
  if (off > 3000) return 0;

  // A video's title often names who sings in brackets, as 【初音ミク】, where
  // its artist is only the channel that put it up.
  const inBrackets = [...(track.name || "").matchAll(/[(（\[【]([^)）\]】]*)[)）\]】]/g)].map((m) => m[1]);
  const trackArtists = Array.isArray(track.artists) ? track.artists : [];
  const artists = [...trackArtists.map((a) => (typeof a === "string" ? a : a?.name)), ...inBrackets]
    .map(plainName)
    .filter(Boolean);
  const others = (song.ar || []).map((a) => plainName(a.name)).filter(Boolean);
  const sameArtist = artists.some((a) => others.some((b) => a === b || a.includes(b) || b.includes(a)));

  // Without duration, require artist match to avoid grabbing unrelated tracks.
  if (!track.duration && !sameArtist) return 0;
  // Artists are often written differently there, in another script even: a
  // song of the same name and length to within a second or so is still it.
  if (!sameArtist && off > 1500) return 0;
  return (name === found ? 2 : 1) + (sameArtist ? 2 : 0) + (off <= 1000 ? 1 : 0);
}

export async function lyricsFor(track) {
  if (!track?.name) return null;
  // Without what's in brackets, which NetEase's search takes for words of
  // the name: a video's title has the likes of 【初音ミク】 around it.
  const name = track.name.replace(/[(（\[【][^)）\]】]*[)）\]】]/g, " ").trim() || track.name;
  const firstArtist = Array.isArray(track.artists)
    ? typeof track.artists[0] === "string"
      ? track.artists[0]
      : track.artists[0]?.name || ""
    : "";
  // By its name and artist, and then by its name alone: the artist of a video
  // is often the channel it's on, which NetEase knows nothing of.
  const queries = [`${name} ${firstArtist}`.trim(), name];

  let best = null;
  let bestScore = 0;
  for (const query of [...new Set(queries)]) {
    const search = await fetch("https://music.163.com/api/cloudsearch/pc", {
      method: "POST",
      headers: { ...neteaseHeaders, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ s: query, type: "1", offset: "0", limit: "20" }).toString(),
    });
    if (!search.ok) continue;
    const data = await search.json();
    for (const song of data.result?.songs || []) {
      const score = neteaseMatch(song, track);
      if (score > bestScore) [best, bestScore] = [song, score];
    }
    if (best) break;
  }
  if (!best) return null;

  const res = await fetch(`https://music.163.com/api/song/lyric?id=${best.id}&lv=1&kv=1&tv=-1`, {
    headers: neteaseHeaders,
  });
  if (!res.ok) return null;
  const answer = await res.json();
  const lrc = answer.lrc?.lyric || "";
  if (!/\[\d+:\d+/.test(lrc)) return null;
  return { lrc, translation: answer.tlyric?.lyric || "" };
}
