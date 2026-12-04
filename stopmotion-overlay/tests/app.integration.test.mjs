// Integration tests for app.js inside a sandboxed fake browser environment.
// No real DOM is available, so we provide just enough stub surface:
// elements with addEventListener/getContext/style/classList, createImageBitmap,
// fetch, and window.  These tests focus on the swap lifecycle, the 3-image
// budget and interleaved (rapid successive) pair changes.
//
// Run: node tests/app.integration.test.mjs

import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import path from 'node:path';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const core = require(path.join(here, '..', 'app', 'static', 'overlay-core.js'));

let passed = 0;
const test = async (name, fn) => { await fn(); passed += 1; console.log('  ok -', name); };

// ---- fakes ----------------------------------------------------------------

function makeClassList() {
  const set = new Set();
  return {
    add: (c) => set.add(c),
    remove: (c) => set.delete(c),
    contains: (c) => set.has(c),
  };
}

function makeElement(id) {
  const listeners = new Map();
  const el = {
    id,
    width: 360,
    height: 240,
    style: {},
    classList: makeClassList(),
    disabled: false,
    hidden: false,
    textContent: '',
    files: null,
    value: '55',
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatch(type, event) {
      return (listeners.get(type) || []).map((fn) => fn(event));
    },
    click() {
      this.dispatch('click', {});
    },
    getContext() {
      return makeContext(id);
    },
  };
  return el;
}

// Recorded 2D context: tracks transform changes and every drawImage call so
// tests can assert the aligned source-rectangle clipping. The optional
// options.paintFailOn lets a test force a draw failure on a given canvas id.
const drawLog = [];
function makeContext(canvasId) {
  return {
    canvasId,
    transform: [1, 0, 0, 1, 0, 0],
    clearRect() {},
    fillText() {}, beginPath() {}, arc() {}, fill() {}, stroke() {}, fillRect() {},
    setTransform(a, b, c, d, e, f) { this.transform = [a, b, c, d, e, f]; },
    drawImage(...args) {
      if (canvasId === 'paint-fail') {
        throw new Error('simulated draw failure on ' + canvasId);
      }
      drawLog.push({ canvas: canvasId, args: args.slice(), transform: this.transform.slice() });
    },
  };
}

class FakeFormData {
  constructor() { this.pairs = []; }
  append(key, value) { this.pairs.push([key, value]); }
  get(key) { const found = this.pairs.find(([k]) => k === key); return found ? found[1] : null; }
}

function makeEnvironment(options = {}) {
  drawLog.length = 0;
  const ids = [
    'file-ref', 'file-try', 'canvas-ref', 'canvas-try', 'hint-ref', 'hint-try',
    'clear-ref', 'clear-try', 'marks-ref', 'marks-try', 'apply', 'retry',
    'opacity', 'opacity-value', 'status', 'stage', 'layer-ref', 'layer-try',
    'transform-info', 'info-scale', 'info-rotate', 'info-translate',
    'info-residual',
  ];
  const elements = new Map(ids.map((id) => [id, makeElement(id)]));
  const stageParent = { clientWidth: 800 };
  elements.get('stage').parentElement = stageParent;
  const windowListeners = new Map();

  let bitmapId = 0;
  const liveBitmaps = new Map();
  let peak = 0;
  let probeArmed = false;
  const createImageBitmap = async (file) => {
    if (options.badFiles && options.badFiles.has(file.name)) {
      throw new Error('decode failed for ' + file.name);
    }
    // The optional gate blocks swap probes only when explicitly enabled via
    // gateOnDecode; previews always run immediately.
    if (options.gateFactory && options.gateOnDecode && probeArmed) {
      await options.gateFactory();
    }
    if (options.decodeDelay) await new Promise((r) => setTimeout(r, options.decodeDelay));
    const id = ++bitmapId;
    const bitmap = {
      id,
      width: file.width,
      height: file.height,
      closed: false,
      close() {
        if (this.closed) return;
        this.closed = true;
        liveBitmaps.delete(id);
      },
    };
    liveBitmaps.set(id, bitmap);
    peak = Math.max(peak, liveBitmaps.size);
    return bitmap;
  };

  const fetchCalls = [];
  const fetch = async (_url, init) => {
    fetchCalls.push(init);
    if (options.gateFactory) await options.gateFactory();
    const file = init.body && init.body.get ? init.body.get('image') : null;
    const reject = options.rejectOnCall && options.rejectOnCall(fetchCalls.length, file);
    if (reject) {
      return {
        ok: false,
        status: 422,
        json: async () => ({ ok: false, reason: '服务端拒绝：' + (file && file.name) }),
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ ok: true, width: file.width, height: file.height }),
    };
  };

  const sandbox = {
    console,
    setTimeout,
    Promise,
    Map,
    Set,
    Object,
    Array,
    Math,
    JSON,
    Error,
    FormData: FakeFormData,
    OverlayCore: core,
    createImageBitmap,
    fetch,
    // No layout in the fake DOM; the resize path is exercised by dispatching
    // the window 'resize' listener and changing stageParent.clientWidth.
    ResizeObserver: function ResizeObserver() {
      return { observe() {}, unobserve() {}, disconnect() {} };
    },
  };
  sandbox.window = {
    OverlayCore: core,
    addEventListener(type, fn) {
      if (!windowListeners.has(type)) windowListeners.set(type, []);
      windowListeners.get(type).push(fn);
    },
    dispatchResize() {
      (windowListeners.get('resize') || []).forEach((fn) => fn());
    },
  };
  sandbox.document = {
    getElementById: (id) => elements.get(id),
    // Offscreen staging canvases created by the atomic paint path.
    createElement(tag) {
      if (tag !== 'canvas') throw new Error('unexpected element: ' + tag);
      return makeElement('offscreen-canvas');
    },
  };

  const context = vm.createContext(sandbox);
  const appSource = readFileSync(
    path.join(here, '..', 'app', 'static', 'app.js'), 'utf8'
  );
  vm.runInContext(appSource, context, { filename: 'app.js' });

  return {
    elements,
    sandbox,
    overlay: sandbox.window.__overlay,
    stageParent,
    drawLog,
    stats: {
      get liveBitmapCount() { return liveBitmaps.size; },
      get peak() { return peak; },
      get fetchCalls() { return fetchCalls.length; },
      closedBitmapIds: () => Array.from(liveBitmaps.keys()),
    },
    chooseFile(role, file) {
      const input = elements.get(role === 'ref' ? 'file-ref' : 'file-try');
      input.files = [file];
      input.dispatch('change', { target: input });
    },
    clickApply() { probeArmed = true; elements.get('apply').dispatch('click', {}); },
    clickRetry() { elements.get('retry').dispatch('click', {}); },
    setViewportWidth(px) {
      stageParent.clientWidth = px;
      sandbox.window.dispatchResize();
    },
    // Force the next visible-layer publish draw to fail, exercising the
    // keep-previous-pair rollback path.
    armPaintFailure(canvasId) {
      const target = elements.get(canvasId);
      target.originalGetContext = target.getContext;
      target.getContext = () => makeContext('paint-fail');
    },
    disarmPaintFailure(canvasId) {
      const target = elements.get(canvasId);
      if (target.originalGetContext) target.getContext = target.originalGetContext;
    },
    setMarks(role, marks) {
      this.overlay.pending[role].marks = marks.map((p) => ({ ...p }));
    },
    // Directly install a pending pair without going through async preview
    // decoding, so interleave tests control state with full determinism.
    // `w` gives both frames one width; `refW`/`tryW` allow differing widths
    // (e.g. a test shot wider than the reference frame).
    injectPending(p) {
      const refW = p.refW || p.w;
      const tryW = p.tryW || p.w;
      const refFile = goodFile(p.ref, refW, 300);
      const tryFile = goodFile(p.try, tryW, 300);
      this.overlay.pending.ref = {
        file: refFile, width: refW, height: 300, previewScale: 0.9,
        marks: p.rm.map((x) => ({ ...x })),
      };
      this.overlay.pending.try = {
        file: tryFile, width: tryW, height: 300, previewScale: 0.9,
        marks: p.tm.map((x) => ({ ...x })),
      };
    },
    async waitForPreview(role) {
      const deadline = Date.now() + 2000;
      while (!this.overlay.pending[role] && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 5));
      }
      if (!this.overlay.pending[role]) throw new Error('preview for ' + role + ' never loaded');
    },
    statusText() { return elements.get('status').textContent; },
    statusKind() { return elements.get('status').className; },
  };
}

const goodFile = (name, width = 400, height = 300) =>
  ({ name, width, height, type: 'image/png' });
const refMarks = [{ x: 90, y: 80 }, { x: 300, y: 210 }];
const tryMarks = [{ x: 120, y: 60 }, { x: 250, y: 240 }];

async function settle() {
  // The decode chain is microtask-driven; flush microtasks first so chained
  // previews actually run, then allow any decode-delay timers to elapse.
  for (let i = 0; i < 10; i += 1) {
    await Promise.resolve();
  }
  await new Promise((r) => setTimeout(r, 90));
  for (let i = 0; i < 10; i += 1) {
    await Promise.resolve();
  }
}

// ---- tests ----------------------------------------------------------------

await test('successful swap commits two bitmaps and holds peak at three', async () => {
  const env = makeEnvironment();
  env.chooseFile('ref', goodFile('a-ref.png'));
  env.chooseFile('try', goodFile('a-try.png'));
  await settle();
  env.setMarks('ref', refMarks);
  env.setMarks('try', tryMarks);
  env.clickApply();
  await settle();

  // After painting, bitmaps are closed and slots released: displayed pixels
  // live in the canvas backing stores, so the steady state holds none.
  assert.equal(env.stats.liveBitmapCount, 0, 'bitmaps released after paint');
  assert.ok(env.overlay.committed, 'overlay committed');
  assert.ok(env.stats.peak <= 3, 'peak decoded images must stay <= 3, got ' + env.stats.peak);
  assert.ok(env.statusKind().includes('ok'));
  assert.equal(env.overlay.slots.size, 0);

  // The committed transform maps both try marks onto the ref marks.
  const t = env.overlay.committed.transform;
  for (let i = 0; i < 2; i += 1) {
    const q = core.applySimilarity(t, tryMarks[i]);
    assert.ok(Math.abs(q.x - refMarks[i].x) < 1e-9);
    assert.ok(Math.abs(q.y - refMarks[i].y) < 1e-9);
  }

  // The on-screen CSS transform must scale first then apply the similarity, so
  // the marks still coincide after the responsive fit. Here the 800px window is
  // wider than the 400px frame, so widening enlarges the display: fit === 2.
  const fit = 800 / env.overlay.committed.dims.ref.width;
  const css = env.elements.get('layer-try').style.transform;
  assert.ok(
    css.startsWith('scale(' + fit + ') matrix('),
    'unexpected transform order: ' + css
  );
  const nums = css.match(/-?\d+(\.\d+)?/g).map(Number);
  const [a, b, c, d, e, f] = nums.slice(1);
  const m = core.toCssMatrix(t);
  assert.ok(Math.abs(a - m.a) < 1e-6 && Math.abs(b - m.b) < 1e-6);
  assert.ok(Math.abs(e - m.e * fit) < 1e-6 && Math.abs(f - m.f * fit) < 1e-6);
  // The reference layer uses the identical fit, so the two layers stay aligned.
  assert.equal(
    env.elements.get('layer-ref').style.transform,
    'scale(' + fit + ')'
  );
});

await test('coincident marks reject the pair and leave no overlay behind', async () => {
  const env = makeEnvironment();
  env.chooseFile('ref', goodFile('b-ref.png'));
  env.chooseFile('try', goodFile('b-try.png'));
  await settle();
  env.setMarks('ref', [{ x: 10, y: 10 }, { x: 10.4, y: 10 }]);
  env.setMarks('try', tryMarks);
  env.clickApply();
  await settle();
  assert.equal(env.overlay.committed, null);
  assert.ok(env.statusText().includes('参考帧的两个标记重合'));
  assert.equal(env.stats.fetchCalls, 0, 'no server call before mark validation');
});

await test('server-rejected image explains the reason and keeps the old overlay', async () => {
  // Calls 1-2 validate the first healthy pair; call 4 rejects the second try.
  const env = makeEnvironment({
    rejectOnCall: (n, file) => n === 4 && file && file.name === 'c-try.png',
  });
  env.chooseFile('ref', goodFile('c-ref.png'));
  env.chooseFile('try', goodFile('c-try.png'));
  await settle();
  env.setMarks('ref', refMarks);
  env.setMarks('try', tryMarks);
  env.clickApply();
  await settle();
  const firstOverlay = env.overlay.committed;
  assert.ok(firstOverlay, 'first pair commits');

  // Second pair with a bad test-shot image.
  env.chooseFile('ref', goodFile('d-ref.png'));
  env.chooseFile('try', goodFile('c-try.png'));
  await settle();
  env.setMarks('ref', [{ x: 1, y: 1 }, { x: 2, y: 2 }]);
  env.setMarks('try', [{ x: 3, y: 3 }, { x: 4, y: 4 }]);
  env.clickApply();
  await settle();
  assert.equal(env.overlay.committed, firstOverlay, 'previous overlay retained');
  assert.ok(env.statusText().includes('试拍帧图片无效'));
  assert.ok(env.statusText().includes('服务端拒绝'));
  assert.equal(env.stats.liveBitmapCount, 0, 'no bitmaps linger after a rejected swap');
});

await test('interleaved swaps: only the last selection commits', async () => {
  // Deterministic interleave. Probe decodes block on a shared gate, and the
  // three applies are fired synchronously back-to-back, so generations 1-3 all
  // exist (with 1 and 2 stale) before any full-size decode completes. When the
  // gate opens, only generation 3 decodes and commits.
  const sharedGate = createGate();
  const env = makeEnvironment({
    gateFactory: () => sharedGate.promise,
    gateOnDecode: true,
  });

  const pairs = [
    { ref: 'e1-ref.png', try: 'e1-try.png', w: 400, rm: refMarks, tm: tryMarks },
    { ref: 'e2-ref.png', try: 'e2-try.png', w: 410,
      rm: [{ x: 5, y: 5 }, { x: 55, y: 55 }],
      tm: [{ x: 8, y: 2 }, { x: 40, y: 60 }] },
    { ref: 'e3-ref.png', try: 'e3-try.png', w: 420,
      rm: [{ x: 7, y: 7 }, { x: 77, y: 77 }],
      tm: [{ x: 9, y: 3 }, { x: 49, y: 63 }] },
  ];

  // Synchronous burst: inject each pair and click apply with no await, so each
  // applySwap snapshots a distinct, deterministic pending state and all three
  // generations are created before the first decode can resolve.
  for (const p of pairs) {
    env.injectPending(p);
    env.clickApply();
  }
  await tick();

  assert.equal(env.overlay.session.currentGeneration, 3);
  assert.equal(env.overlay.committed, null, 'nothing commits while the gate is closed');

  sharedGate.resolveAll();
  await settle();
  await settle();

  assert.equal(env.overlay.session.lastCommittedGeneration, 3);
  assert.ok(env.overlay.committed, 'an overlay must exist');
  assert.equal(env.overlay.committed.dims.ref.width, 420, 'latest pair wins');
  assert.ok(env.stats.peak <= 3, 'peak=' + env.stats.peak);
  assert.equal(env.stats.liveBitmapCount, 0, 'winning pair released its bitmaps after paint');
});

function createGate() {
  const waiters = [];
  return {
    promise: new Promise((resolve) => waiters.push(resolve)),
    resolveAll() { waiters.forEach((r) => r()); },
  };
}
function tick() { return new Promise((r) => setTimeout(r, 1)); }

await test('latest of rapid choices failing keeps the last successful overlay', async () => {
  // First a healthy overlay exists; then the newest choice carries a bad image.
  const env = makeEnvironment({ badFiles: new Set(['f-try-bad.png']) });
  env.chooseFile('ref', goodFile('f-ref.png'));
  env.chooseFile('try', goodFile('f-try.png'));
  await settle();
  env.setMarks('ref', refMarks);
  env.setMarks('try', tryMarks);
  env.clickApply();
  await settle();
  const good = env.overlay.committed;

  // The newest pair references a bad test-shot image. Inject pending directly
  // (the preview path would already have flagged the file) so we exercise the
  // swap-time decode rejection and confirm the previous overlay is retained.
  env.injectPending({
    ref: 'f-ref-2.png', try: 'f-try-bad.png', w: 400,
    rm: [{ x: 1, y: 1 }, { x: 20, y: 20 }],
    tm: [{ x: 2, y: 2 }, { x: 22, y: 22 }],
  });
  env.clickApply();
  await settle();

  assert.equal(env.overlay.committed, good, 'failed newest pair keeps old overlay');
  assert.ok(env.statusText().includes('试拍帧图片无效'));
  assert.equal(env.stats.liveBitmapCount, 0, 'failed probe releases its bitmap');
});

await test('a second healthy swap on top of an existing overlay never exceeds three slots', async () => {
  // Regression for the 3-image cap: two consecutive successful pairs must both
  // commit. Because bitmaps are released right after painting, a later swap
  // never has to make room by evicting the overlay already on screen.
  const env = makeEnvironment();
  env.injectPending({
    ref: 'h1-ref.png', try: 'h1-try.png', w: 400, rm: refMarks, tm: tryMarks,
  });
  env.clickApply();
  await settle();
  assert.ok(env.overlay.committed, 'first pair commits');
  assert.equal(env.stats.liveBitmapCount, 0);
  assert.ok(env.stats.peak <= 3, 'peak after first swap=' + env.stats.peak);

  env.injectPending({
    ref: 'h2-ref.png', try: 'h2-try.png', w: 420,
    rm: [{ x: 10, y: 10 }, { x: 60, y: 60 }],
    tm: [{ x: 12, y: 8 }, { x: 50, y: 64 }],
  });
  env.clickApply();
  await settle();

  assert.ok(env.statusKind().includes('ok'), 'second swap succeeds: ' + env.statusText());
  assert.equal(env.overlay.committed.dims.ref.width, 420);
  assert.equal(env.stats.liveBitmapCount, 0, 'new pair released after painting');
  assert.ok(env.stats.peak <= 3, 'peak across both swaps=' + env.stats.peak);
});

await test('opacity slider stays live while no swap is in flight and after commits', async () => {
  const env = makeEnvironment();
  const slider = env.elements.get('opacity');
  const tryLayer = env.elements.get('layer-try');
  slider.value = '80';
  slider.dispatch('input', {});
  assert.equal(tryLayer.style.opacity, '0.8', 'opacity adjustable before first swap');

  env.chooseFile('ref', goodFile('g-ref.png'));
  env.chooseFile('try', goodFile('g-try.png'));
  await settle();
  env.setMarks('ref', refMarks);
  env.setMarks('try', tryMarks);
  env.clickApply();
  await settle();
  slider.value = '30';
  slider.dispatch('input', {});
  assert.equal(tryLayer.style.opacity, '0.3');
});

await test('a failed preview does not poison the shared decode lock for a later swap', async () => {
  // The bad preview decodes inside the same serial lock; its rejection must be
  // swallowed by the lock chain so the subsequent healthy swap still runs.
  const env = makeEnvironment({ badFiles: new Set(['bad-preview.png']) });
  env.chooseFile('ref', goodFile('bad-preview.png'));
  await settle();
  assert.equal(env.overlay.pending.ref, null, 'bad preview leaves no pending ref');

  env.injectPending({
    ref: 'ok-ref.png', try: 'ok-try.png', w: 400, rm: refMarks, tm: tryMarks,
  });
  env.clickApply();
  await settle();
  assert.ok(env.overlay.committed, 'swap still works after a failed preview');
  assert.ok(env.statusKind().includes('ok'));
});

await test('a wider test shot is aligned first and only cropped to the ref frame', async () => {
  const env = makeEnvironment();
  // 400x300 reference, 600x300 test shot; identical scenery marks so the extra
  // right-hand strip is what alignment pushes past the reference edge.
  env.injectPending({
    ref: 'w-ref.png', try: 'w-try.png',
    refW: 400, tryW: 600,
    rm: [{ x: 90, y: 80 }, { x: 300, y: 210 }],
    tm: [{ x: 90, y: 80 }, { x: 300, y: 210 }],
  });
  env.clickApply();
  await settle();

  assert.ok(env.overlay.committed, 'the wide pair commits');
  const clip = env.overlay.committed.clip;
  assert.equal(clip.clipped, true);
  assert.ok(clip.sw <= 400 && clip.sw > 0, 'retained source width fits the frame: ' + clip.sw);
  assert.ok(clip.sx + clip.sw <= 600, 'source rect stays inside the 600px source');

  // The upper layer's staging draw must use the pixel-space similarity
  // transform and the computed source rectangle (not the whole bitmap).
  const alignedDraw = env.drawLog.find(
    (d) => d.canvas === 'offscreen-canvas' && d.args.length === 9 &&
      d.args[0] && d.args[0].width === 600
  );
  assert.ok(alignedDraw, 'an aligned, clipped draw of the wide bitmap exists');
  // That draw ran under a non-identity similarity transform (alignment first).
  assert.ok(
    alignedDraw.transform.some((v, i) => i < 4 && Math.abs(v - (i % 2 === 0 ? 1 : 0)) > 1e-9) ||
    Math.abs(alignedDraw.transform[4]) > 1e-9 ||
    Math.abs(alignedDraw.transform[5]) > 1e-9,
    'draw used the similarity transform'
  );
  const [, sx, sy, sw, sh] = alignedDraw.args;
  assert.equal(sx, clip.sx);
  assert.equal(sy, clip.sy);
  assert.equal(sw, clip.sw);
  assert.equal(sh, clip.sh);
  // The visible upper layer ends up reference-frame sized, never source sized.
  assert.equal(env.elements.get('layer-try').width, 400);
  assert.equal(env.elements.get('layer-try').height, 300);
  assert.ok(env.statusText().includes('裁去'), 'status mentions the crop: ' + env.statusText());
});

await test('narrowing and widening the window keeps both layers aligned', async () => {
  const env = makeEnvironment();
  env.injectPending({
    ref: 'r-ref.png', try: 'r-try.png', w: 400, rm: refMarks, tm: tryMarks,
  });
  env.clickApply();
  await settle();
  const refLayer = env.elements.get('layer-ref');
  const tryLayer = env.elements.get('layer-try');

  const fitOf = (css) => Number(css.match(/scale\(([-\d.]+)\)/)[1]);
  const initialFit = fitOf(tryLayer.style.transform);
  assert.equal(fitOf(refLayer.style.transform), initialFit, 'both layers share the initial fit');

  // Narrow: fit shrinks, and both layers use the identical new fit.
  env.setViewportWidth(200);
  const narrowFit = 200 / 400;
  assert.ok(Math.abs(fitOf(refLayer.style.transform) - narrowFit) < 1e-9);
  assert.ok(Math.abs(fitOf(tryLayer.style.transform) - narrowFit) < 1e-9);
  // Translations inside the matrix are scaled by the same fit, so alignment
  // survives a translated overlay rather than leaving the layers offset.
  const t = env.overlay.committed.transform;
  const narrowCss = tryLayer.style.transform;
  const matrixNums = narrowCss.match(/matrix\(([^)]+)\)/)[1].split(',').map(Number);
  assert.ok(Math.abs(matrixNums[4] - t.tx * narrowFit) < 1e-6);
  assert.ok(Math.abs(matrixNums[5] - t.ty * narrowFit) < 1e-6);

  // Widen beyond the original width: fit grows above 1 (display enlarges while
  // the backing store keeps its original 400px-wide pixels), still identical.
  env.setViewportWidth(1000);
  const wideFit = 1000 / 400;
  assert.ok(wideFit > 1);
  assert.ok(Math.abs(fitOf(refLayer.style.transform) - wideFit) < 1e-9);
  assert.ok(Math.abs(fitOf(tryLayer.style.transform) - wideFit) < 1e-9);
  // Backing stores are untouched by viewport changes.
  assert.equal(refLayer.width, 400);
  assert.equal(tryLayer.width, 400);
});

await test('a paint failure keeps the previous pair and alignment, then retry succeeds', async () => {
  const env = makeEnvironment();
  env.injectPending({
    ref: 'p1-ref.png', try: 'p1-try.png', w: 400, rm: refMarks, tm: tryMarks,
  });
  env.clickApply();
  await settle();
  const first = env.overlay.committed;
  assert.ok(first, 'first pair commits');

  // A second, healthy pair whose visible publish draw is forced to fail.
  env.injectPending({
    ref: 'p2-ref.png', try: 'p2-try.png', w: 420,
    rm: [{ x: 10, y: 10 }, { x: 60, y: 60 }],
    tm: [{ x: 12, y: 8 }, { x: 50, y: 64 }],
  });
  env.armPaintFailure('layer-try');
  env.clickApply();
  await settle();
  env.disarmPaintFailure('layer-try');

  assert.equal(env.overlay.committed, first, 'failed paint keeps the previous overlay');
  assert.ok(env.statusKind().includes('error'));
  assert.ok(env.statusText().includes('绘制失败'));
  assert.equal(env.elements.get('retry').hidden, false, 'retry button is offered');
  assert.equal(env.stats.liveBitmapCount, 0, 'failed paint releases its bitmaps');
  assert.equal(env.overlay.slots.size, 0, 'failed paint releases its slots');

  // Retry the exact same pending pair without changing the selection.
  env.clickRetry();
  await settle();
  assert.notEqual(env.overlay.committed, first, 'retry commits the new pair');
  assert.equal(env.overlay.committed.dims.ref.width, 420);
  assert.ok(env.statusKind().includes('ok'), 'retry succeeds: ' + env.statusText());
  assert.equal(env.elements.get('retry').hidden, true, 'retry button hides after success');
});

await test('a reference-layer paint failure is reported with its role and keeps the old pair', async () => {
  const env = makeEnvironment();
  env.injectPending({
    ref: 'q1-ref.png', try: 'q1-try.png', w: 400, rm: refMarks, tm: tryMarks,
  });
  env.clickApply();
  await settle();
  const first = env.overlay.committed;

  env.injectPending({
    ref: 'q2-ref.png', try: 'q2-try.png', w: 410,
    rm: [{ x: 5, y: 5 }, { x: 55, y: 55 }],
    tm: [{ x: 8, y: 2 }, { x: 40, y: 60 }],
  });
  env.armPaintFailure('layer-ref');
  env.clickApply();
  await settle();
  env.disarmPaintFailure('layer-ref');

  assert.equal(env.overlay.committed, first);
  assert.ok(env.statusText().includes('参考帧绘制失败'), env.statusText());
  assert.equal(env.stats.liveBitmapCount, 0);
});

console.log(`\n${passed} app.js integration tests passed`);
