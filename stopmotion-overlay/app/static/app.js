// app.js — browser wiring: file picking, marking, overlay swap lifecycle.
// All pure math/session/budget logic lives in overlay-core.js (OverlayCore).
//
// Decoded-image budget (hard requirement: <= 3 full-size decoded images at
// once, including ones about to be displayed):
//   * A full-size ImageBitmap is acquired only to paint a canvas, and is
//     closed immediately afterwards, so the displayed overlay keeps no bitmap.
//   * Previews and swap probes share one serial lock, so at most one transient
//     bitmap exists at a time; a swap briefly holds its two new bitmaps
//     together (peak 2), always within the cap of three.
//   * Canvas backing stores (visible layers and the offscreen staging canvases
//     used to make a swap atomic) are draw targets, not "decoded images".
//
// Overlay geometry:
//   * The two scenery marks are aligned in original full-resolution pixel
//     coordinates via the similarity transform; nothing is cropped first.
//   * Only the source rectangle that lands inside the reference frame after
//     alignment is drawn into the upper layer, so a wider test-shot frame can
//     no longer make scenery silently disappear behind a clipped canvas.
//   * Both layers use the same responsive display fit for every window width;
//     widening the window enlarges the display while the backing stores keep
//     the original detail.

(function () {
  'use strict';

  const core = window.OverlayCore;

  const slots = core.createSlotRegistry(3);
  const session = core.createSwapSession();

  const MAX_PREVIEW_W = 360;
  const MAX_PREVIEW_H = 300;

  const el = {
    fileRef: document.getElementById('file-ref'),
    fileTry: document.getElementById('file-try'),
    canvasRef: document.getElementById('canvas-ref'),
    canvasTry: document.getElementById('canvas-try'),
    hintRef: document.getElementById('hint-ref'),
    hintTry: document.getElementById('hint-try'),
    clearRef: document.getElementById('clear-ref'),
    clearTry: document.getElementById('clear-try'),
    marksRef: document.getElementById('marks-ref'),
    marksTry: document.getElementById('marks-try'),
    apply: document.getElementById('apply'),
    retry: document.getElementById('retry'),
    opacity: document.getElementById('opacity'),
    opacityValue: document.getElementById('opacity-value'),
    status: document.getElementById('status'),
    stage: document.getElementById('stage'),
    layerRef: document.getElementById('layer-ref'),
    layerTry: document.getElementById('layer-try'),
    info: document.getElementById('transform-info'),
    infoScale: document.getElementById('info-scale'),
    infoRotate: document.getElementById('info-rotate'),
    infoTranslate: document.getElementById('info-translate'),
    infoResidual: document.getElementById('info-residual'),
  };

  // pending[role] = {
  //   file, width, height (full px), previewScale,
  //   marks: [{x,y} in FULL pixels]
  // }
  const pending = { ref: null, try: null };
  // Committed overlay state (null until first successful swap). The decoded
  // bitmaps are only held long enough to paint the two canvases, then closed;
  // what stays on screen lives in the canvas backing stores, so the steady
  // state holds ZERO full-size decoded images and a swap peaks at two.
  // committed = { dims, marks, transform }
  let committed = null;
  let previewSerial = { ref: 0, try: 0 };
  let tokenSerial = 0;
  const nextToken = (role) => 'tok-' + role + '-' + (++tokenSerial);

  function setStatus(text, kind) {
    el.status.textContent = text || '';
    el.status.className = 'status' + (kind ? ' ' + kind : '');
    // A failed attempt leaves the pending selection untouched, so the same
    // pair can be retried directly; the button only appears for real failures
    // while a pair is actually selected.
    if (el.retry) {
      el.retry.hidden = !(kind === 'error' && !el.apply.disabled);
    }
  }

  function reasonText(code, detail) {
    const base = core.REASON_TEXT_ZH[code] || code;
    return detail ? base + '（' + detail + '）' : base;
  }

  // ---------- preview rendering (small canvas, transient full-size decode) --

  function drawPreview(role) {
    const state = pending[role];
    const target = role === 'ref' ? el.canvasRef : el.canvasTry;
    const hint = role === 'ref' ? el.hintRef : el.hintTry;
    const ctx = target.getContext('2d');
    if (!state) {
      ctx.clearRect(0, 0, target.width, target.height);
      hint.textContent = '未选片';
      hint.style.display = 'flex';
      return;
    }
    hint.style.display = 'none';
    ctx.clearRect(0, 0, target.width, target.height);
    const color = role === 'ref' ? '#e0a458' : '#6fb7d9';
    state.marks.forEach((p, i) => {
      const x = p.x * state.previewScale;
      const y = p.y * state.previewScale;
      ctx.beginPath();
      ctx.arc(x, y, 9, 0, Math.PI * 2);
      ctx.fillStyle = color;
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = '#14171c';
      ctx.stroke();
      ctx.fillStyle = '#14171c';
      ctx.font = 'bold 12px sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(i + 1), x, y + 0.5);
    });
    if (state.marks.length < 2) {
      ctx.fillStyle = 'rgba(231,235,240,0.85)';
      ctx.font = '13px sans-serif';
      ctx.textAlign = 'left';
      ctx.fillText('点第 ' + (state.marks.length + 1) + ' 个布景点', 10, target.height - 12);
    }
  }

  function refreshMarkState(role) {
    const state = pending[role];
    const count = state ? state.marks.length : 0;
    const markEl = role === 'ref' ? el.marksRef : el.marksTry;
    const clearBtn = role === 'ref' ? el.clearRef : el.clearTry;
    markEl.textContent = '标记 ' + count + '/2';
    clearBtn.disabled = count === 0;
    el.apply.disabled = !(pending.ref && pending.try);
  }

  // Strictly serial latest-wins decode lock. Only ONE task body runs at a
  // time, so full-size decodes never overlap. A swap's two bitmaps are the
  // most that coexist, and previews run alone, keeping the decoded-image peak
  // at two — within the cap of three. A task that is stale by the time it
  // acquires the lock resolves immediately without decoding or holding a slot;
  // when swaps are queued back-to-back, only the newest generation decodes.
  let lockTail = Promise.resolve();
  function withFullDecodeLock(task, isStale) {
    const run = lockTail.then(() => {
      if (isStale && isStale()) return undefined;
      return task();
    });
    // The lock chain itself never rejects; callers still get the real
    // rejection through `run`, and one failed task cannot block later ones.
    lockTail = run.then(() => {}, () => {});
    return run;
  }

  function loadPreview(role, file) {
    const mySerial = ++previewSerial[role];
    return withFullDecodeLock(async () => {
      if (mySerial !== previewSerial[role]) return; // a newer choice for THIS role
      const token = nextToken('preview-' + role);
      let bitmap;
      try {
        // Full-size decode: counted against the 3-image budget, then closed.
        slots.acquire(token, '预览解码 ' + role);
        bitmap = await createImageBitmap(file);
        const scale = Math.min(
          MAX_PREVIEW_W / bitmap.width,
          MAX_PREVIEW_H / bitmap.height,
          1
        );
        const target = role === 'ref' ? el.canvasRef : el.canvasTry;
        target.width = Math.max(1, Math.round(bitmap.width * scale));
        target.height = Math.max(1, Math.round(bitmap.height * scale));
        target.getContext('2d').drawImage(bitmap, 0, 0, target.width, target.height);
        pending[role] = {
          file,
          width: bitmap.width,
          height: bitmap.height,
          previewScale: scale,
          marks: [],
        };
      } catch (err) {
        pending[role] = null;
        setStatus(
          reasonText(role === 'ref' ? 'bad-ref-image' : 'bad-try-image', err.message),
          'error'
        );
      } finally {
        if (bitmap) bitmap.close();
        slots.release(token);
        drawPreview(role);
        refreshMarkState(role);
      }
    }, () => mySerial !== previewSerial[role]);
  }

  // ---------- canvas marking ------------------------------------------------

  function canvasToFullPoint(canvas, state, ev) {
    const rect = canvas.getBoundingClientRect();
    const cssX = ev.clientX - rect.left;
    const cssY = ev.clientY - rect.top;
    const backingX = (cssX / rect.width) * canvas.width;
    const backingY = (cssY / rect.height) * canvas.height;
    return {
      x: backingX / state.previewScale,
      y: backingY / state.previewScale,
    };
  }

  function bindCanvas(role, canvas) {
    canvas.addEventListener('click', (ev) => {
      const state = pending[role];
      if (!state) return;
      const p = canvasToFullPoint(canvas, state, ev);
      // First two clicks are marks 1 then 2; a third click restarts the pair.
      if (state.marks.length >= 2) state.marks = [p];
      else state.marks.push(p);
      drawPreview(role);
      refreshMarkState(role);
    });
  }
  bindCanvas('ref', el.canvasRef);
  bindCanvas('try', el.canvasTry);

  el.clearRef.addEventListener('click', () => {
    if (pending.ref) { pending.ref.marks = []; drawPreview('ref'); refreshMarkState('ref'); }
  });
  el.clearTry.addEventListener('click', () => {
    if (pending.try) { pending.try.marks = []; drawPreview('try'); refreshMarkState('try'); }
  });

  el.fileRef.addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    if (file) void loadPreview('ref', file);
  });
  el.fileTry.addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    if (file) void loadPreview('try', file);
  });

  // ---------- opacity: always adjustable, even while swapping ---------------

  el.opacity.addEventListener('input', () => {
    const v = Number(el.opacity.value) / 100;
    el.opacityValue.textContent = el.opacity.value + '%';
    el.layerTry.style.opacity = String(v);
  });

  // ---------- server-side PNG validation ------------------------------------

  async function validateOnServer(file, role) {
    const fd = new FormData();
    fd.append('role', role);
    fd.append('image', file);
    let resp;
    try {
      resp = await fetch('/api/validate', { method: 'POST', body: fd });
    } catch (err) {
      return { ok: false, reason: '网络错误：' + err.message };
    }
    let body = {};
    try { body = await resp.json(); } catch (_) { /* non-JSON error page */ }
    if (!resp.ok || !body.ok) {
      return { ok: false, reason: body.reason || 'HTTP ' + resp.status };
    }
    return { ok: true, width: body.width, height: body.height };
  }

  // ---------- the atomic pair swap ------------------------------------------

  // Decode one full-size image under the serial lock. The caller owns the
  // returned bitmap and must close it once it has been painted. A superseded
  // generation returns null after closing/releasing everything itself.
  async function decodeCandidate(file, role, gen) {
    const token = nextToken('probe-' + role);
    let bitmap;
    let acquired = false;
    try {
      if (session.isStale(gen)) return null;
      slots.acquire(token, '换片全尺寸解码 ' + role);
      acquired = true;
      bitmap = await createImageBitmap(file);
      if (session.isStale(gen)) {
        bitmap.close();
        slots.release(token);
        return null;
      }
      return {
        bitmap,
        token,
        role,
        width: bitmap.width,
        height: bitmap.height,
      };
    } catch (err) {
      if (bitmap) bitmap.close();
      if (acquired) slots.release(token);
      err.overlayRole = role;
      throw err;
    }
  }

  function makePaintError(role, cause) {
    const err = new Error((cause && cause.message) || 'canvas 绘制失败');
    err.overlayRole = role;
    err.overlayPaint = true;
    return err;
  }

  function createOffscreen(width, height) {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    return canvas;
  }

  function fitStage(stateArg) {
    const state = stateArg || committed;
    if (!state || !state.dims) return;
    const { width, height } = state.dims.ref;
    const available = el.stage.parentElement.clientWidth || width;
    // Any positive fit is allowed: narrowing the window shrinks both layers,
    // widening it enlarges them. The backing stores keep the original pixels,
    // so a wider window simply shows the same detail at a larger display size.
    const fit = core.computeDisplayFit(width, available);
    el.stage.style.width = width * fit + 'px';
    el.stage.style.height = height * fit + 'px';

    el.layerRef.style.transform = 'scale(' + fit + ')';
    el.layerRef.style.transformOrigin = '0 0';
    // CSS transforms apply left-to-right, so scale the coordinate system first,
    // then express the similarity in those scaled units (translation included).
    // Both layers receive the identical fit, so they can never drift apart.
    const m = core.toCssMatrix(state.transform);
    const mf = {
      a: m.a, b: m.b, c: m.c, d: m.d,
      e: m.e * fit, f: m.f * fit,
    };
    el.layerTry.style.transformOrigin = '0 0';
    el.layerTry.style.transform =
      'scale(' + fit + ') matrix(' +
      [mf.a, mf.b, mf.c, mf.d, mf.e, mf.f].map((n) => n.toFixed(6)).join(', ') + ')';
  }
  if (typeof ResizeObserver === 'function') {
    // The observer passes an entries array as its first argument; fitStage must
    // ignore it and always re-fit the currently committed overlay.
    const stageResizeObserver = new ResizeObserver(() => fitStage());
    stageResizeObserver.observe(el.stage.parentElement);
  }
  window.addEventListener('resize', fitStage);

  // Paint the next pair into offscreen staging canvases and only publish them
  // once BOTH succeeded. Any failure leaves the previously committed pair (and
  // its alignment numbers) untouched, so the user can fix the problem and retry.
  //
  // The reference layer keeps its original pixels one-to-one. The test-shot
  // layer is a reference-frame-sized canvas into which we draw only the source
  // rectangle that, after the similarity transform, lands inside the reference
  // frame — scenery is never cropped before alignment, only afterwards.
  function paintOverlay(refBitmap, tryBitmap, nextCommitted) {
    const refW = refBitmap.width;
    const refH = refBitmap.height;
    const clip = nextCommitted.clip;

    const refStaging = createOffscreen(refW, refH);
    try {
      refStaging.getContext('2d').drawImage(refBitmap, 0, 0);
    } catch (err) {
      throw makePaintError('ref', err);
    }

    const tryStaging = createOffscreen(refW, refH);
    const tryCtx = tryStaging.getContext('2d');
    try {
      if (!clip.empty) {
        const m = core.toCssMatrix(nextCommitted.transform);
        // Pixel-space similarity: setTransform(a, b, c, d, e, f) maps source
        // pixels to reference-frame pixels, so drawing the uncropped source
        // rectangle reproduces the aligned image minus the out-of-frame part.
        tryCtx.setTransform(m.a, m.b, m.c, m.d, m.e, m.f);
        tryCtx.drawImage(
          tryBitmap,
          clip.sx, clip.sy, clip.sw, clip.sh,
          clip.sx, clip.sy, clip.sw, clip.sh
        );
        tryCtx.setTransform(1, 0, 0, 1, 0, 0);
      }
    } catch (err) {
      throw makePaintError('try', err);
    }

    // Snapshot the currently visible pair so an unlikely publish failure can
    // restore the exact previous screen.
    const rollbackRef = committed
      ? createOffscreen(el.layerRef.width, el.layerRef.height)
      : null;
    const rollbackTry = committed
      ? createOffscreen(el.layerTry.width, el.layerTry.height)
      : null;
    try {
      if (rollbackRef) rollbackRef.getContext('2d').drawImage(el.layerRef, 0, 0);
      if (rollbackTry) rollbackTry.getContext('2d').drawImage(el.layerTry, 0, 0);

      el.layerRef.width = refW;
      el.layerRef.height = refH;
      el.layerRef.getContext('2d').drawImage(refStaging, 0, 0);

      el.layerTry.width = refW;
      el.layerTry.height = refH;
      el.layerTry.getContext('2d').drawImage(tryStaging, 0, 0);
    } catch (err) {
      if (rollbackRef && el.layerRef.width === rollbackRef.width) {
        el.layerRef.getContext('2d').drawImage(rollbackRef, 0, 0);
      }
      if (rollbackTry && el.layerTry.width === rollbackTry.width) {
        el.layerTry.getContext('2d').drawImage(rollbackTry, 0, 0);
      }
      throw makePaintError(err.overlayPaint ? err.overlayRole : 'ref', err);
    }

    el.stage.classList.remove('empty');
    el.opacity.disabled = false;
    fitStage(nextCommitted);
    el.layerTry.style.opacity = String(Number(el.opacity.value) / 100);
  }

  function renderCommitted() {
    const t = committed.transform;
    el.info.hidden = false;
    el.infoScale.textContent = t.scale.toFixed(6) + ' ×';
    el.infoRotate.textContent = t.degrees.toFixed(3) + '°';
    el.infoTranslate.textContent = 'x=' + t.tx.toFixed(2) + '，y=' + t.ty.toFixed(2);
    const residuals = committed.marks.try.map((p, i) => {
      const q = core.applySimilarity(t, p);
      return core.distance(q, committed.marks.ref[i]);
    });
    el.infoResidual.textContent = '最大 ' + Math.max(...residuals).toExponential(2) + ' px';
  }

  async function applySwap() {
    if (!pending.ref || !pending.try) return;
    const gen = session.begin();

    // Snapshot this generation's exact selection. Later file choices replace
    // `pending`; they must never mutate what an in-flight generation validates.
    const refState = pending.ref;
    const tryState = pending.try;
    const refFile = refState.file;
    const tryFile = tryState.file;

    // 1) Mark pair validation (full-pixel coordinates).
    const pair = {
      refMarks: refState.marks.map((p) => ({ ...p })),
      tryMarks: tryState.marks.map((p) => ({ ...p })),
    };
    const markErr = core.validatePendingPair(pair);
    if (markErr) {
      if (session.isCurrent(gen)) setStatus(reasonText(markErr), 'error');
      return;
    }

    setStatus('正在校验两张 PNG 并试解码，旧叠图保留可调…', 'busy');

    // 2) Server-side PNG validation (no local decode involved).
    const [refResult, tryResult] = await Promise.all([
      validateOnServer(refFile, 'ref').catch((e) => ({ ok: false, reason: e.message })),
      validateOnServer(tryFile, 'try').catch((e) => ({ ok: false, reason: e.message })),
    ]);
    if (session.isStale(gen)) return; // a newer selection owns the UI now
    if (!refResult.ok) {
      setStatus(reasonText('bad-ref-image', refResult.reason), 'error');
      return;
    }
    if (!tryResult.ok) {
      setStatus(reasonText('bad-try-image', tryResult.reason), 'error');
      return;
    }

    // 3) Full-size decodes, serialised through one lock. A bitmap is released
    //    as soon as it has been painted, so at most the two new bitmaps ever
    //    coexist (peak 2 <= 3), regardless of how many overlays already exist.
    const decoded = await withFullDecodeLock(async () => {
      if (session.isStale(gen)) return null; // superseded before any decode
      const refDecoded = await decodeCandidate(refFile, 'ref', gen);
      if (!refDecoded) return null;
      let tryDecoded;
      try {
        tryDecoded = await decodeCandidate(tryFile, 'try', gen);
      } catch (err) {
        refDecoded.bitmap.close();
        slots.release(refDecoded.token);
        return { error: err };
      }
      if (!tryDecoded) {
        refDecoded.bitmap.close();
        slots.release(refDecoded.token);
        return null;
      }
      return { refDecoded, tryDecoded };
    }, () => session.isStale(gen));

    // `null` means this generation was superseded (skipped or returned stale).
    if (!decoded) return;
    if (decoded.error) {
      if (session.isCurrent(gen)) {
        const code = decoded.error.overlayRole === 'ref'
          ? 'bad-ref-image' : 'bad-try-image';
        setStatus(reasonText(code, decoded.error.message), 'error');
      }
      return;
    }

    const { refDecoded, tryDecoded } = decoded;

    // Re-check after the await boundary: a newer generation may have begun
    // while these bitmaps were being decoded. Discard and leave the prior
    // overlay (which lives in the canvases) untouched.
    if (session.isStale(gen)) {
      refDecoded.bitmap.close();
      tryDecoded.bitmap.close();
      slots.release(refDecoded.token);
      slots.release(tryDecoded.token);
      return;
    }

    // 4) Similarity transform from the four marks, plus the source rectangle
    //    needed so the upper layer keeps only pixels aligned inside the ref.
    let transform;
    let clip;
    try {
      transform = core.computeSimilarity(pair.refMarks, pair.tryMarks);
    } catch (err) {
      refDecoded.bitmap.close();
      tryDecoded.bitmap.close();
      slots.release(refDecoded.token);
      slots.release(tryDecoded.token);
      if (session.isCurrent(gen)) setStatus(err.message, 'error');
      return;
    }
    try {
      clip = core.computeSourceClip(
        { width: refDecoded.width, height: refDecoded.height },
        { width: tryDecoded.width, height: tryDecoded.height },
        transform
      );
    } catch (err) {
      refDecoded.bitmap.close();
      tryDecoded.bitmap.close();
      slots.release(refDecoded.token);
      slots.release(tryDecoded.token);
      if (session.isCurrent(gen)) setStatus(reasonText('paint-try-failed', err.message), 'error');
      return;
    }
    if (clip.empty) {
      refDecoded.bitmap.close();
      tryDecoded.bitmap.close();
      slots.release(refDecoded.token);
      slots.release(tryDecoded.token);
      if (session.isCurrent(gen)) {
        setStatus(
          reasonText('no-overlap', '对位后试拍帧没有任何像素落在参考帧范围内，请重新标记后重试'),
          'error'
        );
      }
      return;
    }

    // 5) Atomic commit: build the next state, paint both layers offscreen and
    //    publish only after both succeed. `committed` is assigned only after a
    //    successful paint, so a draw failure leaves the previous pair and its
    //    alignment numbers exactly as they were; the bitmaps/slots are always
    //    released on every path.
    const nextCommitted = {
      dims: {
        ref: { width: refDecoded.width, height: refDecoded.height },
        try: { width: tryDecoded.width, height: tryDecoded.height },
      },
      marks: {
        ref: pair.refMarks.map((p) => ({ ...p })),
        try: pair.tryMarks.map((p) => ({ ...p })),
      },
      transform,
      clip: {
        sx: clip.sx, sy: clip.sy, sw: clip.sw, sh: clip.sh,
        destArea: clip.destArea, clipped: clip.clipped,
      },
    };
    try {
      paintOverlay(refDecoded.bitmap, tryDecoded.bitmap, nextCommitted);
    } catch (err) {
      refDecoded.bitmap.close();
      tryDecoded.bitmap.close();
      slots.release(refDecoded.token);
      slots.release(tryDecoded.token);
      if (session.isCurrent(gen)) {
        const code = err.overlayRole === 'ref' ? 'paint-ref-failed' : 'paint-try-failed';
        setStatus(reasonText(code, err.message + '；可调整后直接重试'), 'error');
      }
      return;
    }

    refDecoded.bitmap.close();
    tryDecoded.bitmap.close();
    slots.release(refDecoded.token);
    slots.release(tryDecoded.token);

    committed = nextCommitted;
    session.commit(gen);
    renderCommitted();
    setStatus(
      '整对换上成功：缩放 ' + transform.scale.toFixed(4) +
      ' ×，旋转 ' + transform.degrees.toFixed(2) + '°' +
      (clip.clipped ? '（超出参考帧的部分已按对位裁去）' : ''),
      'ok'
    );
  }

  el.apply.addEventListener('click', () => { void applySwap(); });
  if (el.retry) {
    el.retry.addEventListener('click', () => {
      if (!el.apply.disabled) el.apply.click();
    });
  }

  // Expose internals for automated self-tests (harmless in normal use).
  window.__overlay = {
    core,
    get slots() { return slots; },
    get session() { return session; },
    get pending() { return pending; },
    get committed() { return committed; },
    applySwap,
  };
})();
