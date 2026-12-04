#!/usr/bin/env node
// Swarm Rebuild renderer — turns any page into an MP4 of the swarm animation.
// Zero npm deps: raw CDP over Node's WebSocket + a local Chrome/Chromium + ffmpeg.
//
// usage:
//   npx @webiko/swarm-render <url> [out.mp4] [speed]
//   npx @webiko/swarm-render example.com            # bare host works; output is auto-named
//   npx @webiko/swarm-render --url=<url> --out=<file> --speed=2 --size=1920x1080 --no-hud --hold=2000
//
// flags:
//   --url=      page to rebuild (http(s)://, a bare host, or a local .html path)
//   --out=      output file (default dist/<host>-<W>x<H>.mp4)
//   --speed=    build speed multiplier (default 1)
//   --size=WxH   viewport (default 1920x1080)
//   --fps=       output frame rate (default 60)
//   --quality=   JPEG capture quality (default 85; 70 is plenty)
//   --blur       keep the overlay's backdrop-filter (slower; off by default)
//   --no-warm    skip content warming (faster, but lazy media may be missing)
//   --no-tour    don't auto-scroll; user/build must scroll itself
//   --tiktok     also write a 1080x1920 H.264/loudnorm upload copy
//   --hold=      ms to keep the finished page on screen (default 1500)
//   --intro=     seconds of swarm circling before the build (default 1.6; --no-intro)
//   --outro=     seconds of the swarm gathering mid-screen after the build (default 1.8; --no-outro)
//   --status-file=path  write live progress as JSON (frame, ETA, layers)
//   --no-hud     hide the toolbar in the recording
//   --timeout=   max seconds to wait for the build (default 300)
//   --live       use the old real-time screencast path instead of frame stepping
//   --cap-size=WxH  downscaled capture size (live mode only; default 1280x720 at 1080p)
//   --browser=   Chrome/Chromium binary (also CHROME_PATH)
//   --ffmpeg=    ffmpeg binary (also FFMPEG_PATH)
//   --ffprobe=   ffprobe binary (also FFPROBE_PATH; optional)
//   --encoder=   h264 encoder: auto | libx264 | h264_amf | h264_nvenc | h264_videotoolbox
//   --no-sandbox pass --no-sandbox to Chrome (containers, Termux, root)
//   --headless=  new (default) | old
//   --keep-temp  keep the frames/audio temp dir
//
// Environment support: Windows, macOS, Linux, WSL and Termux (aarch64).
//   Termux: pkg install nodejs-lts chromium ffmpeg
//   Linux:  apt install chromium ffmpeg   (or google-chrome-stable)
//   macOS:  brew install ffmpeg  + Google Chrome
//
// Default mode renders frame by frame: the swarm's clock is stepped at exactly
// 1/fps and a screenshot is taken per frame, so the output has no dropped or
// duplicated frames even when the machine cannot paint in real time (this is how
// Remotion renders). The soundtrack is synthesized in an OfflineAudioContext on
// the same frame clock, so typing and music land on the exact frame.

const { spawn, spawnSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");

const repo = path.join(__dirname, "..");

// ---------------------------------------------------------------- arguments
const flags = {};
const pos = [];
for (const a of process.argv.slice(2)) {
  if (a === "-h" || a === "--help") flags.help = true;
  else if (a.startsWith("--")) {
    const [k, v] = a.slice(2).split("=");
    flags[k] = v === undefined ? true : v;
  } else pos.push(a);
}
if (flags.help) {
  const head = fs.readFileSync(__filename, "utf8").split("\n");
  const start = head.findIndex((l) => l.startsWith("// usage:"));
  const end = head.findIndex((l, i) => i > start && !l.startsWith("//"));
  console.log(head.slice(start, end).map((l) => l.replace(/^\/\/ ?/, "")).join("\n"));
  process.exit(0);
}

let urlIn = flags.url || pos[0] || path.join(repo, "demo/index.html");
// `node scripts/render-video.js example.com` should just work: a bare host is a
// URL, not a file. Everything else without a scheme stays a local path.
const hasScheme = /^[a-z][a-z\d+.-]*:/i.test(urlIn);
const looksHttps = !hasScheme && /^[^\s/\\]+\.[^\s/\\]+(:\d+)?(\/|$)/.test(urlIn) && !fs.existsSync(urlIn);
if (looksHttps) urlIn = "https://" + urlIn;
else if (!hasScheme) urlIn = "file://" + path.resolve(urlIn);
const [W, H] = String(flags.size || "1920x1080").split("x").map(Number);
const autoOut = () => {
  try {
    const u = new URL(urlIn);
    if (u.protocol === "file:") return path.join(repo, "dist", "swarm-rebuild.mp4");
    const host = u.hostname.replace(/^www\./, "").replace(/[^a-z\d.-]/gi, "_") || "page";
    return path.join(repo, "dist", `${host}-${W}x${H}.mp4`);
  } catch (_) {
    return path.join(repo, "dist", "swarm-rebuild.mp4");
  }
};
const out = path.resolve(flags.out || pos[1] || autoOut());
const speed = Number(flags.speed || pos[2] || 1);
const hud = !flags["no-hud"];
const tour = !flags["no-tour"];
const hold = Number(flags.hold || 1500);
// Lead-in and outro are rendered on the same frame clock as the build: the
// swarm circles the viewport before it starts working, then flies off at the
// end. Both can be turned off, or given a different length in seconds.
const intro = flags["no-intro"] === true ? 0 : Number(flags.intro === true ? 1.6 : flags.intro != null ? flags.intro : 1.6);
const outro = flags["no-outro"] === true ? 0 : Number(flags.outro === true ? 1.8 : flags.outro != null ? flags.outro : 1.8);
const maxWait = Number(flags.timeout || 300);
const statusFile = flags["status-file"] ? path.resolve(flags["status-file"]) : "";
const FPS = Number(flags.fps || 60);
const quality = Number(flags.quality || 85);
const capture = flags["no-capture"] !== true;
// Deterministic frame stepping is the default: every frame is rendered at
// exactly 1/60s of animation time and screenshotted, so the output never
// inherits the machine's frame drops (this is how Remotion renders).
const detMode = flags.live !== true;
const [capW, capH] = (flags["cap-size"] ? String(flags["cap-size"]) : W >= 1600 ? "1280x720" : "0x0").split("x").map(Number);

// Page-side code is a real module, not a template literal: Node syntax-checks
// it and injects the same source once per navigation. The page exposes one
// interface (`window.__swarmPage`) instead of a pile of `window.__det` globals.
let pageJs;
try {
  pageJs = fs.readFileSync(path.join(__dirname, "page-runtime.js"), "utf8");
} catch (_) {
  console.error("page-runtime.js is missing next to render-video.js; reinstall swarm-render.");
  process.exit(1);
}
let swarmJs = fs.readFileSync(path.join(repo, "extensions/swarm-rebuild/swarm.js"), "utf8");
// Backdrop blurs re-sample the page every composited frame. At 1080p on an
// integrated GPU that alone drops the animation below 40fps, so recordings can
// swap them for the flat background the overlay already paints underneath.
if (flags.blur !== true) swarmJs = swarmJs.replace(/-webkit-backdrop-filter:[^;}]+;?/g, "").replace(/backdrop-filter:[^;}]+;?/g, "");

function which(names) {
  const probe = process.platform === "win32" ? "where" : "which";
  for (const n of names) {
    try {
      const r = spawnSync(probe, [n], { encoding: "utf8" });
      if (r.status === 0) {
        const p = String(r.stdout || "").split(/\r?\n/).map((s) => s.trim()).find(Boolean);
        if (p) return p;
      }
    } catch (_) {}
  }
  return "";
}

const PREFIX = process.env.PREFIX || ""; // Termux sets this; harmless elsewhere
const LINUXISH = process.platform === "linux" || process.platform === "android";

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    flags.browser,
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
    path.join(os.homedir(), "AppData/Local/Google/Chrome/Application/chrome.exe"),
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium", "/usr/bin/chromium-browser",
    "/snap/bin/chromium", "/opt/google/chrome/chrome",
    PREFIX && path.join(PREFIX, "bin/chromium-browser"),
    PREFIX && path.join(PREFIX, "bin/chromium"),
  ].filter(Boolean);
  for (const p of candidates) {
    try {
      if (fs.existsSync(p) && fs.statSync(p).isFile()) return p;
    } catch (_) {}
  }
  return which(["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "chrome"]);
}
const CHROME = findChrome();
const FFMPEG = flags.ffmpeg || process.env.FFMPEG_PATH || which(["ffmpeg"]) || "ffmpeg";
const FFPROBE = flags.ffprobe || process.env.FFPROBE_PATH || which(["ffprobe"]);
if (!CHROME) {
  console.error("Chrome/Chromium not found. Install it or set CHROME_PATH / --browser=<path>.");
  console.error("  Termux: pkg install chromium");
  console.error("  Linux:  sudo apt install chromium   (or google-chrome-stable)");
  process.exit(1);
}
if (spawnSync(FFMPEG, ["-version"], { stdio: "ignore" }).status !== 0) {
  console.error(`ffmpeg not found at "${FFMPEG}". Install it or set FFMPEG_PATH / --ffmpeg=<path>.`);
  console.error("  Termux: pkg install ffmpeg");
  process.exit(1);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-render-"));
const framesDir = path.join(tmp, "frames");
fs.mkdirSync(framesDir);

// ---------------------------------------------------------------- console
// Default output is meant to be readable in a terminal: a startup card, one
// live line while frames render, and a summary at the end. When stderr is
// redirected to a file (or NO_COLOR is set) the same messages are emitted as
// plain, greppable lines with no ANSI escapes and no carriage-return tricks.
const IS_TTY = !!process.stderr.isTTY;
const COLOR = !process.env.NO_COLOR && (IS_TTY || process.env.FORCE_COLOR === "1");
const paint = (code) => (s) => (COLOR ? `\x1b[${code}m${s}\x1b[0m` : String(s));
const dim = paint("2"), bold = paint("1");
const red = paint("31"), green = paint("32"), yellow = paint("33"), cyan = paint("36");
let VERSION = "";
try { VERSION = JSON.parse(fs.readFileSync(path.join(repo, "package.json"), "utf8")).version || ""; } catch (_) {}
const STARTED = Date.now();
const fmtTaken = (s) => (s >= 3600 ? `${Math.floor(s / 3600)}h${Math.round((s % 3600) / 60)}m` : s >= 90 ? `${Math.floor(s / 60)}m${String(Math.round(s % 60)).padStart(2, "0")}s` : `${Math.max(1, Math.round(s))}s`);

let progressLive = false;
const clearProgress = () => { if (progressLive) { process.stderr.write("\n"); progressLive = false; } };
const log = (...a) => {
  clearProgress();
  if (IS_TTY) console.error(dim("  ·"), ...a);
  else console.error("[render]", ...a);
};
const say = (icon, color, ...a) => {
  clearProgress();
  console.error(" " + color(IS_TTY ? icon : `[${icon}]`) + " " + a.join(" "));
};
const ok = (...a) => say("✔", green, ...a);
const step = (...a) => say("▸", cyan, ...a);
const warn = (...a) => say("!", yellow, ...a);
const fail = (...a) => say("✖", red, ...a);

let lastProgressAt = 0;
const progress = (label, detail, frac) => {
  if (!IS_TTY) {
    const now = Date.now();
    if (now - lastProgressAt < 15000) return;
    lastProgressAt = now;
    console.error(`[render] ${label}${frac != null ? ` ${Math.round(frac * 100)}%` : ""} ${detail}`);
    return;
  }
  const cols = process.stderr.columns || 100;
  const pad = frac == null ? label.padEnd(6) : bold(label).padEnd(6);
  let bar = "";
  let pct = "";
  if (frac != null) {
    const width = cols >= 100 ? 14 : 8;
    const p = Math.max(0, Math.min(1, frac));
    const fill = Math.round(p * width);
    const on = "█".repeat(fill), off = "░".repeat(width - fill);
    bar = (COLOR ? green(on) + dim(off) : on + off) + " ";
    pct = String(Math.round(p * 100)).padStart(3) + "% ";
  }
  const line = `  ${cyan("▶")} ${pad} ${bar}${pct}${detail}`;
  const visible = line.replace(/\x1b\[\d+m/g, "");
  process.stderr.write("\r\x1b[2K" + (visible.length > cols - 1 ? visible.slice(0, cols - 1) : line));
  progressLive = true;
};

const relOut = () => { try { return path.relative(process.cwd(), out) || out; } catch (_) { return out; } };
const banner = () => {
  const rule = (IS_TTY ? "─" : "-").repeat(46);
  const row = (k, v) => console.error(`  ${dim(k.padEnd(8))}${v}`);
  clearProgress();
  console.error("");
  console.error(`  ${bold("swarm-render")}${VERSION ? dim(" v" + VERSION) : ""}`);
  console.error(dim("  " + rule));
  row("page", urlIn);
  row("output", relOut());
  row("format", `${W}x${H} · ${FPS}fps · speed ${speed}x`);
  row("mode", `${detMode ? "deterministic frame stepping" : "live screencast"} · ${intro}s intro · ${outro}s outro`);
  console.error(dim("  " + rule));
  console.error("");
};

const summary = ({ seq, seconds, audio }) => {
  clearProgress();
  let size = "";
  try { size = (fs.statSync(out).size / 1048576).toFixed(1) + " MB"; } catch (_) {}
  const rule = (IS_TTY ? "─" : "-").repeat(46);
  console.error("");
  console.error(dim("  " + rule));
  ok(`${bold("render complete")} ${dim("in " + fmtTaken((Date.now() - STARTED) / 1000))}`);
  console.error(`  ${dim("video")}   ${seconds.toFixed(2)}s · ${seq} frames · ${W}x${H} · ${FPS}fps`);
  console.error(`  ${dim("audio")}   ${audio ? "offline, frame-locked · AAC 192k" : red("silent")}`);
  console.error(`  ${dim("file")}    ${size ? size + " · " : ""}${relOut()}`);
  console.error(dim("  " + rule));
  console.error("");
};

// Run ffmpeg without letting its progress meter shred the terminal. The child
// is still a child of this process, so Ctrl+C and process-tree cleanup behave
// the same; only the noise is captured and replayed on failure.
const runFF = (args, label) => new Promise((resolve, reject) => {
  const child = spawn(FFMPEG, ["-hide_banner", "-nostats", "-loglevel", flags.debug ? "info" : "error", ...args],
    { stdio: ["ignore", "ignore", "pipe"] });
  let err = "";
  child.stderr.on("data", (d) => {
    const s = String(d);
    err = (err + s).slice(-20000);
    if (flags.debug) process.stderr.write(s);
  });
  const at = Date.now();
  const tick = setInterval(() => progress(label, `${Math.round((Date.now() - at) / 1000)}s`, null), 1000);
  child.on("error", (e) => { clearInterval(tick); reject(e); });
  child.on("close", (code) => {
    clearInterval(tick);
    if (code === 0) return resolve();
    const tail = err.trim().split(/\r?\n/).filter(Boolean).slice(-3).join(" ");
    reject(new Error(`ffmpeg exited ${code}${tail ? ": " + tail : ""}`));
  });
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function putJSON(p) {
  return new Promise((res, rej) => {
    const r = http.request({ host: "127.0.0.1", port, path: p, method: "PUT" }, (x) => {
      let b = "";
      x.on("data", (d) => (b += d));
      x.on("end", () => res(JSON.parse(b)));
    });
    r.on("error", rej);
    r.end();
  });
}

// ---------------------------------------------------------------- bootstrap
const gpuArgs = flags["gpu-mode"] === "forced"
  ? ["--use-angle=d3d11", "--ignore-gpu-blocklist", "--enable-gpu-rasterization", "--enable-zero-copy"]
  : [];
// Chrome's sandbox is unavailable in a lot of headless places: Termux, root
// sessions, containers, CI and WSL. Detect them instead of making every VPS
// user discover --no-sandbox after the first crash.
function linuxEnv() {
  const env = { container: false, wsl: false };
  if (!LINUXISH) return env;
  if (process.env.CONTAINER || process.env.KUBERNETES_SERVICE_HOST) env.container = true;
  try {
    if (fs.existsSync("/.dockerenv") || fs.existsSync("/run/.containerenv")) env.container = true;
    if (/docker|kubepods|containerd|libpod|lxc/i.test(fs.readFileSync("/proc/1/cgroup", "utf8"))) env.container = true;
  } catch (_) {}
  try { env.wsl = /microsoft/i.test(fs.readFileSync("/proc/version", "utf8")); } catch (_) {}
  return env;
}
const PLATFORM = linuxEnv();
const noSandbox = flags["no-sandbox"] === true || !!PREFIX ||
  (LINUXISH && ((process.getuid && process.getuid() === 0) || PLATFORM.container || PLATFORM.wsl));
const headless = flags.headless === "old" ? "--headless" : "--headless=new";
const chrome = spawn(CHROME, [
  headless, "--remote-debugging-port=0", `--user-data-dir=${tmp}/profile`,
  "--no-first-run", "--no-default-browser-check",
  "--hide-scrollbars", "--window-size=" + W + "," + H,
  ...(noSandbox ? ["--no-sandbox"] : []),
  ...(LINUXISH ? ["--disable-dev-shm-usage"] : []),
  ...gpuArgs,
  "--autoplay-policy=no-user-gesture-required",
  "--mute-audio",
  "--disable-background-timer-throttling", "--disable-renderer-backgrounding",
  "about:blank",
], { stdio: ["ignore", "ignore", "pipe"] });

// Only the child we spawned (and its process tree) is ever killed.
function killChrome() {
  if (!chrome || chrome.exitCode != null) return;
  try {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/pid", String(chrome.pid), "/T", "/F"], { stdio: "ignore" });
    } else {
      chrome.kill("SIGKILL");
    }
  } catch (_) {
    try { chrome.kill(); } catch (_) {}
  }
}
const keepTemp = flags["keep-temp"] === true;
function cleanupTemp() {
  if (keepTemp) { log("temp kept:", tmp); return; }
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
}

let port = 0;
const wsUrl = new Promise((res, rej) => {
  chrome.stderr.on("data", (d) => {
    const m = String(d).match(/DevTools listening on (ws:\/\/\S+)/);
    if (m) { port = new URL(m[1]).port; res(m[1]); }
  });
  chrome.on("exit", () => rej(new Error("chrome exited")));
  setTimeout(() => rej(new Error("chrome start timeout")), 15000);
});

(async () => {
  const browserWs = await wsUrl;
  port = new URL(browserWs).port;
  const target = await putJSON("/json/new?" + encodeURIComponent(urlIn));
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r) => (ws.onopen = r));

  let id = 0;
  const pending = new Map();
  let frameCount = 0;
  const times = []; // wall-clock arrival time of each screencast frame
  const frames = []; // base64 payloads waiting for the disk writer
  let writing = false;
  // Frames are written off the message handler. Chrome only sends the next
  // frame after the ack, so anything slow in between (base64 decode, fs write)
  // directly caps the capture rate below 60fps and makes the retime stutter.
  const pump = () => {
    if (writing) return;
    writing = true;
    (async () => {
      while (frames.length) {
        const f = frames.shift();
        await fs.promises.writeFile(f.path, Buffer.from(f.data, "base64")).catch(() => {});
      }
      writing = false;
    })();
  };
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) {
      const p = pending.get(m.id);
      pending.delete(m.id);
      m.error ? p.rej(new Error(p.method + ": " + m.error.message)) : p.res(m.result);
    } else if (m.method === "Page.screencastFrame") {
      frameCount++;
      times.push(Date.now());
      ws.send(JSON.stringify({ id: 900000 + frameCount, method: "Page.screencastFrameAck", params: { sessionId: m.params.sessionId } }));
      frames.push({ path: path.join(framesDir, "f" + String(frameCount).padStart(6, "0") + ".jpg"), data: m.params.data });
      pump();
    } else if (m.method === "Runtime.exceptionThrown") {
      // Pages routinely throw their own analytics/i18n errors during load.
      // They are noise in a default render, so keep them behind --debug.
      if (flags.debug) log("page exception:", JSON.stringify(m.params.exceptionDetails).slice(0, 300));
    }
  };
  const send = (method, params = {}, timeoutMs = 0) =>
    new Promise((res, rej) => {
      const i = ++id;
      let timer = null;
      if (timeoutMs) timer = setTimeout(() => {
        pending.delete(i);
        rej(new Error(method + ": no response after " + Math.round(timeoutMs / 1000) + "s"));
      }, timeoutMs);
      pending.set(i, {
        res: (v) => { if (timer) clearTimeout(timer); res(v); },
        rej: (e) => { if (timer) clearTimeout(timer); rej(e); },
        method,
      });
      ws.send(JSON.stringify({ id: i, method, params }));
    });
  // A dropped CDP socket must fail the render, not leave it waiting forever.
  const failPending = (why) => {
    for (const [, p] of pending) { try { p.rej(new Error(why)); } catch (_) {} }
    pending.clear();
  };
  ws.addEventListener("close", () => failPending("devtools socket closed"));
  ws.addEventListener("error", () => failPending("devtools socket error"));
  const waitLoad = () => new Promise((r) => {
    const t = setTimeout(r, 15000);
    const h = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.method === "Page.loadEventFired") { clearTimeout(t); ws.removeEventListener("message", h); r(); }
    };
    ws.addEventListener("message", h);
  });
  const evalJS = (expression, awaitPromise = false, timeoutMs = 0) =>
    send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise }, timeoutMs).then((r) => {
      if (r.exceptionDetails) throw new Error("eval failed: " + JSON.stringify(r.exceptionDetails).slice(0, 400));
      return r.result.value;
    });
  const waitFor = async (expr, timeoutMs = 30000, step = 25) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      const v = await evalJS(expr).catch(() => null);
      if (v) return v;
      await sleep(step);
    }
    return null;
  };
  const installPage = () => evalJS(pageJs + "\ntrue");
  const page = (call, awaitPromise = false, timeoutMs = 0) =>
    evalJS(`window.__swarmPage.${call}`, awaitPromise, timeoutMs);

  // Both domains must be enabled before the first navigation: Page.loadEventFired
  // is only delivered on an enabled Page domain (otherwise navigate() always
  // waited for its timeout), and Runtime.exceptionThrown only on Runtime.
  await send("Page.enable");
  await send("Runtime.enable");

  const metrics = () => send("Emulation.setDeviceMetricsOverride", { width: W, height: H, deviceScaleFactor: 1, mobile: false });

  const navigate = async () => {
    const load = waitLoad();
    await send("Page.navigate", { url: urlIn });
    await load;
    await metrics(); // overrides survive navigation, but don't bet on it
    await sleep(400);
    await installPage();
    await page("lockScroll()");
  };

  // ------------------------------------------------------------ page setup
  // Images/sections only load when scrolled into view, and a blueprint captured
  // before that misses them.
  const warmLazy = async () => {
    step("warming page media…");
    const t0 = Date.now();
    const res = await page("warm()", true, 360000)
      .catch((e) => { warn("lazy warm failed: " + e.message.split(/\r?\n/)[0]); return null; });
    const pageH = await page("scrollHeight()").catch(() => 0);
    log(`page height ${pageH}px ≈ ${(pageH / 230).toFixed(0)}s of tour scrolling`);
    if (res) {
      ok(`media ready ${dim(`(${((Date.now() - t0) / 1000).toFixed(1)}s)`)} · ${res.img} images · ${res.bg} backgrounds · ${res.videos} videos` +
        (res.failed ? dim(` · ${res.failed} failed`) : ""));
      if (res.pending) warn(`${res.pending} images still downloading; they may pop in during the tour`);
    }
  };

  // trusted-ish gesture so AudioContext unlocks + the swarm's intro starts
  const gesture = async () => {
    const mouse = (type, extra = {}) =>
      send("Input.dispatchMouseEvent", { type, x: W / 2, y: H / 2, button: "none", buttons: 0, clickCount: 0, ...extra });
    await mouse("mouseMoved");
    await mouse("mousePressed", { button: "left", buttons: 1, clickCount: 1 });
    await mouse("mouseReleased", { button: "left", buttons: 0, clickCount: 1 });
  };

  // Capture the extension's synthesized audio as opus/webm: tap the master gain.
  const audioPatch = () => page("armLiveAudio()");

  const injectSwarm = () => evalJS(swarmJs);

  const waitApp = () => waitFor(
    `!!(window.__swarmPage && window.__swarmPage.appReady())`,
    20000, 10);

  const configureApp = () => page(`configure(${JSON.stringify({ speed, hud, tour })})`);

  // The deterministic clock is installed *before* the build starts, so the
  // pre-build flock (the swarm circling the viewport) becomes the lead-in.
  // engine.start() is held until those lead-in frames are rendered.
  const prepareDet = () => page("prepare()");
  const beginDet = () => page("begin()");

  const uniformTour = () => page("installTour()");

  const pullAudio = async () => {
    let audioB64 = "";
    try {
      audioB64 = await page("takeLiveAudio()", true);
    } catch (e) { warn("audio capture failed: " + e.message); }
    log("audio:", await page("liveAudioState()").catch(() => "?"));
    const audioPath = path.join(tmp, "audio.webm");
    if (audioB64) fs.writeFileSync(audioPath, Buffer.from(audioB64, "base64"));
    else warn("no audio captured; rendering silent video");
    return audioB64 ? audioPath : null;
  };

  // ------------------------------------------------------- deterministic pass
  // During capture the synth graph is attached to a 1-frame OfflineAudioContext:
  // it silently absorbs every scheduled node, so the machine stays quiet. Every
  // sound event is logged with its animation time; after the clip length is
  // known we synthesize the same events into an exact-length buffer.
  const offlineAudioSetup = () => page("armOfflineAudio()").then((ready) => {
    if (!ready) throw new Error("OfflineAudioContext unavailable");
    log("audio engine armed offline");
  });

  // Long clips cannot be rendered in one OfflineAudioContext: a two-minute
  // buffer plus every synthesized node exceeds the DevTools response timeout
  // (and memory) on big pages. Render fixed-length chunks instead, each with a
  // lookback window so piano/reverb tails that started before the chunk still
  // ring across the seam. Only the chunk's own samples are kept; Node glues the
  // PCM together into one exact-length WAV.
  const pullOfflineAudio = async (seconds) => {
    const DUR = 20, LOOKBACK = 5;
    try {
      step("synthesizing soundtrack…");
      const at = Date.now();
      const fmt = await page("audioFormat()");
      const SR = fmt.sampleRate, CHANNELS = fmt.channels;
      const totalSamples = Math.round(seconds * SR);
      const nEvents = await page("takeSoundEvents()");
      if (!nEvents) {
        log("no sound events captured; writing a silent video");
        return null;
      }
      const chunkCount = Math.ceil(seconds / DUR);
      log(`offline audio: ${nEvents} sound events, ${(seconds / DUR).toFixed(1)} chunks`);

      const pcm = [];
      let rendered = 0;
      for (let cs = 0; cs < seconds; cs += DUR) {
        const ce = Math.min(seconds, cs + DUR);
        const n = Math.round(ce * SR) - Math.round(cs * SR);
        const chunkStart = Date.now();
        const totalB64 = await page(`renderSoundChunk(${JSON.stringify({ start: cs, end: ce, lookback: LOOKBACK })})`, true, 300000);
        if (!totalB64 || !Number.isFinite(totalB64)) throw new Error("chunk " + (rendered + 1) + " returned no audio");

        // A multi-megabyte string in one Runtime.evaluate response can stall the
        // DevTools socket; pull it in small slices instead.
        const CH = 512 * 1024;
        const parts = [];
        for (let off = 0; off < totalB64; off += CH) {
          const piece = await page(`readChunk(${off}, ${Math.min(CH, totalB64 - off)})`, false, 120000);
          if (!piece) throw new Error("chunk transfer failed at " + off);
          parts.push(piece);
        }
        await page("clearChunk()");
        const raw = Buffer.from(parts.join(""), "base64");
        if (raw.length !== n * CHANNELS * 2) throw new Error(`chunk size ${raw.length}, want ${n * CHANNELS * 2}`);
        pcm.push(raw);
        rendered++;
        progress("AUDIO", `${rendered}/${chunkCount} chunks · ${ce.toFixed(1)}s of ${seconds.toFixed(1)}s · ${((Date.now() - chunkStart) / 1000).toFixed(1)}s`, rendered / chunkCount);
      }
      const data = Buffer.concat(pcm);
      if (data.length !== totalSamples * CHANNELS * 2) throw new Error(`audio total ${data.length}, want ${totalSamples * CHANNELS * 2}`);
      const wav = Buffer.alloc(44 + data.length);
      wav.write("RIFF", 0); wav.writeUInt32LE(36 + data.length, 4); wav.write("WAVE", 8);
      wav.write("fmt ", 12); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20);
      wav.writeUInt16LE(CHANNELS, 22); wav.writeUInt32LE(SR, 24);
      wav.writeUInt32LE(SR * CHANNELS * 2, 28); wav.writeUInt16LE(CHANNELS * 2, 32);
      wav.writeUInt16LE(16, 34); wav.write("data", 36); wav.writeUInt32LE(data.length, 40);
      data.copy(wav, 44);
      const p = path.join(tmp, "audio.wav");
      fs.writeFileSync(p, wav);
      ok(`soundtrack ready ${dim(`(${((Date.now() - at) / 1000).toFixed(1)}s)`)} · ${nEvents} events · ${(wav.length / 1048576).toFixed(1)} MB`);
      return p;
    } catch (e) {
      warn("soundtrack failed: " + String(e.message).split(String.fromCharCode(10))[0]);
      warn("writing a silent video");
      return null;
    }
  };

  const videoPass = async () => {
    step("rendering frames…");
    await navigate();
    if (flags["no-warm"] !== true) await warmLazy();
    await gesture();
    // The synth graph only ever reaches the offline context, so a render is
    // silent on the machine doing it.
    await offlineAudioSetup();
    // A site that reloads itself (redirect, consent gate) destroys the execution
    // context right after injection. Retry once before giving up.
    await injectSwarm();
    if (!(await waitApp())) {
      log("swarm did not attach; retrying injection");
      await waitFor(`document.readyState === "complete"`, 15000, 100);
      await installPage();
      await offlineAudioSetup();
      await injectSwarm();
      if (!(await waitApp())) throw new Error("app never appeared (video pass)");
    }
    await configureApp();
    if (tour) await uniformTour();
    // Hold engine.start() until the lead-in frames are done, then wait for the
    // model so the flock is already circling when the clock is handed over.
    await prepareDet();
    if (!(await waitFor(`!!(window.__swarmPage && window.__swarmPage.modelReady())`, 120000, 50)))
      throw new Error("model never mounted (video pass)");
    await beginDet();
    if (!(await waitFor(`!!(window.__swarmPage && window.__swarmPage.armed())`, 30000, 20))) throw new Error("deterministic clock never armed");

    const seqDir = path.join(tmp, "seq");
    fs.mkdirSync(seqDir, { recursive: true });
    await send("Animation.enable").catch(() => {});
    const stepMs = 1000 / FPS;
    const holdFrames = Math.max(0, Math.round((hold / 1000) * FPS));
    const introFrames = Math.max(0, Math.round(intro * FPS));
    const outroFrames = Math.max(0, Math.round(outro * FPS));
    const fadeFrames = outroFrames ? Math.max(4, Math.round(0.6 * FPS)) : 0;
    const endFrames = fadeFrames ? Math.round(0.4 * FPS) : 0;
    const tailFrames = outroFrames + holdFrames + fadeFrames + endFrames;
    const maxFrames = Math.min(90000, Math.round((maxWait + intro + outro + hold / 1000 + 1) * FPS));
    let seq = 0, completeAt = 0, outroAt = 0, holdAt = 0, fadeAt = 0, wall = stepMs, bestRate = 1, finalDone = 0, finalTotal = 0;
    let phase = introFrames ? "intro" : "build";
    let lastWall = Date.now(), tStep = 0, tShot = 0, tWrite = 0, logged = 0;
    let progAt = Date.now(), progSeq = 0;
    const fmtSecs = (s) => (s >= 90 ? `${Math.floor(s / 60)}m${String(Math.round(s % 60)).padStart(2, "0")}s` : `${Math.max(1, Math.round(s))}s`);
    const writeStatus = (extra) => {
      if (!statusFile) return;
      try {
        fs.mkdirSync(path.dirname(statusFile), { recursive: true });
        fs.writeFileSync(statusFile, JSON.stringify({ out, phase, ...extra, updated: new Date().toISOString() }, null, 1));
      } catch (_) {}
    };
    writeStatus({ frame: 0, etaSeconds: null });
    let prevSy = null;
    const dyHist = new Map();
    for (let f = 0; f < maxFrames; f++) {
      const iterStart = Date.now();
      // CSS transitions run on the compositor clock. Scale it so one frame of
      // wall time advances the same amount as one frame of video time.
      await send("Animation.setPlaybackRate", { playbackRate: bestRate }).catch(() => {});
      if (phase === "fade") {
        const k = Math.min(1, (seq - fadeAt + 1) / fadeFrames);
        await page(`fade(${k.toFixed(4)})`);
      }
      const st = await page(`step(${stepMs.toFixed(6)})`);
      const shotStart = Date.now();
      const shot = await send("Page.captureScreenshot", {
        format: "jpeg", quality: Math.max(60, Math.min(100, quality)),
        fromSurface: true, optimizeForSpeed: true,
      });
      const writeStart = Date.now();
      seq++;
      finalDone = st.done; finalTotal = st.total;
      if (prevSy != null) { const d = st.sy - prevSy; dyHist.set(d, (dyHist.get(d) || 0) + 1); }
      prevSy = st.sy;
      fs.writeFileSync(path.join(seqDir, "s" + String(seq).padStart(6, "0") + ".jpg"), Buffer.from(shot.data, "base64"));
      const now = Date.now();
      tStep += shotStart - iterStart;
      tShot += writeStart - shotStart;
      tWrite += now - writeStart;
      wall = Math.max(8, now - lastWall);
      lastWall = now;
      bestRate = Math.max(0.02, Math.min(4, stepMs / wall));

      // phase switches happen after the frame is on disk
      if (phase === "intro" && seq >= introFrames) {
        // Sound events are logged in *video* time: the build starts after the
        // lead-in, so every cue has to shift by the intro length. The "start"
        // arpeggio is scheduled from inside startNow(), so the clock has to be
        // moved before that call, not after.
        await page(`startNow(${(seq / FPS).toFixed(6)})`);
        phase = "build";
      } else if (phase === "build" && st.complete) {
        completeAt = seq;
        if (outroFrames) {
          await page("gather()");
          outroAt = seq;
          phase = "outro";
        } else {
          holdAt = seq;
          phase = holdFrames ? "hold" : fadeFrames ? "fade" : "done";
          if (phase === "fade") fadeAt = seq;
        }
      } else if (phase === "outro" && seq - outroAt >= outroFrames) {
        holdAt = seq;
        phase = holdFrames ? "hold" : fadeFrames ? "fade" : "done";
        if (phase === "fade") fadeAt = seq;
      } else if (phase === "hold" && seq - holdAt >= holdFrames) {
        phase = fadeFrames ? "fade" : "done";
        if (phase === "fade") fadeAt = seq;
      } else if (phase === "fade" && seq - fadeAt >= fadeFrames) {
        phase = endFrames ? "end" : "done";
        if (phase === "end") fadeAt = seq;
      } else if (phase === "end" && seq - fadeAt >= endFrames) {
        phase = "done";
      }
      if (phase === "done") break;

      if (flags.debug && seq - logged >= 120) {
        const n = seq - logged;
        log(`frame ${seq} t=${st.t.toFixed(2)}s${st.complete ? " complete" : ` ${st.done}/${st.total}`}` +
          ` [${phase}] (step ${Math.round(tStep / n)}ms, shot ${Math.round(tShot / n)}ms, write ${Math.round(tWrite / n)}ms)`);
        tStep = tShot = tWrite = 0;
        logged = seq;
      }

      // Live progress: one line every 2s (overwritten in place on a terminal),
      // plus an optional JSON status file another process can tail.
      if (now - progAt >= 2000) {
        const liveFps = (seq - progSeq) / Math.max(0.001, (now - progAt) / 1000);
        let etaFrames;
        if (st.complete) etaFrames = Math.max(0, tailFrames - (seq - completeAt));
        else if (phase === "intro") etaFrames = (introFrames - seq) + Math.max(60, seq * 6) + tailFrames;
        else if (st.done > 0) etaFrames = Math.max(0, st.total - st.done) * (seq / Math.max(1, st.done)) + tailFrames;
        else etaFrames = Math.max(60, seq * 3) + tailFrames;
        const estimate = seq + Math.round(etaFrames);
        const eta = etaFrames / Math.max(0.5, liveFps);
        progress(
          phase.toUpperCase(),
          `${seq}/${estimate} frames · ${(seq / FPS).toFixed(1)}s · ${st.done}/${st.total} layers · ${liveFps.toFixed(1)} fps · ETA ${fmtSecs(eta)}`,
          seq / Math.max(1, estimate));
        writeStatus({
          frame: seq, frameEstimate: estimate,
          videoSeconds: Number((seq / FPS).toFixed(2)), layers: st.done, layersTotal: st.total,
          fps: Number(liveFps.toFixed(2)), etaSeconds: Math.round(eta),
        });
        progAt = now;
        progSeq = seq;
      }
    }
    await page("stop()").catch(() => {});
    const seconds = seq / FPS;
    ok(`frames captured · ${seq} frames · ${seconds.toFixed(2)}s · ${finalDone}/${finalTotal} layers`);
    const stats = await page("modelStats()").catch(() => null);
    if (stats && stats.truncated) {
      warn(`page capture hit its item cap (${stats.items} items); the last part of the page may be missing`);
    }
    if (flags.debug) {
      const head = await page("soundEventSample(10)").catch(() => "");
      log(`sfx events: ${await page("soundEventCount()").catch(() => 0)} | first: ${head}`);
      if (stats) log(`model: ${stats.items} items · ${stats.tasks} tasks${stats.truncated ? " · TRUNCATED" : ""}`);
    }
    if (flags.debug) log("scroll steps:", [...dyHist.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([d, n]) => `${d}px×${n}`).join(" "));
    if (!completeAt) warn("completion not reached, rendering what we have");
    writeStatus({ frame: seq, frameEstimate: seq, videoSeconds: Number(seconds.toFixed(2)), layers: finalDone, layersTotal: finalTotal, fps: null, etaSeconds: 0, phase: "audio" });
    const audioPath = await pullOfflineAudio(seconds);
    return { seqDir, seq, seconds, audioPath };
  };

  // ---------------------------------------------------------------- encoding
  const probeDuration = (f) => {
    if (!FFPROBE) return 0;
    try {
      const r = spawnSync(FFPROBE, ["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", f], { encoding: "utf8" });
      const d = parseFloat(String(r.stdout).trim());
      return Number.isFinite(d) ? d : 0;
    } catch (_) { return 0; }
  };
  const atempo = (ratio) => {
    const parts = [];
    let r = ratio;
    while (r > 2) { parts.push("atempo=2.0"); r /= 2; }
    while (r < 0.5) { parts.push("atempo=0.5"); r /= 0.5; }
    parts.push("atempo=" + r.toFixed(5));
    return parts.join(",");
  };

  const encodeFrames = async ({ seqDir, seq, seconds, audioPath, audioAnim, audioExact }) => {
    if (seq < 10) throw new Error("too few frames captured");
    fs.mkdirSync(path.dirname(out), { recursive: true });
    const base = ["-y", "-framerate", String(FPS), "-start_number", "1", "-i", path.join(seqDir, "s%06d.jpg")];
    // JPEG frames are full-range BT.601. Convert once to BT.709 limited and tag
    // it, otherwise TikTok's tone map shifts contrast and saturation. Captures
    // smaller than the viewport are upscaled here with Lanczos.
    const vf = [
      capW && capH && (capW !== W || capH !== H) ? `scale=${W}:${H}:flags=lanczos` : null,
      "scale=in_range=full:in_color_matrix=bt470bg:out_range=tv:out_color_matrix=bt709",
      "format=yuv420p",
    ].filter(Boolean).join(",");
    const color = ["-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709", "-color_range", "tv"];
    const encoder = String(flags.encoder || (process.platform === "win32" && !flags["cpu-encode"] ? "auto" : "libx264"));
    const encArgs = (name) => {
      if (name === "h264_amf") return ["-c:v", "h264_amf", "-quality", "quality"];
      if (name === "h264_nvenc") return ["-c:v", "h264_nvenc", "-preset", "p5", "-cq", "19"];
      if (name === "h264_videotoolbox") return ["-c:v", "h264_videotoolbox", "-q:v", "65"];
      return ["-c:v", "libx264", "-preset", "fast", "-crf", "18"];
    };
    const enc = ["-vf", vf, ...encArgs(encoder), ...color];
    const tail = ["-movflags", "+faststart", "-brand", "isom", "-map_metadata", "-1", out];

    let af = "apad", audioIn = null;
    if (audioPath) {
      if (audioExact) {
        // Synthesized offline on the frame clock: already 48 kHz PCM, already
        // the right length. Only fade the tail cut and pad to the video end.
        audioIn = audioPath;
        const dur = probeDuration(audioPath) || seconds;
        const fade = Math.min(0.5, Math.max(0.15, seconds * 0.08));
        af = `afade=t=out:st=${(seconds - fade).toFixed(3)}:d=${fade.toFixed(3)},apad`;
        log(`audio ${dur.toFixed(2)}s (offline, frame-locked) vs video ${seconds.toFixed(2)}s`);
      } else {
        // Live take: MediaRecorder writes a WebM with no duration in the header,
        // so probe a transcoded PCM copy instead (and feed that copy to ffmpeg).
        const wav = path.join(path.dirname(audioPath), "audio-live.wav");
        let dur = 0;
        try {
          await runFF(["-y", "-i", audioPath,
            "-vn", "-ac", "2", "-ar", "48000", "-c:a", "pcm_s16le", wav], "TRANSCODE");
          audioIn = wav;
          dur = probeDuration(wav);
        } catch (e) {
          warn("audio transcode failed: " + e.message.split("\n")[0]);
          audioIn = audioPath;
          dur = probeDuration(audioPath);
        }
        if (dur && audioAnim) {
          const content = audioAnim + hold / 1000;
          const ratio = content / seconds;
          log(`audio ${dur.toFixed(2)}s (content ${content.toFixed(2)}s) vs video ${seconds.toFixed(2)}s → tempo ${ratio.toFixed(3)}x`);
          af = (Math.abs(ratio - 1) > 0.005 ? atempo(ratio) + "," : "") + "apad";
        } else if (dur) {
          log(`audio ${dur.toFixed(2)}s (live take) vs video ${seconds.toFixed(2)}s`);
        } else {
          log("could not probe audio duration; using it as-is");
        }
      }
    }
    const ffIn = audioIn ? ["-i", audioIn] : [];
    const mux = audioIn
      ? ["-map", "0:v:0", "-map", "1:a:0", "-af", af, "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-t", seconds.toFixed(3)]
      : ["-an"];
    step(`encoding video · ${encoder === "auto" ? "libx264" : encoder}`);
    try {
      await runFF([...base, ...ffIn, ...mux, ...enc, ...tail], "ENCODE");
    } catch (e) {
      if (encoder === "libx264" || flags["cpu-encode"]) throw e;
      warn(`${encoder} encode failed, falling back to libx264`);
      const cenc = ["-vf", vf, ...encArgs("libx264"), ...color];
      await runFF([...base, ...ffIn, ...mux, ...cenc, ...tail], "ENCODE");
    }
    ok(`video encoded · ${relOut()}`);

    if (flags.tiktok) {
      const tk = out.replace(/\.mp4$/i, "") + ".tiktok.mp4";
      const lufs = Number(flags.lufs || -14), tp = Number(flags.tp || -1.5);
      const ln = `loudnorm=I=${lufs}:TP=${tp}:LRA=11`;
      let audioFilter = ln;
      try {
        const probe = spawnSync(FFMPEG, ["-hide_banner", "-nostats", "-i", out, "-map", "0:a:0",
          "-af", `${ln}:print_format=json`, "-f", "null", "-"], { encoding: "utf8" });
        const text = (probe.stderr || "") + (probe.stdout || "");
        const m = text.slice(text.indexOf("{"));
        const j = JSON.parse(m.slice(0, m.lastIndexOf("}") + 1));
        audioFilter = `${ln}:measured_I=${j.input_i}:measured_TP=${j.input_tp}:measured_LRA=${j.input_lra}:measured_thresh=${j.input_thresh}:offset=${j.target_offset}:linear=true`;
        log(`loudness in ${j.input_i} LUFS → ${lufs} LUFS`);
      } catch (e) { log("loudnorm measure failed, one pass:", e.message.split("\n")[0]); }
      // 1080x1920: the landscape master fills the width, a blurred copy fills the
      // rest. Same recipe as webiko-video/encode-tiktok.sh.
      const vfTk = [
        "[0:v]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,gblur=sigma=42,eq=brightness=-0.14:saturation=0.85[bg]",
        "[0:v]scale=1080:-2:flags=lanczos[fg]",
        "[bg][fg]overlay=(W-w)/2:(H-h)/2,format=yuv420p[v]",
      ].join(";");
      step("encoding tiktok copy…");
      await runFF(["-y", "-i", out,
        "-filter_complex", vfTk, "-map", "[v]", "-map", "0:a:0?",
        "-c:v", "libx264", "-preset", "slow", "-profile:v", "high", "-level:v", "4.2",
        "-crf", "14", "-maxrate", "14M", "-bufsize", "28M",
        "-g", "120", "-keyint_min", "120", "-sc_threshold", "0",
        ...color, "-x264-params", "colorprim=bt709:transfer=bt709:colormatrix=bt709",
        "-af", audioFilter, "-c:a", "aac", "-b:a", "320k", "-ar", "48000", "-ac", "2",
        "-movflags", "+faststart", "-brand", "isom", "-map_metadata", "-1", tk], "TIKTOK");
      ok(`tiktok copy encoded · ${path.basename(tk)}`);
    }
  };

  // ---------------------------------------------------------------- run
  banner();

  // The deterministic pass navigates and warms the page itself; doing it here
  // as well would just load and scroll everything twice.
  if (!detMode) {
    step("loading page…");
    await navigate();
    if (flags["no-warm"] !== true) await warmLazy();
    await gesture();
    ok("page ready");
  }

  if (detMode) {
    const vid = await videoPass();
    await encodeFrames({ ...vid, audioExact: true });
    summary({ seq: vid.seq, seconds: vid.seconds, audio: !!vid.audioPath });
    if (statusFile) {
      try {
        fs.writeFileSync(statusFile, JSON.stringify({ out, phase: "done", videoSeconds: Number(vid.seconds.toFixed(2)), frames: vid.seq, updated: new Date().toISOString() }, null, 1));
      } catch (_) {}
    }
    ws.close();
    killChrome();
    await sleep(700);
    cleanupTemp();
    return;
  }

  // ------------------------------------------------------------ live capture
  await audioPatch();

  if (flags["no-throttle"] !== true) await page("capRaf()");

  // inject the extension's own content script; it starts the swarm itself.
  await injectSwarm();

  // Mark the exact moment the rebuild begins (engine.start) and arm the audio
  // recorder there too, so video and sound share one t=0. Everything before
  // that is the extension's setup (blank overlay + a scroll scan) and gets
  // trimmed off — that setup is what froze the first second of the old cut.
  const installStartPoll = () => page("installStartPoll()");
  // Instrumentation is installed once; re-arming the poll above must not start
  // a second rAF counter or the fps numbers lie.
  await page("installInstrumentation()");
  await installStartPoll();

  await sleep(120);
  if (flags["no-warm"] !== true) {
    // Run the whole build once off-camera. First paints, shader variants and
    // image decodes happen here, so the recorded pass starts at full speed.
    step("warming render path (off camera)…");
    await page("setSpeed(24)");
    for (let i = 0; i < 240; i++) {
      await sleep(250);
      if (await page("appComplete()").catch(() => false)) break;
    }
    await page("restart()");
    await installStartPoll();
    await sleep(200);
  }
  await configureApp();
  await page(`setMouse(${W / 2}, ${H / 2})`).catch(() => {});
  await send("Input.dispatchMouseEvent", { type: "mouseWheel", x: W / 2, y: H / 2, deltaX: 0, deltaY: 60, buttons: 0 });

  // Record from setup on, then drop everything before __startPage. Starting
  // the screencast early guarantees the first real frame is not missed.
  if (capture) await send("Page.startScreencast", {
    format: "jpeg", quality, everyNthFrame: 1,
    ...(capW && capH ? { maxWidth: capW, maxHeight: capH } : {}),
  });

  let startPage = null;
  for (let i = 0; i < 800; i++) {
    startPage = await page("startPage()");
    if (startPage != null) break;
    await sleep(20);
  }
  if (startPage == null) throw new Error("animation never started");
  const wallStart = (await page("timeOrigin()")) + startPage;
  log(`rebuild starts at frame ${times.filter((t) => t < wallStart).length + 1} of ${frameCount} so far`);

  const poke = setInterval(async () => {
    try {
      await send("Input.dispatchMouseEvent", { type: "mouseWheel", x: W / 2, y: H / 2, deltaX: 0, deltaY: 60, buttons: 0 });
      await page("resumeAudio()");
    } catch (_) {}
  }, 1500);

  step(`animating ${urlIn} (${W}x${H}, ${FPS}fps, speed ${speed}x${hud ? "" : ", no hud"}${tour ? ", tour" : ""})`);
  let done = false;
  let lastRaf = 0;
  for (let t = 0; t < maxWait; t += 1) {
    await sleep(1000);
    try {
      done = await page("appComplete()");
      if (flags.debug) {
        const raf = await page("rafCount()");
        log(`  ${t + 1}s rAF ${raf - lastRaf}/s, frames ${frameCount}`);
        lastRaf = raf;
      }
    } catch (_) {}
    if (done) break;
    if (t % 10 === 9) progress("BUILD", `${t + 1}s · ${frameCount} frames · ${done ? "complete" : "building"}`, null);
  }
  clearInterval(poke);
  if (!done) warn("completion not detected, rendering what we have");
  else {
    const cov = await page("coverage()").catch(() => null);
    if (cov) ok(`build complete · ${cov.done}/${cov.total} layers`);
  }
  if (flags.debug) {
    const stats = await page("modelStats()").catch(() => null);
    if (stats) log(`model: ${stats.items} items · ${stats.tasks} tasks${stats.truncated ? " · TRUNCATED" : ""}`);
    const lt = await page("longTasks()").catch(() => []);
    const rel = lt.map(([t, d]) => [((t - startPage) / 1000), d]).filter(([t]) => t >= 0);
    const total = rel.reduce((a, b) => a + b[1], 0);
    log(`long tasks: ${rel.length} (${total}ms) ` + rel.slice(0, 12).map(([t, d]) => `${t.toFixed(1)}s:${d}ms`).join(" "));
  }

  await sleep(hold); // let the finale chord ring over the finished page
  if (capture) await send("Page.stopScreencast");
  const stopAt = Date.now();

  if (!capture) {
    log(`probe done: ${((stopAt - wallStart) / 1000).toFixed(2)}s, rAF ${await page("rafCount()")} total`);
    ws.close();
    killChrome();
    cleanupTemp();
    return;
  }

  const audioPath = await pullAudio();

  if (frameCount < 10) throw new Error("too few frames captured");
  // let the async writer finish before ffmpeg reads the folder
  while (writing || frames.length) await sleep(25);

  const gaps = [];
  for (let i = 1; i < times.length; i++) gaps.push(times[i] - times[i - 1]);
  const sorted = [...gaps].sort((a, b) => a - b);
  const med = sorted[Math.floor(sorted.length / 2)] || 33;
  ok(`captured ${frameCount} frames over ${((stopAt - times[0]) / 1000).toFixed(1)}s (median gap ${med}ms ≈ ${(1000 / med).toFixed(0)}fps active)`);
  log(`rebuild video: ${((stopAt - wallStart) / 1000).toFixed(2)}s after setup`);

  // exact real-time pacing from the first frame of the rebuild onward:
  // repeat/drop frames to hit FPS, keeping every stall at its real duration
  let first = times.findIndex((t) => t >= wallStart);
  if (first < 0) first = 0;
  const t0Abs = Math.max(wallStart, times[first]);
  const seqDir = path.join(tmp, "seq");
  fs.mkdirSync(seqDir);
  let acc = 0;
  let seq = 0;
  for (let i = first; i < times.length; i++) {
    const next = i + 1 < times.length ? times[i + 1] : stopAt;
    acc += ((next - Math.max(times[i], t0Abs)) / 1000) * FPS;
    let n = Math.floor(acc);
    acc -= n;
    if (i === first && n === 0) n = 1;
    n = Math.min(n, FPS * 5);
    if (!n) continue;
    const src = path.join(framesDir, "f" + String(i + 1).padStart(6, "0") + ".jpg");
    for (let k = 0; k < n; k++) fs.copyFileSync(src, path.join(seqDir, "s" + String(++seq).padStart(6, "0") + ".jpg"));
  }
  const seconds = seq / FPS;
  log(`retimed to ${seq} output frames, ${seconds.toFixed(2)}s`);
  if (flags.debug) {
    fs.writeFileSync(out + ".times.json", JSON.stringify(times));
    const per = new Map();
    for (let i = first; i < times.length; i++) {
      const s = Math.floor((times[i] - t0Abs) / 1000);
      per.set(s, (per.get(s) || 0) + 1);
    }
    log(`capture per second:`, [...per.entries()].map(([s, n]) => `${s}s:${n}`).join(" "));
  }

  await encodeFrames({ seqDir, seq, seconds, audioPath });
  summary({ seq, seconds, audio: !!audioPath });
  ws.close();
  killChrome();
  cleanupTemp();
})().catch((e) => { fail(e.message || String(e)); if (flags.debug) console.error(e); killChrome(); cleanupTemp(); process.exit(1); });
