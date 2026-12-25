# NetEase Lyrics Plugin for MyGo Music

Standalone lyrics provider plugin (`playback: "none"`) that fetches timed lyrics and Chinese translations from NetEase Cloud Music (`music.163.com`) for tracks played from **any** source (YouTube Music, Local files, etc.).

- When the active source has no lyrics, MyGo Music falls back to this plugin.
- When the active source provides timed/word-by-word lyrics without translations (e.g., Better Lyrics), MyGo Music automatically merges NetEase's Chinese translations onto those lines.

## Installation

Copy this folder to MyGo Music's plugins directory:

- macOS: `~/Library/Application Support/MyGo Music/plugins/netease-lyrics`
