// Page-side runtime for the swarm renderer.
//
// This file is a real module, not a template literal: Node reads it, syntax
// checks it, and injects the same source into the page through CDP. It installs
// a single `window.__swarmPage` object, so the renderer talks to one interface
// instead of reaching into `window.__det`, `window.__rec` and friends.
//
// The factory form keeps it testable in Node with a fake window:
//   const createPageApi = require("./page-runtime.js");
//   const api = createPageApi(fakeWindow);
(function (root, factory) {
  // A page may expose a global `module` (old bundlers, stubs). In a browser the
  // window wins; in Node the CommonJS export exposes the factory for tests.
  if (typeof window !== "undefined") root.__swarmPage = factory(root);
  else if (typeof module === "object" && module.exports) module.exports = factory;
  else root.__swarmPage = factory(root);
})(typeof window !== "undefined" ? window : globalThis, function (win) {
  "use strict";

  const api = {};
  const app = () => (win.__swarmRebuild && win.__swarmRebuild.app) || null;
  const engine = () => {
    const a = app();
    return a && a.engine;
  };

  // ---------------------------------------------------------------- page setup
  // The tour scrolls the page itself. Two browser behaviours fight it:
  //  - scroll anchoring silently nudges scrollY when content above the viewport
  //    changes height (lazy media, React re-renders). That shows up in the video
  //    as the whole page jolting up mid-scroll.
  //  - a page-wide `scroll-behavior: smooth` turns every page-initiated
  //    scrollTo into an animation that outlives the frame it was made for.
  api.lockScroll = () => {
    const doc = win.document;
    const html = doc.documentElement;
    let st = doc.getElementById("swarm-render-scroll-lock");
    if (!st) {
      st = doc.createElement("style");
      st.id = "swarm-render-scroll-lock";
      st.textContent = "html,body,*{scroll-behavior:auto!important}*{overflow-anchor:none!important}";
      (doc.head || html).appendChild(st);
    }
    html.style.setProperty("scroll-behavior", "auto", "important");
    html.style.setProperty("overflow-anchor", "none", "important");
    if (doc.body) {
      doc.body.style.setProperty("scroll-behavior", "auto", "important");
      doc.body.style.setProperty("overflow-anchor", "none", "important");
    }
    return true;
  };

  api.scrollHeight = () => {
    const se = win.document.scrollingElement || win.document.documentElement;
    return se ? se.scrollHeight : 0;
  };

  // Images/sections only load when scrolled into view, and a blueprint captured
  // before that misses them.
  api.warm = async () => {
    const doc = win.document;
    const se = doc.scrollingElement || doc.documentElement;
    const wait = (ms) => new Promise((r) => win.setTimeout(r, ms));
    // Promise.race leaves the timeout pending, which keeps Node's event loop
    // alive when the page work finishes early. Clear it on the winning branch.
    const race = (p, ms) => new Promise((resolve) => {
      const t = win.setTimeout(resolve, ms);
      p.then((v) => { win.clearTimeout(t); resolve(v); }, () => { win.clearTimeout(t); resolve(); });
    });
    for (const img of doc.images) img.loading = "eager";
    const H = Math.min(se.scrollHeight, 60000);
    for (let y = 0; y < H; y += win.innerHeight * 0.7) {
      win.scrollTo(0, y);
      await wait(130);
    }
    win.scrollTo(0, 0);

    // An <img> inside a hidden carousel/tab never fetches, then pops in blank
    // the moment the tour reveals it. Slides with a srcset would pull the
    // 4000px original, so pin them to a sane width before they start.
    for (const img of doc.images) {
      const hidden = img.getBoundingClientRect().width === 0;
      const ss = img.getAttribute("srcset");
      if (!hidden || !ss) continue;
      const cands = ss.split(",").map((s) => {
        const p = s.trim().split(/\s+/);
        return { u: p[0], w: parseInt(p[1], 10) || 0 };
      }).filter((c) => c.u);
      const pick = cands.find((c) => c.w >= 900) || cands[cands.length - 1];
      if (pick && pick.u) { img.srcset = ""; img.src = pick.u; }
    }

    // CSS background art (heroes, section headers) is invisible to
    // document.images; preload what the page actually computed.
    const bg = new Set();
    let n = 0;
    for (const el of doc.querySelectorAll("*")) {
      if (++n > 4000 || bg.size > 400) break;
      const bi = win.getComputedStyle(el).backgroundImage;
      if (!bi || bi.indexOf("url(") < 0) continue;
      for (const s of bi.match(/url\(([^)]+)\)/g) || []) {
        const u = s.slice(4, -1).replace(/["']/g, "").trim();
        if (u && u.indexOf("data:") !== 0) bg.add(u);
      }
    }
    const preload = (u) => new Promise((res) => {
      const i = new win.Image();
      i.onload = i.onerror = () => res();
      i.src = u;
    });
    await race(Promise.all([...bg].map(preload)), 60000);

    // Hero videos paint their first frame late (often pure black); make sure
    // one is decoded before the lead-in starts, or the intro records a void.
    const vids = [...doc.querySelectorAll("video")];
    for (const v of vids) {
      v.muted = true;
      v.playsInline = true;
      const p = v.play();
      if (p && p.catch) p.catch(() => {});
    }
    await race(Promise.all(vids.map((v) => new Promise((res) => {
      if (v.readyState >= 2) return res();
      const done = () => { v.removeEventListener("loadeddata", done); v.removeEventListener("error", done); res(); };
      v.addEventListener("loadeddata", done);
      v.addEventListener("error", done);
      win.setTimeout(done, 20000);
    }))), 20000);

    // Never start recording while assets are still downloading: a blank tile
    // that appears mid-tour is worse than waiting. Errored images count as
    // done (complete=true), so a 404 cannot stall the render forever.
    const deadline = Date.now() + 240000;
    let pending = 0;
    while (Date.now() < deadline) {
      pending = 0;
      for (const i of doc.images) if (!i.complete) pending++;
      if (pending === 0) break;
      await wait(500);
    }
    const imgs = [...doc.images];
    return {
      bg: bg.size, img: imgs.length, videos: vids.length, pending,
      failed: imgs.filter((i) => i.complete && i.naturalWidth === 0).length,
    };
  };

  // ---------------------------------------------------------------- app config
  api.appReady = () => !!engine();
  api.armed = () => !!(win.__det && win.__det.armed);
  api.appComplete = () => !!(app() && app().complete);
  api.modelReady = () => {
    const a = app();
    return !!(a && a.model && a.engine && a.engine.ready);
  };
  api.startPage = () => (win.__startPage == null ? null : win.__startPage);
  api.timeOrigin = () => win.performance.timeOrigin;
  api.rafCount = () => win.__rafN || 0;
  api.longTasks = () => win.__long || [];

  api.configure = ({ speed, hud, tour }) => {
    const a = app();
    if (!a) return false;
    a.engine.speed = speed;
    if (tour) a.tour = true;
    if (!hud) a.setHudHidden(true);
    return true;
  };
  api.setSpeed = (speed) => {
    const a = app();
    if (!a) return false;
    a.engine.speed = speed;
    return true;
  };
  api.setMouse = (x, y) => {
    const a = app();
    if (!a) return false;
    a.engine.mouse = { x, y };
    return true;
  };
  api.coverage = () => {
    const E = engine();
    return E ? { done: E.doneCount, total: E.tasks.length } : null;
  };
  // Task coverage alone cannot prove a page was fully captured: a large DOM can
  // hit the item cap and silently drop its tail (typically the footer).
  api.modelStats = () => {
    const a = app();
    const m = a && a.model;
    if (!m) return null;
    return { items: m.items.length, tasks: m.tasks.length, truncated: !!m.truncated };
  };
  api.state = () => {
    const a = app();
    if (!a || !a.engine) return null;
    return {
      t: a.engine.time, started: !!a.engine.started,
      complete: !!a.complete, done: a.engine.doneCount, total: a.engine.tasks.length,
      cursors: a.engine.cursors.length, sy: a.env.geom().sy,
    };
  };

  // ------------------------------------------------------ deterministic clock
  // The deterministic clock is installed *before* the build starts, so the
  // pre-build flock (the swarm circling the viewport) becomes the lead-in.
  // engine.start() is held until those intro frames are rendered: the app calls
  // it from a wall-clock timer, which would otherwise fire while the intro is
  // still being captured.
  api.prepare = () => {
    const a = app();
    if (!a || !a.engine) return false;
    if (a.__detPrepared) return true;
    a.__detPrepared = true;
    win.__startPage = null;
    const E = a.engine;
    E.__realStart = E.start.bind(E);
    E.start = function () {
      if (!win.__detStartAllowed) { E.__startHeld = true; return; }
      return E.__realStart();
    };
    const prev = E.onStart;
    E.onStart = function () {
      if (prev) prev.call(this);
      win.__startPage = win.performance.now();
      if (win.__det) win.__det.startedAt = win.__det.t;
    };
    return true;
  };

  api.begin = () => {
    const a = app();
    if (!a || !a.engine) return false;
    const E = a.engine;
    const q = new Map();
    let id = 0;
    win.__det = { armed: true, released: false, t: a.last || 0, q };
    win.__det.startNow = (offset = 0) => {
      win.__det.audioOffset = offset;
      const A0 = app();
      if (A0 && A0.sfx && A0.sfx.fakeNow != null) A0.sfx.fakeNow = offset;
      win.__detStartAllowed = true;
      if (!E.started) E.__realStart();
      return !!E.started;
    };
    // Headless Chrome only produces compositor frames on demand, and an idle
    // page makes Page.captureScreenshot wait ~1s for a fresh frame. A 2x2
    // almost transparent dot that changes opacity on every native frame keeps
    // the compositor at 60Hz, which brings each capture down to ~80ms.
    const rawRAF = win.requestAnimationFrame.bind(win);
    const rawCAF = win.cancelAnimationFrame.bind(win);
    const doc = win.document;
    const dot = doc.createElement("div");
    dot.style.cssText = "position:fixed;left:0;top:0;width:2px;height:2px;background:#000;pointer-events:none;z-index:-1;opacity:.002";
    (doc.documentElement || doc.body).appendChild(dot);
    let keepId = 0, k = 0;
    (function keep() {
      dot.style.opacity = (++k % 2) ? ".002" : ".004";
      keepId = rawRAF(keep);
    })();
    win.requestAnimationFrame = (cb) => { q.set(++id, cb); return id; };
    win.cancelAnimationFrame = (i) => q.delete(i);
    win.__det.stop = () => { rawCAF(keepId); dot.remove(); };
    win.__det.step = (ms) => {
      win.__det.t += ms;
      const A0 = app();
      // Sound events scheduled during this step should be heard on the frame
      // that shows them: pin the synth clock to this frame's video time.
      if (A0 && A0.sfx && A0.sfx.fakeNow != null) {
        const rel = A0.engine.startTime != null ? Math.max(0, A0.engine.time - A0.engine.startTime) : 0;
        A0.sfx.fakeNow = (win.__det.audioOffset || 0) + rel + ms / 1000;
      }
      const cbs = [...q.values()];
      q.clear();
      for (const cb of cbs) {
        try { cb(win.__det.t); } catch (e) { (win.console || console).error(e); }
      }
      const A = app();
      return {
        t: A.engine.time, started: !!A.engine.started,
        complete: !!A.complete, done: A.engine.doneCount, total: A.engine.tasks.length,
        cursors: A.engine.cursors.length, sy: A.env.geom().sy,
      };
    };
    return true;
  };

  api.startNow = (offset) => {
    if (!win.__det || !win.__det.startNow) return false;
    return win.__det.startNow(offset);
  };

  api.step = (ms) => (win.__det && win.__det.step ? win.__det.step(ms) : null);

  // Outro: the swarm spirals into a tight knot mid-screen, then holds while
  // the overlay fades. (The extension's release fly-off is not used here.)
  api.gather = () => {
    if (!win.__det) return false;
    win.__det.released = true;
    const a = app();
    if (!a) return false;
    const En = a.engine;
    En.flocking = true;
    En.gathering = true;
    En.gatherT = 0;
    En.gatherDur = 1.4;
    for (const c of En.cursors) { c.gen = null; c.follow = true; c.leaving = false; }
    return true;
  };

  // Whole overlay fade, stepped so it follows video time.
  api.fade = (k) => {
    const a = app();
    if (a && a.view && a.view.host) {
      a.view.host.style.setProperty("transition", "none", "important");
      a.view.host.style.setProperty("opacity", String(Math.max(0, Math.min(1, 1 - k))), "important");
    }
    return true;
  };

  api.stop = () => {
    if (win.__det && win.__det.stop) win.__det.stop();
    return true;
  };

  // The tour scrolls integer pixels per frame, and its accumulator turns a
  // 3.83px/frame move into a 3,4,4 rhythm — a 25% velocity dip every 6 frames,
  // which reads as judder on high-contrast text. Rounding the whole step keeps
  // the delta constant at full speed (4px/frame) and monotonic while ramping.
  api.installTour = () => {
    const a = app();
    if (!a || a.__uniformTour) return false;
    a.__uniformTour = true;
    const MIN = 8; // MIN_AGENTS inside swarm.js
    a.tourStep = function (dt) {
      const E = this.engine;
      if (!E.started) return;
      const g = this.env.geom();
      const maxY = this.env.scrollHeight() - g.vh;
      if (g.sy >= maxY - 1) { this.tourV = 0; return; }
      const crew = Math.max(MIN, E.cursors.filter((c) => !c.leaving).length);
      const backlog = E.backlog();
      const target = backlog <= Math.max(4, crew * 0.6) ? 230 : backlog <= crew * 1.5 ? 80 : 0;
      this.tourV += (target - this.tourV) * Math.min(1, dt * 2.5);
      const d = Math.round(this.tourV * dt);
      if (d) this.env.scrollTo(Math.min(maxY, g.sy + d));
    };
    return true;
  };

  // ---------------------------------------------------------------- audio
  const SR = 48000, CHANNELS = 2;
  let events = [];
  let chunkB64 = "";

  api.audioFormat = () => ({ sampleRate: SR, channels: CHANNELS });

  api.armOfflineAudio = () => {
    const Ctx = win.OfflineAudioContext || win.webkitOfflineAudioContext;
    if (!Ctx) return false;
    win.__offline = new Ctx(2, 1, SR);
    win.__swarmOffline = true;
    win.__swarmSfxLog = [];
    const Patched = function () { return win.__offline; };
    if (win.AudioContext) Patched.prototype = win.AudioContext.prototype;
    win.AudioContext = win.webkitAudioContext = Patched;
    return true;
  };

  api.takeSoundEvents = () => {
    events = win.__swarmSfxLog || [];
    win.__swarmSfxLog = null; // do not log the replay
    return events.length;
  };
  api.soundEventCount = () => (win.__swarmSfxLog || []).length;
  api.soundEventSample = (limit = 10) => {
    const log = events.length ? events : (win.__swarmSfxLog || []);
    return log.slice(0, limit).map((e) => e.t.toFixed(2) + ":" + e.fn).join(" ");
  };

  // Render one fixed-length chunk of the soundtrack. The renderer keeps the
  // lookback window and slices the PCM itself, so multi-megabyte base64 never
  // crosses the DevTools socket in one response.
  api.renderSoundChunk = async ({ start, end, lookback }) => {
    const Ctx = win.OfflineAudioContext || win.webkitOfflineAudioContext;
    if (!Ctx) return 0;
    const c0 = Math.max(0, start - lookback);
    const s0 = Math.round(start * SR), s1 = Math.round(end * SR);
    const r0 = Math.round(c0 * SR), r1 = s1;
    const n = s1 - s0, skip = s0 - r0;
    const ctx = new Ctx(CHANNELS, r1 - r0, SR);
    win.__offline = ctx;
    const Sfx = win.__swarmRebuild && win.__swarmRebuild.debug && win.__swarmRebuild.debug.Sound;
    if (!Sfx) return 0;
    const sfx = new Sfx();
    if (!sfx.init()) return 0;
    const t0 = r0 / SR;
    for (const ev of events) {
      if (ev.t < t0 || ev.t >= end) continue;
      if (ev.fn === "intro") continue; // the clip starts at the rebuild
      sfx.fakeNow = ev.t - t0;
      try { sfx[ev.fn](...ev.args); } catch (_) {}
    }
    sfx.fakeNow = (r1 - r0) / SR;
    const buf = await ctx.startRendering();
    const chs = [];
    for (let c = 0; c < buf.numberOfChannels; c++) chs.push(buf.getChannelData(c));
    const ab = new ArrayBuffer(n * chs.length * 2);
    const dv = new DataView(ab);
    let o = 0;
    for (let i = skip; i < skip + n; i++) for (let c = 0; c < chs.length; c++) {
      const v = Math.max(-1, Math.min(1, chs[c][i]));
      dv.setInt16(o, v < 0 ? v * 0x8000 : v * 0x7fff, true);
      o += 2;
    }
    const bytes = new win.Uint8Array(ab);
    let s = "";
    for (let i = 0; i < bytes.length; i += 0x8000) s += win.String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    chunkB64 = win.btoa(s);
    return chunkB64.length;
  };
  api.readChunk = (offset, length) => chunkB64.slice(offset, offset + length);
  api.clearChunk = () => { chunkB64 = ""; return true; };

  // Capture the extension's synthesized audio as opus/webm: tap the master gain.
  api.armLiveAudio = () => {
    const Orig = win.AudioContext || win.webkitAudioContext;
    win.__rec = { chunks: [], rec: null, tap: "no" };
    const Patched = function (...a) {
      const ctx = new Orig(...a);
      try {
        const dest = ctx.createMediaStreamDestination();
        const rec = new win.MediaRecorder(dest.stream, { mimeType: "audio/webm;codecs=opus" });
        rec.ondataavailable = (e) => {
          if (e.data && e.data.size) {
            win.__rec.chunks.push({ t: Math.round(win.performance.now()), s: e.data.size, b: e.data });
          }
        };
        win.__rec.ctx = ctx;
        const oc = ctx.createGain.bind(ctx);
        ctx.createGain = function (...g) {
          const gain = oc(...g);
          const oconn = gain.connect.bind(gain);
          gain.connect = function (node, ...r) {
            if (node === ctx.destination) {
              try {
                oconn(dest, ...r);
                win.__rec.rec = rec;
                win.__rec.arm = () => {
                  try { rec.start(250); win.__rec.tap = "ok"; }
                  catch (e) { win.__rec.tap = "arm:" + e.message; }
                };
                win.__rec.tap = "armed";
              } catch (e) { win.__rec.tap = "fail:" + e.message; }
              // Never reach the speakers: the recording tap above is the only
              // consumer, so a render is silent even on the machine doing it.
              return gain;
            }
            return oconn(node, ...r);
          };
          return gain;
        };
      } catch (e) { win.__rec.tap = "outer:" + e.message; }
      return ctx;
    };
    Patched.prototype = Orig.prototype;
    Object.setPrototypeOf(Patched, Orig);
    win.AudioContext = win.webkitAudioContext = Patched;
    return true;
  };

  api.takeLiveAudio = async () => {
    const r = win.__rec && win.__rec.rec;
    if (!r || r.state === "inactive") return "";
    await new Promise((res) => { r.onstop = res; r.stop(); });
    const b = new win.Blob(win.__rec.chunks.map((c) => c.b), { type: "audio/webm" });
    return await new Promise((res) => {
      const f = new win.FileReader();
      f.onload = () => res(f.result.split(",")[1]);
      f.readAsDataURL(b);
    });
  };
  api.liveAudioState = () => {
    const r = win.__rec;
    if (!r) return "missing";
    const c = r.chunks;
    return JSON.stringify({ tap: r.tap, state: r.rec && r.rec.state, n: c.length, bytes: c.reduce((a, b) => a + b.s, 0) });
  };
  api.resumeAudio = () => {
    const r = win.__rec;
    if (r && r.ctx && r.ctx.state !== "running") {
      r.ctx.resume();
      r.suspended = (r.suspended || 0) + 1;
    }
    return true;
  };

  // ------------------------------------------------------------ live helpers
  // Mark the exact moment the rebuild begins (engine.start) and arm the audio
  // recorder there too, so video and sound share one t=0.
  api.installStartPoll = () => {
    win.__startPage = null;
    const gen = win.__pollGen = (win.__pollGen || 0) + 1;
    (function poll() {
      if (win.__pollGen !== gen) return;
      const a = app();
      if (a && a.engine && a.engine.started) {
        win.__startPage = win.performance.now();
        if (win.__rec && win.__rec.arm) win.__rec.arm();
        return;
      }
      win.requestAnimationFrame(poll);
    })();
    return true;
  };

  api.installInstrumentation = () => {
    win.__rafN = 0;
    win.__long = [];
    try {
      new win.PerformanceObserver((l) => {
        for (const e of l.getEntries()) win.__long.push([Math.round(e.startTime - win.performance.timeOrigin), Math.round(e.duration)]);
      }).observe({ entryTypes: ["longtask"] });
    } catch (_) {}
    (function tick() { win.__rafN++; win.requestAnimationFrame(tick); })();
    return true;
  };

  // Headless Chrome never vsyncs: rAF can run at 100–250fps, so the compositor
  // produces far more frames than the screencast pipe can deliver and drops
  // them in bursts. Cap the page at 60Hz so every rendered frame is captured.
  api.capRaf = () => {
    const raw = win.requestAnimationFrame.bind(win);
    const q = new Map();
    let id = 0, next = 0;
    raw(function tick(t) {
      if (t >= next) {
        next = t + 15; // just under one 60Hz tick, so every vsync passes
        const cbs = [...q.values()];
        q.clear();
        for (const cb of cbs) { try { cb(t); } catch (e) {} }
      }
      raw(tick);
    });
    win.requestAnimationFrame = (cb) => { q.set(++id, cb); return id; };
    win.cancelAnimationFrame = (i) => q.delete(i);
    return true;
  };

  api.restart = () => {
    if (!win.__swarmRebuild) return false;
    win.__swarmRebuild.stop(false);
    win.__swarmRebuild.start();
    return true;
  };

  return api;
});
