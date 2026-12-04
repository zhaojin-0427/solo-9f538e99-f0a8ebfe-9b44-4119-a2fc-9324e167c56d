// overlay-core.js
// DOM-free core logic for the stop-motion overlay page.
// Runs unchanged in the browser (plain script) and under Node (ESM tests).

(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else {
    root.OverlayCore = api;
  }
})(typeof self !== 'undefined' ? self : globalThis, function () {
  'use strict';

  // A point is always expressed in full-resolution image pixels: {x, y}.

  function distance(a, b) {
    return Math.hypot(a.x - b.x, a.y - b.y);
  }

  // Two marks on the same image must not coincide.  Coincidence is judged in
  // full-pixel units; anything strictly below one pixel is unusable because the
  // scale/rotation would be numerically unstable.
  function marksCoincident(points, epsilonPx) {
    if (!Array.isArray(points) || points.length !== 2) return true;
    const [a, b] = points;
    if (!a || !b) return true;
    return distance(a, b) < (epsilonPx == null ? 1 : epsilonPx);
  }

  // Validate a full pending pair.  Returns null when everything is usable,
  // otherwise a stable machine-readable reason code:
  //   missing-marks        one of the four marks is absent
  //   ref-coincident-marks reference marks sit on the same pixel
  //   try-coincident-marks test-shot marks sit on the same pixel
  function validatePendingPair(pending, epsilonPx) {
    if (!pending) return 'missing-marks';
    const ref = pending.refMarks || [];
    const tryMarks = pending.tryMarks || [];
    if (ref.length !== 2 || tryMarks.length !== 2) return 'missing-marks';
    if (ref.some((p) => !p) || tryMarks.some((p) => !p)) return 'missing-marks';
    if (marksCoincident(ref, epsilonPx)) return 'ref-coincident-marks';
    if (marksCoincident(tryMarks, epsilonPx)) return 'try-coincident-marks';
    return null;
  }

  // Two-point similarity transform (translation + rotation + uniform scale):
  // maps the two test-shot points onto the two reference points in order.
  // Returns { scale, radians, degrees, tx, ty } such that
  //   transformed(p) = R(rad) * (scale * p) + (tx, ty)
  // and transformed(tryMarks[i]) == refMarks[i].
  function computeSimilarity(refMarks, tryMarks) {
    const err = validatePendingPair({ refMarks, tryMarks });
    if (err) throw new Error('invalid mark pair: ' + err);

    const r1 = refMarks[0];
    const r2 = refMarks[1];
    const t1 = tryMarks[0];
    const t2 = tryMarks[1];

    const refLen = distance(r1, r2);
    const tryLen = distance(t1, t2);
    const scale = refLen / tryLen;

    const refAngle = Math.atan2(r2.y - r1.y, r2.x - r1.x);
    const tryAngle = Math.atan2(t2.y - t1.y, t2.x - t1.x);
    let radians = refAngle - tryAngle;
    // Normalise to (-pi, pi].
    while (radians <= -Math.PI) radians += 2 * Math.PI;
    while (radians > Math.PI) radians -= 2 * Math.PI;

    const cos = Math.cos(radians);
    const sin = Math.sin(radians);
    // t1 must land on r1 after scaling + rotation + translation.
    const tx = r1.x - scale * (cos * t1.x - sin * t1.y);
    const ty = r1.y - scale * (sin * t1.x + cos * t1.y);

    return {
      scale,
      radians,
      degrees: (radians * 180) / Math.PI,
      tx,
      ty,
    };
  }

  function applySimilarity(t, p) {
    const cos = Math.cos(t.radians);
    const sin = Math.sin(t.radians);
    return {
      x: t.scale * (cos * p.x - sin * p.y) + t.tx,
      y: t.scale * (sin * p.x + cos * p.y) + t.ty,
    };
  }

  // CSS matrix() is column-major: matrix(a, b, c, d, e, f)
  // corresponds to [[a c e],[b d f],[0 0 1]].
  function toCssMatrix(t) {
    const a = t.scale * Math.cos(t.radians);
    const b = t.scale * Math.sin(t.radians);
    const c = -b;
    const d = a;
    return { a, b, c, d, e: t.tx, f: t.ty };
  }

  // Inverse of applySimilarity: given a point in reference-frame coordinates,
  // recover the original test-shot pixel. Derived from the matrix inverse of
  // q = s R p + t, i.e. p = (1/s) R^-1 (q - t).
  function invertSimilarity(t) {
    const invScale = 1 / t.scale;
    const cos = Math.cos(-t.radians);
    const sin = Math.sin(-t.radians);
    return function invert(q) {
      const dx = q.x - t.tx;
      const dy = q.y - t.ty;
      return { x: invScale * (cos * dx - sin * dy), y: invScale * (sin * dx + cos * dy) };
    };
  }

  // Corners of an axis-aligned frame, in order TL, TR, BR, BL.
  function frameCorners(dims) {
    return [
      { x: 0, y: 0 },
      { x: dims.width, y: 0 },
      { x: dims.width, y: dims.height },
      { x: 0, y: dims.height },
    ];
  }

  function polygonArea(poly) {
    let twice = 0;
    for (let i = 0; i < poly.length; i += 1) {
      const a = poly[i];
      const b = poly[(i + 1) % poly.length];
      twice += a.x * b.y - b.x * a.y;
    }
    return Math.abs(twice) / 2;
  }

  // Sutherland-Hodgman clipping of a convex polygon against the reference
  // frame rectangle [0, refWidth] x [0, refHeight]. Vertices stay in the
  // reference-frame coordinate system.
  function clipPolygonToRefRect(poly, refDims) {
    let out = poly.slice();
    const edge = (inside, intersection) => {
      const input = out;
      out = [];
      if (input.length === 0) return;
      for (let i = 0; i < input.length; i += 1) {
        const cur = input[i];
        const prev = input[(i + input.length - 1) % input.length];
        const curIn = inside(cur);
        const prevIn = inside(prev);
        if (curIn) {
          if (!prevIn) out.push(intersection(prev, cur));
          out.push(cur);
        } else if (prevIn) {
          out.push(intersection(prev, cur));
        }
      }
    };
    const lerpAt = (axis, bound) => (a, b) => {
      const u = (bound - a[axis]) / (b[axis] - a[axis]);
      return axis === 'x'
        ? { x: bound, y: a.y + u * (b.y - a.y) }
        : { x: a.x + u * (b.x - a.x), y: bound };
    };
    edge((p) => p.x >= 0, lerpAt('x', 0));
    edge((p) => p.x <= refDims.width, lerpAt('x', refDims.width));
    edge((p) => p.y >= 0, lerpAt('y', 0));
    edge((p) => p.y <= refDims.height, lerpAt('y', refDims.height));
    return out;
  }

  // Compute which rectangle of the test-shot source image must be drawn so
  // that, after the similarity transform, only pixels landing inside the
  // reference frame remain. Alignment always uses the original full-resolution
  // coordinates; nothing is cropped before alignment.
  //
  // Returns:
  //   { sx, sy, sw, sh }  source rectangle in test-shot pixels,
  //   destPoly            clipped region in reference-frame pixels,
  //   destArea            area of that region in reference pixels,
  //   empty               true when no source pixel lands in the ref frame,
  //   clipped             true when any part fell outside the ref frame.
  function computeSourceClip(refDims, tryDims, transform) {
    const quad = frameCorners(tryDims).map((p) => applySimilarity(transform, p));
    const clippedQuad = clipPolygonToRefRect(quad, refDims);
    if (clippedQuad.length < 3) {
      return {
        sx: 0, sy: 0, sw: 0, sh: 0,
        destPoly: [], destArea: 0, empty: true, clipped: true,
      };
    }
    const fullArea = polygonArea(quad);
    const destArea = polygonArea(clippedQuad);
    const invert = invertSimilarity(transform);
    const sourcePoly = clippedQuad.map(invert);
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const p of sourcePoly) {
      if (p.x < minX) minX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.x > maxX) maxX = p.x;
      if (p.y > maxY) maxY = p.y;
    }
    // Clamp to the real source rectangle; sub-pixel overshoot from floating
    // point must never ask the canvas for out-of-range source pixels.
    const sx = Math.max(0, Math.floor(minX));
    const sy = Math.max(0, Math.floor(minY));
    const sw = Math.min(tryDims.width, Math.ceil(maxX)) - sx;
    const sh = Math.min(tryDims.height, Math.ceil(maxY)) - sy;
    const empty = sw <= 0 || sh <= 0;
    // Clipping is an area question, not a vertex-count question: an aligned
    // rectangle cut by one frame edge still has four vertices afterwards.
    const clipped = fullArea - destArea > 1e-6 * Math.max(1, fullArea);
    return {
      sx,
      sy,
      sw: empty ? 0 : sw,
      sh: empty ? 0 : sh,
      destPoly: clippedQuad,
      destArea,
      empty,
      clipped,
    };
  }

  // Responsive display scale for the stage. The canvas backing stores keep
  // the original pixels; widening the window may therefore enlarge the display
  // (fit > 1), narrowing shrinks it. Both layers always receive the same fit.
  function computeDisplayFit(refWidth, availableWidth) {
    if (!(refWidth > 0) || !(availableWidth > 0)) return 1;
    return availableWidth / refWidth;
  }

  // SwapSession is a generation counter.  Every attempt to swap in a new
  // pair starts a generation; only the latest generation is allowed to commit.
  // Earlier attempts become stale and must leave the previously committed
  // overlay untouched (the caller is responsible for discarding their work).
  function createSwapSession() {
    let generation = 0;
    let committedGeneration = 0;
    return {
      begin() {
        generation += 1;
        return generation;
      },
      isStale(gen) {
        return gen !== generation;
      },
      isCurrent(gen) {
        return gen === generation;
      },
      commit(gen) {
        if (gen !== generation) {
          throw new Error('stale generation cannot commit');
        }
        committedGeneration = gen;
      },
      get currentGeneration() {
        return generation;
      },
      get lastCommittedGeneration() {
        return committedGeneration;
      },
    };
  }

  // Decoded-image budget.  The web page may hold at most `limit` (default 3)
  // full-size decoded images at once, including any image about to be shown.
  // Holds are reference counted: the two committed overlay images keep a hold
  // each, and a short-lived validation decode takes a temporary hold.
  function createSlotRegistry(limit) {
    const max = limit == null ? 3 : limit;
    const holds = new Map(); // token -> description
    return {
      get limit() {
        return max;
      },
      get size() {
        return holds.size;
      },
      canAcquire(count) {
        return holds.size + (count || 1) <= max;
      },
      acquire(token, description) {
        if (token == null) throw new Error('acquire requires a token');
        if (holds.has(token)) return;
        if (!this.canAcquire(1)) {
          throw new Error(
            'decoded-image budget exceeded: ' + holds.size + '/' + max
          );
        }
        holds.set(token, description || 'image');
      },
      release(token) {
        holds.delete(token);
      },
      descriptions() {
        return Array.from(holds.values());
      },
    };
  }

  // Human-readable Chinese reason text used by the UI.
  const REASON_TEXT_ZH = {
    'missing-marks': '标记不完整：每张图都需要按相同顺序标两个布景点',
    'ref-coincident-marks': '参考帧的两个标记重合，无法确定旋转与缩放',
    'try-coincident-marks': '试拍帧的两个标记重合，无法确定旋转与缩放',
    'bad-ref-image': '参考帧图片无效：不是可用的 PNG 或已损坏',
    'bad-try-image': '试拍帧图片无效：不是可用的 PNG 或已损坏',
    'paint-ref-failed': '参考帧绘制失败：已保留上一对画面与对位数值',
    'paint-try-failed': '试拍帧绘制失败：已保留上一对画面与对位数值',
    'no-overlap': '对位后两层没有重叠区域',
    'rejected-stale': '已被后续选择取代：只认最后一次选择',
    'server-error': '服务端校验失败，请稍后重试',
  };

  return {
    distance,
    marksCoincident,
    validatePendingPair,
    computeSimilarity,
    applySimilarity,
    toCssMatrix,
    invertSimilarity,
    frameCorners,
    polygonArea,
    clipPolygonToRefRect,
    computeSourceClip,
    computeDisplayFit,
    createSwapSession,
    createSlotRegistry,
    REASON_TEXT_ZH,
  };
});
