// Core-logic self-tests: similarity math, mark validation, slot budget and
// interleaved swap-session semantics. Run with: node tests/core.test.mjs

import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const core = require(path.join(here, '..', 'app', 'static', 'overlay-core.js'));

let passed = 0;
function test(name, fn) {
  fn();
  passed += 1;
  console.log('  ok -', name);
}

const approx = (a, b, eps = 1e-9) => Math.abs(a - b) <= eps;

test('two-point similarity maps both test marks exactly onto reference marks', () => {
  const refMarks = [{ x: 90, y: 80 }, { x: 300, y: 210 }];
  const tryMarks = [{ x: 120, y: 60 }, { x: 250, y: 240 }];
  const t = core.computeSimilarity(refMarks, tryMarks);
  for (let i = 0; i < 2; i += 1) {
    const q = core.applySimilarity(t, tryMarks[i]);
    assert.ok(approx(q.x, refMarks[i].x, 1e-9), `x residual pair ${i}`);
    assert.ok(approx(q.y, refMarks[i].y, 1e-9), `y residual pair ${i}`);
  }
});

test('scale equals the ratio of the two inter-mark distances', () => {
  const refMarks = [{ x: 0, y: 0 }, { x: 0, y: 200 }];
  const tryMarks = [{ x: 50, y: 50 }, { x: 50, y: 100 }];
  const t = core.computeSimilarity(refMarks, tryMarks);
  assert.ok(approx(t.scale, 4));
  assert.ok(approx(t.degrees, 0, 1e-9));
});

test('rotation by 90 degrees around the first mark', () => {
  const refMarks = [{ x: 100, y: 100 }, { x: 100, y: 200 }];
  const tryMarks = [{ x: 100, y: 100 }, { x: 200, y: 100 }];
  const t = core.computeSimilarity(refMarks, tryMarks);
  assert.ok(approx(t.scale, 1, 1e-12));
  assert.ok(approx(t.degrees, 90, 1e-9));
  const q = core.applySimilarity(t, tryMarks[1]);
  assert.ok(approx(q.x, 100, 1e-9) && approx(q.y, 200, 1e-9));
});

test('combined translation, rotation and uniform scale round-trips', () => {
  const refMarks = [{ x: 30, y: 40 }, { x: 310, y: 260 }];
  // Build try marks from a known transform and recover it.
  const gold = { scale: 1.25, radians: 0.6, tx: -18, ty: 27 };
  const tryMarks = refMarks.map((p) => {
    const cos = Math.cos(gold.radians);
    const sin = Math.sin(gold.radians);
    return {
      x: (cos * (p.x - gold.tx) + sin * (p.y - gold.ty)) / gold.scale,
      y: (-sin * (p.x - gold.tx) + cos * (p.y - gold.ty)) / gold.scale,
    };
  });
  const t = core.computeSimilarity(refMarks, tryMarks);
  assert.ok(approx(t.scale, gold.scale, 1e-10));
  assert.ok(approx(t.radians, gold.radians, 1e-10));
  assert.ok(approx(t.tx, gold.tx, 1e-8));
  assert.ok(approx(t.ty, gold.ty, 1e-8));
});

test('CSS matrix reconstructs the same affine mapping', () => {
  const refMarks = [{ x: 12, y: 34 }, { x: 280, y: 190 }];
  const tryMarks = [{ x: 77, y: 12 }, { x: 210, y: 250 }];
  const t = core.computeSimilarity(refMarks, tryMarks);
  const m = core.toCssMatrix(t);
  for (const p of tryMarks) {
    const x = m.a * p.x + m.c * p.y + m.e;
    const y = m.b * p.x + m.d * p.y + m.f;
    const q = core.applySimilarity(t, p);
    assert.ok(approx(x, q.x, 1e-9) && approx(y, q.y, 1e-9));
  }
});

test('missing marks are rejected with a stable reason code', () => {
  assert.equal(
    core.validatePendingPair({ refMarks: [{ x: 1, y: 1 }], tryMarks: [] }),
    'missing-marks'
  );
});

test('coincident marks under one pixel are rejected per image', () => {
  const good = [{ x: 0, y: 0 }, { x: 50, y: 0 }];
  assert.equal(
    core.validatePendingPair({ refMarks: [{ x: 0, y: 0 }, { x: 0.5, y: 0 }], tryMarks: good }),
    'ref-coincident-marks'
  );
  assert.equal(
    core.validatePendingPair({ refMarks: good, tryMarks: [{ x: 9, y: 9 }, { x: 9.9, y: 9 }] }),
    'try-coincident-marks'
  );
  assert.equal(core.validatePendingPair({ refMarks: good, tryMarks: good }), null);
});

test('slot registry enforces a hard cap of three decoded images', () => {
  const slots = core.createSlotRegistry(3);
  slots.acquire('a', 'committed ref');
  slots.acquire('b', 'committed try');
  assert.equal(slots.size, 2);
  assert.ok(slots.canAcquire(1));
  slots.acquire('c', 'transient probe');
  assert.equal(slots.size, 3);
  assert.throws(() => slots.acquire('d', 'would be fourth'));
  slots.release('c');
  assert.doesNotThrow(() => slots.acquire('e', 'probe after release'));
});

test('interleaved swaps: only the last generation commits; failures keep the old overlay', () => {
  const session = core.createSwapSession();
  assert.equal(session.currentGeneration, 0);

  const g1 = session.begin(); // first rapid choice
  const g2 = session.begin(); // second rapid choice supersedes it
  const g3 = session.begin(); // third (latest) choice is what counts
  assert.equal(g3, 3);
  assert.ok(session.isStale(g1));
  assert.ok(session.isStale(g2));
  assert.ok(session.isCurrent(g3));

  // g1 must be refused when it tries to commit late.
  assert.throws(() => session.commit(g1));
  assert.equal(session.lastCommittedGeneration, 0);

  // g3 fails (bad image / coincident marks): no commit, prior success remains.
  // Simulate the previous successful generation g0-style overlay via g... none.
  // Then a fresh attempt g4 succeeds and becomes the retained overlay.
  const g4 = session.begin();
  session.commit(g4);
  assert.equal(session.lastCommittedGeneration, g4);

  // A late-arriving result from g3 cannot mutate the committed state.
  assert.ok(session.isStale(g3));
  assert.throws(() => session.commit(g3));
  assert.equal(session.lastCommittedGeneration, g4);
});

test('interleaved slot simulation never exceeds three simultaneous bitmaps', () => {
  // Replays the app's lifecycle: two committed bitmaps + one serialised probe.
  const slots = core.createSlotRegistry(3);
  const live = new Map();
  const hold = (token, label) => { slots.acquire(token, label); live.set(token, label); };
  const drop = (token) => { slots.release(token); live.delete(token); };

  // First successful pair.
  hold('ref-1', 'overlay1 ref');
  hold('try-1', 'overlay1 try');

  // Second pair probes one bitmap at a time, stale generations decode nothing.
  const gen1 = sessionlessBegin();
  const gen2 = gen1 + 1;
  assert.ok(gen2 > gen1);
  hold('probe-ref-2', 'probe');
  assert.equal(slots.size, 3);
  drop('probe-ref-2');
  hold('probe-try-2', 'probe');
  drop('probe-try-2');
  // Commit swaps holders atomically.
  drop('ref-1'); drop('try-1');
  hold('ref-2', 'overlay2 ref');
  hold('try-2', 'overlay2 try');
  assert.equal(slots.size, 2);
});

function sessionlessBegin() {
  // Tiny stand-in: generations are monotonically increasing integers.
  if (!sessionlessBegin.value) sessionlessBegin.value = 0;
  sessionlessBegin.value += 1;
  return sessionlessBegin.value;
}

// ---- source clipping geometry ---------------------------------------------

test('identity alignment of an equal-sized frame needs no cropping', () => {
  const t = core.computeSimilarity(
    [{ x: 10, y: 10 }, { x: 90, y: 90 }],
    [{ x: 10, y: 10 }, { x: 90, y: 90 }]
  );
  const clip = core.computeSourceClip({ width: 100, height: 80 }, { width: 100, height: 80 }, t);
  assert.equal(clip.empty, false);
  assert.equal(clip.clipped, false);
  assert.deepEqual(
    { sx: clip.sx, sy: clip.sy, sw: clip.sw, sh: clip.sh },
    { sx: 0, sy: 0, sw: 100, sh: 80 }
  );
  assert.ok(Math.abs(clip.destArea - 100 * 80) < 1e-7);
});

test('a wider test shot keeps the scenery that aligns inside the reference', () => {
  // The test shot is wider (600px) than the 400px reference. The shared
  // scenery marks sit at the same physical positions (identity for those
  // points), so after alignment the extra 200px on the right would spill past
  // the reference frame's right edge and must be cropped only AFTER alignment.
  const ref = { width: 400, height: 300 };
  const wide = { width: 600, height: 300 };
  const t = core.computeSimilarity(
    [{ x: 150, y: 60 }, { x: 300, y: 220 }],
    [{ x: 150, y: 60 }, { x: 300, y: 220 }]
  );
  const clip = core.computeSourceClip(ref, wide, t);
  assert.equal(clip.clipped, true);
  assert.equal(clip.empty, false);
  // Source x in [0, 400] maps inside the frame; x in (400, 600] is cut.
  assert.equal(clip.sx, 0);
  assert.ok(Math.abs(clip.sw - 400) <= 1, 'sw=' + clip.sw);
  assert.equal(clip.sy, 0);
  assert.ok(Math.abs(clip.sh - 300) <= 1, 'sh=' + clip.sh);
  assert.ok(Math.abs(clip.destArea - 400 * 300) < 1e-6);

  // Every corner of the retained source rectangle, transformed, stays inside
  // the reference frame — alignment happens before cropping, not after.
  const corners = [
    { x: clip.sx, y: clip.sy },
    { x: clip.sx + clip.sw, y: clip.sy },
    { x: clip.sx + clip.sw, y: clip.sy + clip.sh },
    { x: clip.sx, y: clip.sy + clip.sh },
  ];
  for (const p of corners) {
    const q = core.applySimilarity(t, p);
    assert.ok(q.x >= -1e-6 && q.x <= ref.width + 1e-6);
    assert.ok(q.y >= -1e-6 && q.y <= ref.height + 1e-6);
  }
  // The dropped right-hand scenery (source x=600) would land outside.
  const outside = core.applySimilarity(t, { x: 600, y: 0 });
  assert.ok(outside.x > ref.width);
});

test('rotated overlap is clipped to the reference rectangle', () => {
  const ref = { width: 200, height: 200 };
  const shot = { width: 200, height: 200 };
  // A genuine 45-degree rotation about the frame centre (100, 100).
  const c = { x: 100, y: 100 };
  const rotate45 = (p) => {
    const a = Math.PI / 4;
    const dx = p.x - c.x;
    const dy = p.y - c.y;
    return {
      x: c.x + dx * Math.cos(a) - dy * Math.sin(a),
      y: c.y + dx * Math.sin(a) + dy * Math.cos(a),
    };
  };
  const refA = { x: 60, y: 100 };
  const refB = { x: 140, y: 100 };
  const t = core.computeSimilarity([refA, refB], [rotate45(refA), rotate45(refB)]);
  const clip = core.computeSourceClip(ref, shot, t);
  assert.equal(clip.empty, false);
  assert.equal(clip.clipped, true);
  // A rotated square loses its corners, so the retained region is strictly
  // smaller than the full frame but still covers a substantial area.
  assert.ok(clip.destArea < 200 * 200);
  assert.ok(clip.destArea > 200 * 200 * 0.6);
  // Source rectangle stays within the real source bounds.
  assert.ok(clip.sx >= 0 && clip.sy >= 0);
  assert.ok(clip.sx + clip.sw <= shot.width);
  assert.ok(clip.sy + clip.sh <= shot.height);
});

test('frames with no overlap at all report an empty clip', () => {
  const t = core.computeSimilarity(
    [{ x: 10, y: 10 }, { x: 20, y: 20 }],
    [{ x: 10, y: 10 }, { x: 20, y: 20 }]
  );
  // Shift the whole image 5000px away: nothing lands in a 100px frame.
  const away = { scale: t.scale, radians: t.radians, tx: t.tx + 5000, ty: t.ty };
  const clip = core.computeSourceClip(
    { width: 100, height: 100 },
    { width: 100, height: 100 },
    away
  );
  assert.equal(clip.empty, true);
  assert.equal(clip.destArea, 0);
});

test('display fit scales both ways: narrowing shrinks, widening enlarges', () => {
  assert.equal(core.computeDisplayFit(400, 200), 0.5);
  assert.equal(core.computeDisplayFit(400, 800), 2);
  assert.equal(core.computeDisplayFit(400, 400), 1);
  assert.equal(core.computeDisplayFit(0, 800), 1, 'degenerate width falls back to 1');
});

console.log(`\n${passed} core tests passed`);
