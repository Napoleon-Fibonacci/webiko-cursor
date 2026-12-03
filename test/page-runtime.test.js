// Unit tests for the page-side adapter. No browser, no dependencies: the
// factory takes a fake window, so the clock, DOM lock and audio handoff can be
// checked without running Chrome.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const createPageApi = require("../scripts/page-runtime.js");

function styleBag() {
  const props = new Map();
  return {
    props,
    setProperty(k, v) { props.set(k, String(v)); },
  };
}

function makeApp() {
  return {
    last: 0,
    complete: false,
    model: {},
    tour: false,
    hudHidden: false,
    setHudHidden(v) { this.hudHidden = !!v; },
    env: {
      sy: 0,
      geom() { return { sy: this.sy, vh: 800 }; },
      scrollHeight() { return 5000; },
      scrollTo(y) { this.sy = y; },
    },
    view: { host: { style: styleBag() } },
    sfx: { fakeNow: 0 },
    engine: {
      time: 0,
      started: false,
      startTime: null,
      speed: 1,
      ready: true,
      doneCount: 2,
      tasks: [{}, {}, {}],
      cursors: [{ gen: 3, follow: false, leaving: true }],
      mouse: null,
      start() { this.started = true; this.startTime = this.time; },
      backlog() { return 0; },
    },
  };
}

function fakeWindow() {
  const htmlStyle = styleBag();
  const bodyStyle = styleBag();
  const raf = [];
  let rafId = 0;
  let styleEl = null;
  const document = {
    documentElement: {
      style: htmlStyle,
      scrollHeight: 0,
      appendChild() {},
    },
    body: { style: bodyStyle },
    head: { appendChild() {} },
    images: [],
    getElementById(id) { return styleEl && styleEl.id === id ? styleEl : null; },
    createElement(tag) {
      const el = {
        tagName: tag,
        id: "",
        textContent: "",
        style: styleBag(),
        appendChild() {},
        remove() { this.removed = true; },
      };
      if (tag === "style") styleEl = el;
      return el;
    },
    querySelectorAll() { return []; },
    get scrollingElement() { return this.documentElement; },
  };
  const win = {
    document,
    innerHeight: 800,
    scrollTo() {},
    setTimeout,
    clearTimeout,
    console,
    String,
    Uint8Array,
    btoa: (s) => Buffer.from(s, "binary").toString("base64"),
    Image: function () { this.onload = this.onerror = null; },
    getComputedStyle: () => ({ backgroundImage: "" }),
    performance: { now: () => 100, timeOrigin: 1000 },
    requestAnimationFrame(cb) { raf.push(cb); return ++rafId; },
    cancelAnimationFrame() {},
    __swarmRebuild: { app: makeApp() },
  };
  return { win, raf, htmlStyle, bodyStyle, app: win.__swarmRebuild.app };
}

test("lockScroll disables anchoring and smooth scrolling", () => {
  const { win, htmlStyle, bodyStyle } = fakeWindow();
  const api = createPageApi(win);
  assert.equal(api.lockScroll(), true);
  assert.equal(htmlStyle.props.get("scroll-behavior"), "auto");
  assert.equal(htmlStyle.props.get("overflow-anchor"), "none");
  assert.equal(bodyStyle.props.get("scroll-behavior"), "auto");
  assert.equal(bodyStyle.props.get("overflow-anchor"), "none");
  assert.ok(win.document.getElementById("swarm-render-scroll-lock"));
});

test("warm returns media counts without waiting on an empty page", async () => {
  const { win } = fakeWindow();
  const api = createPageApi(win);
  const stats = await api.warm();
  assert.deepEqual(stats, { bg: 0, img: 0, videos: 0, pending: 0, failed: 0 });
});

test("configure applies speed, tour and hud without string interpolation", () => {
  const { win, app } = fakeWindow();
  const api = createPageApi(win);
  assert.equal(api.configure({ speed: 2, hud: false, tour: true }), true);
  assert.equal(app.engine.speed, 2);
  assert.equal(app.tour, true);
  assert.equal(app.hudHidden, true);
  assert.equal(api.setSpeed(24), true);
  assert.equal(app.engine.speed, 24);
});

test("prepare holds engine.start until startNow releases it", () => {
  const { win, app } = fakeWindow();
  const api = createPageApi(win);
  assert.equal(api.prepare(), true);
  app.engine.start();
  assert.equal(app.engine.started, false);
  assert.equal(app.engine.__startHeld, true);

  assert.equal(api.begin(), true);
  assert.equal(api.startNow(3.5), true);
  assert.equal(app.engine.started, true);
  assert.equal(win.__det.audioOffset, 3.5);
  assert.equal(app.sfx.fakeNow, 3.5);
});

test("step advances the clock, drains rAF, and returns render state", () => {
  const { win, app } = fakeWindow();
  const api = createPageApi(win);
  api.prepare();
  api.begin();
  api.startNow(2);

  let ticked = null;
  win.requestAnimationFrame((t) => { ticked = t; app.engine.time = 0.016; });
  const st = api.step(16);

  assert.equal(ticked, 16);
  assert.equal(win.__det.t, 16);
  assert.equal(app.sfx.fakeNow, 2.016);
  assert.deepEqual(st, {
    t: 0.016,
    started: true,
    complete: false,
    done: 2,
    total: 3,
    cursors: 1,
    sy: 0,
  });
});

test("gather spirals cursors in and fade drives overlay opacity", () => {
  const { win, app } = fakeWindow();
  const api = createPageApi(win);
  api.begin();
  assert.equal(api.gather(), true);
  assert.equal(app.engine.flocking, true);
  assert.equal(app.engine.gathering, true);
  assert.equal(app.engine.gatherDur, 1.4);
  assert.equal(app.engine.cursors[0].gen, null);
  assert.equal(app.engine.cursors[0].follow, true);
  assert.equal(app.engine.cursors[0].leaving, false);

  assert.equal(api.fade(0.25), true);
  assert.equal(app.view.host.style.props.get("opacity"), "0.75");
  assert.equal(app.view.host.style.props.get("transition"), "none");
});

test("installTour is idempotent and replaces tourStep", () => {
  const { win, app } = fakeWindow();
  const api = createPageApi(win);
  assert.equal(api.installTour(), true);
  assert.equal(app.__uniformTour, true);
  assert.equal(typeof app.tourStep, "function");
  assert.equal(api.installTour(), false);
});

test("state helpers read the engine through one interface", () => {
  const { win, app } = fakeWindow();
  const api = createPageApi(win);
  assert.equal(api.appReady(), true);
  assert.equal(api.modelReady(), true);
  assert.equal(api.armed(), false);
  assert.deepEqual(api.coverage(), { done: 2, total: 3 });
  assert.equal(api.appComplete(), false);

  api.prepare();
  api.begin();
  assert.equal(api.armed(), true);
  app.complete = true;
  assert.equal(api.appComplete(), true);
  assert.equal(api.startPage(), null);
  assert.equal(api.timeOrigin(), 1000);
  assert.equal(api.rafCount(), 0);
  assert.deepEqual(api.longTasks(), []);
});

test("sound events move from the capture log to the offline replay", () => {
  const { win } = fakeWindow();
  const api = createPageApi(win);
  win.__swarmSfxLog = [
    { t: 0.2, fn: "tap", args: [] },
    { t: 1.2, fn: "intro", args: [] },
  ];
  assert.equal(api.soundEventCount(), 2);
  assert.equal(api.takeSoundEvents(), 2);
  assert.equal(win.__swarmSfxLog, null);
  assert.equal(api.soundEventCount(), 0);
  assert.equal(api.soundEventSample(1), "0.20:tap");
  assert.deepEqual(api.audioFormat(), { sampleRate: 48000, channels: 2 });
});

test("renderSoundChunk keeps the lookback window and skips intro cues", async () => {
  const { win } = fakeWindow();
  class FakeCtx {
    constructor(channels, length, sampleRate) {
      this.numberOfChannels = channels;
      this.length = length;
      this.sampleRate = sampleRate;
      this.data = Array.from({ length: channels }, () => new Float32Array(length));
    }
    async startRendering() {
      return {
        numberOfChannels: this.numberOfChannels,
        getChannelData: (c) => this.data[c],
      };
    }
  }
  const played = [];
  function FakeSound() {}
  FakeSound.prototype.init = () => true;
  FakeSound.prototype.tap = function (...args) {
    played.push({ at: this.fakeNow, args });
  };
  win.OfflineAudioContext = FakeCtx;
  win.__swarmRebuild.debug = { Sound: FakeSound };
  win.__swarmSfxLog = [
    { t: 0.2, fn: "tap", args: ["before-window"] },
    { t: 0.6, fn: "tap", args: ["inside-a"] },
    { t: 1.0, fn: "intro", args: ["intro-is-skipped"] },
    { t: 1.9, fn: "tap", args: ["inside-b"] },
    { t: 2.0, fn: "tap", args: ["after-window"] },
  ];
  const api = createPageApi(win);
  api.takeSoundEvents();

  const total = await api.renderSoundChunk({ start: 1, end: 2, lookback: 0.5 });
  assert.deepEqual(played.map((p) => p.args[0]), ["inside-a", "inside-b"]);
  assert.ok(Math.abs(played[0].at - 0.1) < 1e-9);
  assert.ok(Math.abs(played[1].at - 1.4) < 1e-9);

  const raw = Buffer.from(api.readChunk(0, total), "base64");
  assert.equal(raw.length, 48000 * 2 * 2);
  assert.equal(api.readChunk(0, 10).length, 10);
  assert.equal(api.clearChunk(), true);
  assert.equal(api.readChunk(0, 10), "");
});

test("armOfflineAudio rewires AudioContext and reports the format", () => {
  const { win } = fakeWindow();
  class FakeCtx {
    constructor(channels, length, sampleRate) {
      this.channels = channels;
      this.length = length;
      this.sampleRate = sampleRate;
    }
  }
  win.OfflineAudioContext = FakeCtx;
  const api = createPageApi(win);
  assert.equal(api.armOfflineAudio(), true);
  assert.ok(win.__offline instanceof FakeCtx);
  assert.equal(win.__offline.channels, 2);
  assert.equal(win.__offline.sampleRate, 48000);
  assert.equal(win.__swarmOffline, true);
  assert.deepEqual(win.__swarmSfxLog, []);
  assert.equal(new win.AudioContext(), win.__offline);
});

test("stop removes the compositor keep-alive dot", () => {
  const { win } = fakeWindow();
  const api = createPageApi(win);
  api.begin();
  assert.equal(api.stop(), true);
  assert.equal(typeof win.__det.stop, "function");
});
