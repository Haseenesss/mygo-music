// Headless web player for YouTube Music: opens the track's watch page in a
// headless Chrome-family browser, takes the page's own player response (the
// same one its player uses), and fetches the audio the way the web player does:
// an audio-only SABR stream from googlevideo. No ads are ever requested, and no
// signature or PO token has to be worked out by us — the page's own player
// data and its ustreamer config are what the requests carry.
//
//   node headless.mjs <videoId> <outFile> [--browser <path>] [--timeout <ms>] [--deadline <ms>]
//
// Prints `progress <0-100>` lines and finally `ok <json>` on stdout; failures
// go to stderr and exit non-zero. Needs Node 22+ (global WebSocket).

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import { fileURLToPath } from "node:url";

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";

// ---------- protobuf / UMP ----------

export function varint(n) {
  const out = [];
  let v = BigInt(n);
  while (v > 0x7fn) {
    out.push(Number(v & 0x7fn) | 0x80);
    v >>= 7n;
  }
  out.push(Number(v));
  return Buffer.from(out);
}

export function fieldVarint(num, val) {
  return Buffer.concat([varint(num * 8), varint(val)]);
}

export function fieldBytes(num, buf) {
  return Buffer.concat([varint(num * 8 + 2), varint(buf.length), buf]);
}

function readVarint(buf, i) {
  let v = 0n;
  let shift = 0n;
  while (true) {
    const b = buf[i++];
    v |= BigInt(b & 0x7f) << shift;
    shift += 7n;
    if (!(b & 0x80)) return [Number(v), i];
  }
}

export function parseFields(buf) {
  const out = [];
  let i = 0;
  while (i < buf.length) {
    let tag;
    [tag, i] = readVarint(buf, i);
    const field = tag >> 3;
    const wire = tag & 7;
    if (wire === 0) {
      let v;
      [v, i] = readVarint(buf, i);
      out.push({ field, wire, v });
    } else if (wire === 2) {
      let len;
      [len, i] = readVarint(buf, i);
      out.push({ field, wire, bytes: buf.subarray(i, i + len) });
      i += len;
    } else if (wire === 5) {
      out.push({ field, wire });
      i += 4;
    } else if (wire === 1) {
      out.push({ field, wire });
      i += 8;
    } else break;
  }
  return out;
}

// UMP varint: a UTF-8-like length prefix, not a protobuf varint.
function readUmpVarint(buf, i) {
  const p = buf[i];
  if (p < 0x80) return [p, i + 1];
  if (p < 0xc0) return [(p & 0x3f) + 64 * buf[i + 1], i + 2];
  if (p < 0xe0) return [(p & 0x1f) + 32 * (buf[i + 1] + 256 * buf[i + 2]), i + 3];
  if (p < 0xf0) return [(p & 0x0f) + 16 * (buf[i + 1] + 256 * (buf[i + 2] + 256 * buf[i + 3])), i + 4];
  return [buf[i + 1] + 256 * (buf[i + 2] + 256 * (buf[i + 3] + 256 * buf[i + 4])), i + 5];
}

export function parseUmp(buf) {
  const parts = [];
  let i = 0;
  while (i < buf.length) {
    const [id, i1] = readUmpVarint(buf, i);
    const [size, i2] = readUmpVarint(buf, i1);
    if (i2 + size > buf.length) break;
    parts.push({ id, payload: buf.subarray(i2, i2 + size) });
    i = i2 + size;
  }
  return parts;
}

const formatId = (itag, lmt) => Buffer.concat([fieldVarint(1, itag), fieldVarint(2, lmt)]);

// Audio-only SABR request: field 1 ClientAbrState (28 playerTimeMs, 40 track
// types = 1 audio only), field 3 buffered ranges, field 5 ustreamer config,
// field 16 selected audio format.
export function sabrRequest({ playerTimeMs, itag, lmt, bufferedEnd, firstSeg, lastSeg, ustreamer }) {
  let b = fieldBytes(1, Buffer.concat([fieldVarint(28, playerTimeMs), fieldVarint(40, 1)]));
  if (itag != null) {
    const fmt = formatId(itag, lmt);
    if (bufferedEnd > 0) {
      const range = Buffer.concat([
        fieldBytes(1, fmt),
        fieldVarint(2, 0),
        fieldVarint(3, bufferedEnd),
        fieldVarint(4, firstSeg),
        fieldVarint(5, lastSeg),
      ]);
      b = Buffer.concat([b, fieldBytes(3, range)]);
    }
    b = Buffer.concat([b, fieldBytes(16, fmt)]);
  }
  return Buffer.concat([b, fieldBytes(5, ustreamer)]);
}

// Reads one SABR (UMP) response into media headers and their data.
export function readSabrResponse(buf) {
  const parts = parseUmp(buf);
  const headers = new Map();
  const dataById = new Map();
  let protection = 0;
  for (const p of parts) {
    if (p.id === 20) {
      const f = parseFields(p.payload);
      const g = (n) => f.find((x) => x.field === n)?.v;
      const h = { headerId: g(1), itag: g(3), lmt: g(4), isInit: !!g(8), seq: g(9), startMs: g(11), durMs: g(12), clen: g(14) };
      headers.set(h.headerId, h);
    } else if (p.id === 21) {
      const hid = p.payload[0];
      if (!dataById.has(hid)) dataById.set(hid, []);
      dataById.get(hid).push(p.payload.subarray(1));
    } else if (p.id === 58) {
      protection = parseFields(p.payload).find((x) => x.field === 1)?.v ?? 0;
    }
  }
  const out = [];
  for (const h of headers.values()) {
    out.push({ ...h, bytes: Buffer.concat(dataById.get(h.headerId) || []) });
  }
  return { headers: out, protection };
}

// ---------- browser ----------

// Chrome hands off to a real browser process and the spawned pid exits, so killing
// child.pid misses the whole tree; on Windows the reliable handle is the profile dir
// we passed in --user-data-dir (unique per run).
function killTree(child, dir) {
  if (child && child.exitCode === null) {
    try {
      child.kill();
    } catch {}
  }
  if (process.platform === "win32") {
    try {
      spawnSync("taskkill", ["/pid", String(child?.pid), "/T", "/F"], { stdio: "ignore" });
    } catch {}
    if (dir) {
      // Any Chromium-family binary can be the one holding the profile (Chrome, Edge, Brave...).
      const filter = "Name = 'chrome.exe' OR Name = 'msedge.exe' OR Name = 'brave.exe' OR Name = 'chromium.exe'";
      const sel = `Get-CimInstance Win32_Process -Filter "${filter}" | Where-Object { $_.CommandLine -like '*${dir.replace(/'/g, "''")}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`;
      try {
        spawnSync("powershell", ["-NoProfile", "-Command", sel], { stdio: "ignore", timeout: 15000 });
      } catch {}
    }
  }
}

function browserCandidates(explicit) {
  const list = [];
  if (explicit) list.push(explicit);
  if (process.env.CHROME_PATH) list.push(process.env.CHROME_PATH);
  if (process.platform === "win32") {
    const tail = [
      "Google/Chrome/Application/chrome.exe",
      "Chromium/Application/chrome.exe",
      "BraveSoftware/Brave-Browser/Application/brave.exe",
      "Microsoft/Edge/Application/msedge.exe",
    ];
    for (const root of [process.env.PROGRAMFILES, process.env["PROGRAMFILES(X86)"], process.env.LOCALAPPDATA]) {
      if (!root) continue;
      for (const t of tail) list.push(path.join(root, ...t.split("/")));
    }
  } else if (process.platform === "darwin") {
    list.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    );
  } else {
    list.push("google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "brave-browser", "microsoft-edge");
  }
  return list;
}

function proxyConfig() {
  const noProxy = (process.env.NO_PROXY || process.env.no_proxy || "").trim();
  if (noProxy === "*") return { direct: true, url: "" };
  const url = (
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy ||
    process.env.ALL_PROXY ||
    process.env.all_proxy ||
    ""
  ).trim();
  return { direct: false, url };
}

function launchBrowser(bin) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mygo-ytm-"));
  const proxy = proxyConfig();
  const args = [
    "--headless=new",
    "--remote-debugging-port=0",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-gpu",
    "--mute-audio",
    "--autoplay-policy=no-user-gesture-required",
    "--disable-background-networking",
    ...(proxy.direct
      ? ["--no-proxy-server"]
      : proxy.url
        ? [`--proxy-server=${proxy.url}`, "--proxy-bypass-list=localhost;127.0.0.1;[::1]"]
        : []),
    `--user-agent=${UA}`,
    `--user-data-dir=${dir}`,
    "about:blank",
  ];
  const child = spawn(bin, args, { stdio: ["ignore", "ignore", "pipe"] });
  return { child, dir, args };
}

async function withPage(bin, timeoutMs, fn) {
  const { child, dir } = launchBrowser(bin);
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d.toString()));
  const exited = new Promise((resolve) => child.once("exit", (code) => resolve(code)));
  let ws;
  try {
    let wsUrl = "";
    const deadline = Date.now() + Math.min(timeoutMs, 15000);
    while (Date.now() < deadline && !wsUrl) {
      await sleep(100);
      const f = path.join(dir, "DevToolsActivePort");
      if (!fs.existsSync(f)) continue;
      const t = fs.readFileSync(f, "utf8").trim().split("\n");
      if (t[0] && t[1]) wsUrl = `ws://127.0.0.1:${t[0]}${t[1]}`;
    }
    if (!wsUrl) throw new Error(`browser did not start: ${stderr.trim().split("\n").pop() || "no DevTools port"}`);
    ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = () => reject(new Error("browser DevTools connection failed"));
    });
    let nextId = 1;
    const pending = new Map();
    const listeners = [];
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.id && pending.has(m.id)) {
        const p = pending.get(m.id);
        pending.delete(m.id);
        m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result);
        return;
      }
      if (m.method) for (const l of listeners) l(m);
    };
    // The browser going away must not leave a send() waiting on an answer
    // that never comes.
    ws.onclose = () => {
      for (const p of pending.values()) p.reject(new Error("browser DevTools closed"));
      pending.clear();
    };
    const send = (method, params = {}, sessionId) =>
      new Promise((resolve, reject) => {
        if (ws.readyState !== 1) return reject(new Error("browser DevTools is closed"));
        const id = nextId++;
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      });
    return await fn({ send, onEvent: (l) => listeners.push(l) });
  } finally {
    // Ask Chrome to shut itself down (cleanest: it reaps its own helper processes).
    try {
      if (ws?.readyState === 1) ws.send(JSON.stringify({ id: 0, method: "Browser.close" }));
    } catch {}
    try {
      ws?.close();
    } catch {}
    await Promise.race([exited, sleep(1500)]);
    killTree(child, dir);
    await sleep(300);
    for (let i = 0; i < 7; i++) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
        break;
      } catch {
        await sleep(200);
      }
    }
  }
}

// Opens the watch page and reads the page's own ytInitialPlayerResponse.
export async function readWatchPage(videoId, { browser, timeoutMs = 30000 } = {}) {
  const candidates = browserCandidates(browser);
  let lastErr = null;
  for (const bin of candidates) {
    if (bin.includes("/") || bin.includes("\\")) {
      if (!fs.existsSync(bin)) continue;
    }
    try {
      return await withPage(bin, timeoutMs, async ({ send, onEvent }) => {
        const { targetId } = await send("Target.createTarget", { url: "about:blank" });
        const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
        await send("Page.enable", {}, sessionId);
        await send("Runtime.enable", {}, sessionId);
        // The page's own player POSTs to the SABR url with the `n` param already
        // worked out by its player script (streamingData's raw url is rejected),
        // and with its ustreamer config in the body. Watch for that request.
        const sabrSeen = [];
        let wake = null;
        const notifier = { notify: () => wake && wake() };
        onEvent((m) => {
          if (m.method !== "Network.requestWillBeSent" || !m.params) return;
          const r = m.params.request;
          if (r.method !== "POST" || !r.url.includes("/videoplayback")) return;
          const body =
            r.postDataEntries && r.postDataEntries[0] && r.postDataEntries[0].bytes
              ? Buffer.from(r.postDataEntries[0].bytes, "base64")
              : r.postData
                ? Buffer.from(r.postData, "binary")
                : null;
          if (!body) return;
          const ustreamer = parseFields(body).find((f) => f.field === 5)?.bytes;
          if (!ustreamer) return;
          sabrSeen.push({ url: r.url, ustreamer });
          notifier.notify();
        });
        await send("Network.enable", {}, sessionId);
        const ev = async (expression) => {
          const res = await send("Runtime.evaluate", { expression, returnByValue: true }, sessionId);
          if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
          return res.result?.value;
        };
        await send("Page.navigate", { url: `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}` }, sessionId);
        const deadline = Date.now() + timeoutMs;
        let state = null;
        while (Date.now() < deadline) {
          state = await ev(`(() => {
            const r = window.ytInitialPlayerResponse;
            if (!r) return JSON.stringify({ state: "loading" });
            const st = r.playabilityStatus || {};
            if (r.streamingData && r.streamingData.serverAbrStreamingUrl) return JSON.stringify({ state: "ok" });
            if (st.status && st.status !== "OK") return JSON.stringify({ state: "blocked", status: st.status, reason: st.reason || "" });
            return JSON.stringify({ state: "loading" });
          })()`).catch(() => JSON.stringify({ state: "loading" }));
          const s = JSON.parse(state);
          if (s.state === "ok") break;
          if (s.state === "blocked") throw new Error(`YouTube says ${s.status}${s.reason ? ": " + s.reason : ""}`);
          if (Date.now() >= deadline) throw new Error("the watch page gave no player response in time");
          await sleep(300);
        }
        const raw = await ev(`JSON.stringify(window.ytInitialPlayerResponse)`);
        const pr = JSON.parse(raw);
        const sd = pr.streamingData || {};
        const pageUstreamer = pr.playerConfig?.mediaCommonConfig?.mediaUstreamerRequestConfig?.videoPlaybackUstreamerConfig;
        if (!sd.serverAbrStreamingUrl) throw new Error("the watch page gave no streaming data");
        // Wait for the page's own player to start, then take the SABR request it
        // made for this video (matched by the url's id) — that is the one whose
        // url googlevideo accepts. Its configured ustreamer config is the fallback
        // if playback never starts (autoplay blocked).
        const wantId = new URL(sd.serverAbrStreamingUrl).searchParams.get("id");
        const capDeadline = Math.min(deadline, Date.now() + 15000);
        while (Date.now() < capDeadline) {
          const mine = sabrSeen.find((s) => new URL(s.url).searchParams.get("id") === wantId);
          if (mine) break;
          await new Promise((resolve) => {
            wake = resolve;
            setTimeout(resolve, 300);
          });
          wake = null;
        }
        const mine = sabrSeen.find((s) => new URL(s.url).searchParams.get("id") === wantId);
        if (!mine && !pageUstreamer) throw new Error("the page never started its player, and gave no ustreamer config");
        const audio = (sd.adaptiveFormats || [])
          .filter((f) => (f.mimeType || "").startsWith("audio/"))
          .map((f) => ({ itag: f.itag, lmt: Number(f.lastModified), mimeType: f.mimeType, bitrate: f.bitrate, contentLength: Number(f.contentLength || 0), isDrc: !!f.isDrc }));
        const ac = pr.playerConfig?.audioConfig;
        const lkfs = ac?.trackAbsoluteLoudnessLkfs ?? ac?.perceptualLoudnessDb;
        const gain = typeof lkfs === "number" && lkfs ? Math.round((-18 - lkfs) * 100) / 100 : undefined;
        return {
          sabrUrl: mine ? mine.url : sd.serverAbrStreamingUrl,
          ustreamer: mine ? mine.ustreamer.toString("base64") : pageUstreamer,
          audio,
          gain,
          title: pr.videoDetails?.title || "",
          durationMs: Number(pr.videoDetails?.lengthSeconds || 0) * 1000,
        };
      });
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error("no Chrome-family browser found (install Chrome, Chromium, Brave or Edge, or set the browser path)");
}

// ---------- SABR download ----------

function ipFamilyOf(url) {
  const ip = new URL(url).searchParams.get("ip") || "";
  return ip.includes(":") ? 6 : ip ? 4 : undefined;
}

function openProxyTunnel(proxyUrl, targetHost, targetPort) {
  return new Promise((resolve, reject) => {
    const pu = new URL(proxyUrl);
    const mod = pu.protocol === "https:" ? https : http;
    const headers = { Host: `${targetHost}:${targetPort}` };
    if (pu.username || pu.password) {
      const cred = Buffer.from(`${decodeURIComponent(pu.username)}:${decodeURIComponent(pu.password)}`).toString("base64");
      headers["Proxy-Authorization"] = `Basic ${cred}`;
    }
    const req = mod.request({
      hostname: pu.hostname,
      port: pu.port || (pu.protocol === "https:" ? 443 : 80),
      method: "CONNECT",
      path: `${targetHost}:${targetPort}`,
      headers,
    });
    req.setTimeout(30000, () => req.destroy(new Error("proxy CONNECT timed out")));
    req.on("connect", (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`proxy CONNECT failed with status ${res.statusCode}`));
        return;
      }
      const tlsSocket = tls.connect({ socket, servername: targetHost });
      tlsSocket.once("error", reject);
      tlsSocket.once("secureConnect", () => resolve(tlsSocket));
    });
    req.on("error", reject);
    req.end();
  });
}

async function postSabr(url, body, family) {
  const u = new URL(url);
  const proxy = proxyConfig();
  let tlsSocket = null;
  if (!proxy.direct && /^https?:\/\//i.test(proxy.url)) {
    tlsSocket = await openProxyTunnel(proxy.url, u.hostname, u.port || 443);
  }
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: u.hostname,
        port: u.port || 443,
        path: u.pathname + u.search,
        method: "POST",
        ...(tlsSocket ? { agent: false, createConnection: () => tlsSocket } : { family }),
        headers: { "content-type": "application/x-protobuf", "user-agent": UA, accept: "*/*", "content-length": body.length },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode, buf: Buffer.concat(chunks) }));
      },
    );
    req.setTimeout(30000, () => req.destroy(new Error("SABR request timed out")));
    req.on("error", (err) => {
      if (tlsSocket) tlsSocket.destroy();
      reject(err);
    });
    req.end(body);
  });
}

// Downloads the whole track's audio as init + media segments, in order.
export async function downloadAudio(watch, { onProgress, timeoutMs = 120000 } = {}) {
  const { sabrUrl, ustreamer, audio, durationMs } = watch;
  // A live stream, or a page that didn't say how long the track is, has no
  // end to download to: the caller falls back to the live address instead.
  if (!(durationMs > 0)) throw new Error("the track's length is unknown (a live stream?)");
  const deadline = Date.now() + timeoutMs;
  const ustreamerBuf = Buffer.from(ustreamer, "base64");
  const family = ipFamilyOf(sabrUrl);
  let itag = null;
  let lmt = null;
  let init = null;
  let expected = 0;
  const segs = new Map();
  let bufferedEnd = 0;
  const maxRounds = 200;
  for (let round = 0; round < maxRounds; round++) {
    if (Date.now() > deadline) throw new Error("downloading the audio took too long");
    const seqs = [...segs.keys()].sort((a, b) => a - b);
    const body = sabrRequest({
      playerTimeMs: bufferedEnd,
      itag,
      lmt,
      bufferedEnd,
      firstSeg: seqs[0] ?? 1,
      lastSeg: seqs[seqs.length - 1] ?? 1,
      ustreamer: ustreamerBuf,
    });
    const res = await postSabr(sabrUrl, body, family);
    if (res.status !== 200) throw new Error(`googlevideo answered ${res.status}`);
    const { headers, protection } = readSabrResponse(res.buf);
    if (protection === 2 || protection === 3) throw new Error(`googlevideo refused the stream (protection ${protection})`);
    let added = 0;
    for (const h of headers) {
      if (h.isInit) {
        if (!init) {
          init = h.bytes;
          itag = h.itag;
          lmt = h.lmt;
          const fmt = audio.find((a) => a.itag === itag);
          if (fmt) expected = fmt.contentLength;
        }
        continue;
      }
      if (segs.has(h.seq)) continue;
      segs.set(h.seq, { startMs: h.startMs, durMs: h.durMs, bytes: h.bytes, clen: h.clen });
      bufferedEnd = Math.max(bufferedEnd, h.startMs + h.durMs);
      added++;
    }
    if (onProgress && durationMs > 0) onProgress(Math.min(100, Math.round((bufferedEnd / durationMs) * 100)));
    if (init && bufferedEnd >= durationMs) break;
    if (added === 0) {
      if (!init && round > 3) throw new Error("googlevideo sent no audio");
      await sleep(res.buf.length <= 64 ? 300 : 100);
    }
  }
  if (!init || segs.size === 0) throw new Error("googlevideo sent no audio");
  const ordered = [...segs.keys()].sort((a, b) => a - b).map((k) => segs.get(k).bytes);
  const file = Buffer.concat([init, ...ordered]);
  const ext = itag === 140 || itag === 139 ? "m4a" : "webm";
  return { file, itag, lmt, ext, expected, bytes: file.length, completed: bufferedEnd >= durationMs };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// ---------- CLI ----------

async function main(argv) {
  const positional = [];
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--browser" || argv[i] === "--timeout" || argv[i] === "--deadline") opts[argv[i].slice(2)] = argv[++i];
    else positional.push(argv[i]);
  }
  const started = Date.now();
  const [videoId, outFile] = positional;
  if (!videoId || !outFile) throw new Error("usage: headless.mjs <videoId> <outFile> [--browser <path>] [--timeout <ms>] [--deadline <ms>]");
  if (typeof WebSocket === "undefined") throw new Error("Node.js 22 or newer is needed (no WebSocket)");
  const timeoutMs = Number(opts.timeout) || 30000;
  // How long the whole run may take, the page and the audio together.
  const deadlineMs = Number(opts.deadline) || 150000;
  const watch = await readWatchPage(videoId, { browser: opts.browser, timeoutMs });
  const left = deadlineMs - (Date.now() - started);
  if (left <= 0) throw new Error("reading the watch page took too long");
  const dl = await downloadAudio(watch, { onProgress: (p) => console.log(`progress ${p}`), timeoutMs: left });
  if (!dl.completed) throw new Error("the track did not finish downloading");
  if (dl.expected && dl.bytes !== dl.expected) throw new Error(`the audio is ${dl.bytes} bytes, not ${dl.expected}`);
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  const tmp = `${outFile}.part`;
  fs.writeFileSync(tmp, dl.file);
  fs.renameSync(tmp, outFile);
  console.log("ok " + JSON.stringify({ itag: dl.itag, ext: dl.ext, bytes: dl.bytes, gain: watch.gain }));
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(`headless: ${e.message}`);
    process.exit(1);
  });
}
