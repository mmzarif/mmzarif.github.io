// MoodClip photo uploader: crop a photo to the clip's screen and send it over
// Web Bluetooth. The protocol is documented at the top of the clip firmware
// (firmware/mood_clip/mood_clip.ino in the moodclip repo).
(function () {
  "use strict";

  const U = (n) => `41ab84${n}-da84-4441-a223-74aa03b239d3`;
  const SVC = U("00"), INFO = U("01"), CTRL = U("02"), DATA = U("03"), STATUS = U("04");
  const THUMB = U("05");
  const CHUNK = 508;               // + 4-byte offset header = 512, the GATT maximum

  const $ = (id) => document.getElementById(id);
  const el = {
    unsupported: $("mc-unsupported"), file: $("mc-file"), drop: $("mc-drop"),
    fileErr: $("mc-file-err"), cropStep: $("mc-crop-step"), stage: $("mc-stage"),
    strip: $("mc-strip"),
    img: $("mc-img"), box: $("mc-box"), handle: $("mc-handle"), zoom: $("mc-zoom"),
    reset: $("mc-reset"), meter: $("mc-meter-fill"), coverage: $("mc-coverage-text"),
    preview: $("mc-preview"), previewSize: $("mc-preview-size"),
    connect: $("mc-connect"), connState: $("mc-conn-state"), codeRow: $("mc-code-row"),
    code: $("mc-code"), send: $("mc-send"), sendNote: $("mc-send-note"),
    library: $("mc-library"), libCount: $("mc-lib-count"), libGrid: $("mc-lib-grid"),
    progress: $("mc-progress"), progressFill: $("mc-progress-fill"), msg: $("mc-msg"),
  };

  // Screen size. The Feather's 240x135 until a connected clip says otherwise.
  let W = 240, H = 135;

  // The chosen photos. Each has its own crop, in the pixels of `src` (a copy
  // downscaled to at most MAX_SRC px, which keeps a dozen phone photos light on
  // memory and makes cropping and auto-crop fast). cx/cy is the crop's centre;
  // zoom 1 = the largest box with the screen's shape that fits in the photo.
  const MAX_ITEMS = 10, MAX_SRC = 1600;
  const items = [];
  let cur = null;                  // the item being edited
  let crop = { iw: 1, ih: 1, cx: 0, cy: 0, zoom: 1, maxZoom: 1 };   // cur.crop
  let image = null;                // cur.src

  const bt = { device: null, ctrl: null, data: null, status: null, waiters: [], busy: false };

  // ───────────────────────── photo loading ─────────────────────────

  if (!navigator.bluetooth) {
    el.unsupported.hidden = false;
    el.connect.disabled = true;
  }

  el.file.addEventListener("change", () => {
    addFiles([...el.file.files]);
    el.file.value = "";            // so choosing the same photo again still fires
  });
  ["dragenter", "dragover"].forEach((t) => el.drop.addEventListener(t, (e) => {
    e.preventDefault(); el.drop.classList.add("mc-drag");
  }));
  ["dragleave", "drop"].forEach((t) => el.drop.addEventListener(t, () =>
    el.drop.classList.remove("mc-drag")));
  el.drop.addEventListener("drop", (e) => {
    e.preventDefault();
    addFiles([...e.dataTransfer.files]);
  });

  async function addFiles(files) {
    files = files.filter((f) => f.type.startsWith("image/") || /\.(heic|heif)$/i.test(f.name));
    el.fileErr.hidden = true;
    const room = MAX_ITEMS - items.length;
    const errors = [];
    if (files.length > room) {
      errors.push(`Only ${MAX_ITEMS} photos at a time (the clip's limit), so ${files.length - room} ` +
                  `${files.length - room === 1 ? "was" : "were"} left out.`);
      files = files.slice(0, room);
    }
    let first = null;
    for (const f of files) {
      try {
        const it = await loadItem(f);
        items.push(it);
        first = first || it;
      } catch {
        errors.push(/heic|heif/i.test(f.type + f.name)
          ? `This browser can't open ${f.name} (HEIC). Export it as a JPEG first.`
          : `Couldn't open ${f.name}. Try a JPEG or PNG.`);
      }
    }
    if (errors.length) { el.fileErr.hidden = false; el.fileErr.textContent = errors.join(" "); }
    if (first) {
      el.cropStep.hidden = false;
      select(first);
    }
    renderStrip();
    updateSend();
  }

  // `f` is a File or Blob. `savedCrop` restores a crop from a saved original
  // instead of auto-cropping.
  function loadItem(f, savedCrop) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(f);
      const img = new Image();
      img.onload = () => {
        const k = Math.min(1, MAX_SRC / Math.max(img.naturalWidth, img.naturalHeight));
        const src = document.createElement("canvas");
        src.width = Math.round(img.naturalWidth * k);
        src.height = Math.round(img.naturalHeight * k);
        const g = src.getContext("2d");
        g.imageSmoothingQuality = "high";
        g.drawImage(img, 0, 0, src.width, src.height);
        const it = { url, src, slot: null, sentSig: null,
                     crop: { iw: src.width, ih: src.height, cx: 0, cy: 0, zoom: 1, maxZoom: 1 } };
        if (savedCrop && savedCrop.iw === src.width && savedCrop.ih === src.height) {
          Object.assign(it.crop, savedCrop);
        } else {
          autoCrop(it);
        }
        resolve(it);
      };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("decode")); };
      img.src = url;
    });
  }

  function select(it) {
    cur = it;
    crop = it.crop;
    image = it.src;
    el.img.src = it.url;
    el.zoom.max = crop.maxZoom;
    el.zoom.disabled = crop.maxZoom <= 1;
    draw();
    renderStrip();
  }

  function removeItem(it) {
    const i = items.indexOf(it);
    if (i < 0) return;
    items.splice(i, 1);
    URL.revokeObjectURL(it.url);
    if (cur === it) {
      if (items.length) select(items[Math.min(i, items.length - 1)]);
      else { cur = null; image = null; el.cropStep.hidden = true; }
    }
    renderStrip();
    updateSend();
  }

  // The chosen photos as a row of small crops. Tap one to edit it.
  function renderStrip() {
    el.strip.innerHTML = "";
    el.strip.hidden = items.length < 2;
    items.forEach((it, i) => {
      const tile = document.createElement("div");
      tile.className = "mc-chip" + (it === cur ? " mc-current" : "") + (isSent(it) ? " mc-sent" : "");
      tile.innerHTML = `
        <button type="button" class="mc-chip-pick" aria-label="Edit photo ${i + 1}">
          <canvas width="${W}" height="${H}"></canvas>
          <span class="mc-chip-tick" title="On the clip"><i class="fa-solid fa-check"></i></span>
        </button>
        <button type="button" class="mc-chip-x" aria-label="Remove photo ${i + 1}"
                title="Remove from this list"><i class="fa-solid fa-xmark"></i></button>`;
      tile.querySelector(".mc-chip-pick").onclick = () => select(it);
      tile.querySelector(".mc-chip-x").onclick = () => removeItem(it);
      it.chip = tile.querySelector("canvas");
      el.strip.appendChild(tile);
      drawChip(it);
    });
  }

  function drawChip(it) {
    if (!it.chip) return;
    it.chip.getContext("2d").putImageData(renderFrame(it).canvasData, 0, 0);
  }

  // ───────────────────────── auto-crop ─────────────────────────
  //
  // No browser on iPhone offers face detection, so this is a heuristic: score
  // every pixel of a small copy for detail (edges), skin tones and colour, then
  // slide the crop box along the photo's long side and keep the position with
  // the highest total, with a gentle pull toward the middle. People's faces
  // score high on both detail and skin, so they tend to win.
  function autoCrop(it) {
    const c = it.crop;
    c.maxZoom = Math.max(1, Math.min(8, fullBox(c).w / W));
    c.zoom = 1;
    c.cx = c.iw / 2;
    c.cy = c.ih / 2;

    const f = fullBox(c);
    const horizontal = f.w < c.iw - 1;       // free axis: x for wide photos, y for tall
    if (!horizontal && f.h >= c.ih - 1) return;   // already the screen's shape

    const k = 120 / Math.max(c.iw, c.ih);
    const sw = Math.max(2, Math.round(c.iw * k)), sh = Math.max(2, Math.round(c.ih * k));
    const small = document.createElement("canvas");
    small.width = sw; small.height = sh;
    const g = small.getContext("2d");
    g.drawImage(it.src, 0, 0, sw, sh);
    const p = g.getImageData(0, 0, sw, sh).data;

    const lum = new Float32Array(sw * sh);
    for (let i = 0; i < sw * sh; i++) lum[i] = 0.3 * p[i * 4] + 0.59 * p[i * 4 + 1] + 0.11 * p[i * 4 + 2];

    // Score summed per column (wide photo) or per row (tall photo).
    const line = new Float64Array(horizontal ? sw : sh);
    for (let y = 0; y < sh; y++) {
      for (let x = 0; x < sw; x++) {
        const i = y * sw + x, r = p[i * 4], gg = p[i * 4 + 1], b = p[i * 4 + 2];
        const edge = x + 1 < sw && y + 1 < sh
          ? Math.abs(lum[i] - lum[i + 1]) + Math.abs(lum[i] - lum[i + sw]) : 0;
        const mx = Math.max(r, gg, b), mn = Math.min(r, gg, b);
        const skin = r > 95 && gg > 40 && b > 20 && r > gg && r > b &&
                     mx - mn > 15 && Math.abs(r - gg) > 15 ? 1 : 0;
        const sat = mx ? (mx - mn) / mx : 0;
        line[horizontal ? x : y] += Math.min(1, edge / 48) + 1.6 * skin + 0.25 * sat;
      }
    }

    const n = line.length;
    const win = Math.max(1, Math.round((horizontal ? f.w : f.h) * k));
    const span = n - win;
    if (span <= 0) return;
    const pre = new Float64Array(n + 1);
    for (let i = 0; i < n; i++) pre[i + 1] = pre[i] + line[i];
    let best = span / 2, bestScore = -Infinity;
    for (let a = 0; a <= span; a++) {
      const centred = 1 - 0.1 * Math.abs(a - span / 2) / (span / 2);
      const score = (pre[a + win] - pre[a]) * centred;
      if (score > bestScore) { bestScore = score; best = a; }
    }
    const centre = (best + win / 2) / k;
    if (horizontal) c.cx = centre; else c.cy = centre;
  }

  // ───────────────────────── crop geometry ─────────────────────────

  // Largest box with the screen's aspect ratio that fits in the photo.
  function fullBox(c = crop) {
    const a = W / H;
    return c.iw / c.ih > a
      ? { w: c.ih * a, h: c.ih }
      : { w: c.iw, h: c.iw / a };
  }

  function boxSize(c = crop) {
    const f = fullBox(c);
    return { w: f.w / c.zoom, h: f.h / c.zoom };
  }

  function clampCrop(c = crop) {
    c.zoom = Math.min(Math.max(c.zoom, 1), c.maxZoom);
    const b = boxSize(c);
    c.cx = Math.min(Math.max(c.cx, b.w / 2), c.iw - b.w / 2);
    c.cy = Math.min(Math.max(c.cy, b.h / 2), c.ih - b.h / 2);
  }

  // "Auto-crop" button: redo the automatic crop for this photo.
  function resetCrop() {
    if (!cur) return;
    autoCrop(cur);
    select(cur);
  }

  // The screen size changed (a different clip connected): recrop everything.
  function recropAll() {
    items.forEach((it) => autoCrop(it));      // the screen size is part of the signature
    if (cur) select(cur);
  }

  // Stage pixels per image pixel.
  const scale = () => el.stage.clientWidth / crop.iw;

  function draw() {
    if (!image) return;
    clampCrop();
    const s = scale(), b = boxSize();
    el.stage.style.aspectRatio = `${crop.iw} / ${crop.ih}`;
    // Tall photos would push everything off screen; cap the stage's height.
    el.stage.style.width = `min(100%, ${(70 * crop.iw / crop.ih).toFixed(2)}vh)`;
    Object.assign(el.box.style, {
      left: `${(crop.cx - b.w / 2) * s}px`, top: `${(crop.cy - b.h / 2) * s}px`,
      width: `${b.w * s}px`, height: `${b.h * s}px`,
    });
    el.zoom.value = crop.zoom;

    const pct = (b.w * b.h) / (crop.iw * crop.ih) * 100;
    const shown = pct >= 99.5 ? "all" : `${pct < 10 ? pct.toFixed(1) : Math.round(pct)}%`;
    el.meter.style.width = `${Math.min(100, pct)}%`;
    el.coverage.innerHTML = pct >= 99.5
      ? "The clip shows <b>all</b> of your photo."
      : `The clip shows <b>${shown}</b> of your photo, the bright area inside the box. ` +
        `The dimmed part is cut off.`;

    renderPreview();
  }

  // Draw the crop at the screen's exact resolution, then quantise to RGB565 so
  // the preview matches what the panel can show. Returns the RGB565 bytes.
  function renderFrame(it = cur) {
    const c = document.createElement("canvas");
    c.width = W; c.height = H;
    const g = c.getContext("2d");
    g.imageSmoothingEnabled = true;
    g.imageSmoothingQuality = "high";
    const cc = it.crop;
    clampCrop(cc);
    const b = boxSize(cc);
    g.drawImage(it.src, cc.cx - b.w / 2, cc.cy - b.h / 2, b.w, b.h, 0, 0, W, H);

    const id = g.getImageData(0, 0, W, H), p = id.data;
    const out = new Uint8Array(W * H * 2);
    for (let i = 0, o = 0; i < p.length; i += 4, o += 2) {
      const r = Math.round(p[i] * 31 / 255);
      const gg = Math.round(p[i + 1] * 63 / 255);
      const bb = Math.round(p[i + 2] * 31 / 255);
      const v = (r << 11) | (gg << 5) | bb;
      out[o] = v & 0xff;                // little-endian, the canvas's byte order
      out[o + 1] = v >> 8;
      p[i] = (r * 255 / 31) | 0;        // write the quantised colour back for the preview
      p[i + 1] = (gg * 255 / 63) | 0;
      p[i + 2] = (bb * 255 / 31) | 0;
    }
    return { canvasData: id, bytes: out };
  }

  let previewQueued = false;
  function renderPreview() {
    if (previewQueued) return;
    previewQueued = true;
    requestAnimationFrame(() => {
      previewQueued = false;
      el.preview.width = W;
      el.preview.height = H;
      if (!cur) return;
      const frame = renderFrame().canvasData;
      el.preview.getContext("2d").putImageData(frame, 0, 0);
      if (cur.chip) {
        cur.chip.getContext("2d").putImageData(frame, 0, 0);
        cur.chip.closest(".mc-chip").classList.toggle("mc-sent", isSent(cur));
      }
      updateSend();
      el.previewSize.textContent = `${W} × ${H} pixels, shown enlarged`;
    });
  }

  // ───────────────────────── crop interaction ─────────────────────────

  let drag = null;
  el.box.addEventListener("pointerdown", (e) => {
    if (e.target === el.handle) return;
    e.preventDefault();
    el.box.setPointerCapture(e.pointerId);
    drag = { mode: "move", x: e.clientX, y: e.clientY, cx: crop.cx, cy: crop.cy };
  });
  el.handle.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    e.stopPropagation();
    el.handle.setPointerCapture(e.pointerId);
    // Resize about the box centre, so the corner follows the pointer.
    const r = el.box.getBoundingClientRect();
    drag = { mode: "resize", ox: r.left + r.width / 2, oy: r.top + r.height / 2 };
  });
  window.addEventListener("pointermove", (e) => {
    if (!drag) return;
    const s = scale();
    if (drag.mode === "move") {
      crop.cx = drag.cx + (e.clientX - drag.x) / s;
      crop.cy = drag.cy + (e.clientY - drag.y) / s;
    } else {
      const f = fullBox();
      const halfW = Math.max(Math.abs(e.clientX - drag.ox),
                             Math.abs(e.clientY - drag.oy) * (W / H));
      crop.zoom = f.w / Math.max(1, (2 * halfW) / s);
    }
    draw();
  });
  window.addEventListener("pointerup", () => { drag = null; });
  window.addEventListener("pointercancel", () => { drag = null; });

  el.stage.addEventListener("wheel", (e) => {
    if (!image) return;
    e.preventDefault();
    crop.zoom *= Math.exp(-e.deltaY * 0.0015);
    draw();
  }, { passive: false });

  el.zoom.addEventListener("input", () => { crop.zoom = +el.zoom.value; draw(); });
  el.reset.addEventListener("click", resetCrop);

  el.box.addEventListener("keydown", (e) => {
    const step = (e.shiftKey ? 40 : 8) / scale();
    const d = { ArrowLeft: [-step, 0], ArrowRight: [step, 0],
                ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key];
    if (!d) return;
    e.preventDefault();
    crop.cx += d[0]; crop.cy += d[1];
    draw();
  });

  window.addEventListener("resize", draw);

  // ───────────────────────── bluetooth ─────────────────────────

  // Photos stored on the clip. `mask` bit n = slot n is used; `shown` is the
  // slot on screen (-1 = a mood is showing). Thumbnails are cached per slot.
  // `recs` maps a slot to its saved original (see "saved originals" below).
  const lib = { authed: false, max: 1, tw: 0, th: 0, mask: 0, shown: -1, thumbs: new Map(),
                recs: new Map() };
  const used = () => [...Array(lib.max).keys()].filter((i) => (lib.mask >> i) & 1);
  const isFull = () => used().length >= lib.max;

  function say(text, kind) {
    el.msg.textContent = text;
    el.msg.className = "mc-msg" + (kind ? ` mc-${kind}` : "");
  }

  // A photo counts as on the clip if its slot still holds it and its crop
  // hasn't changed since. Re-cropping a sent photo makes it pending again, and
  // sending it then updates that same slot instead of using a new one.
  const sig = (it) => `${W}x${H}:${it.crop.cx.toFixed(1)},${it.crop.cy.toFixed(1)},${it.crop.zoom.toFixed(3)}`;
  const onClip = (it) => it.slot !== null && ((lib.mask >> it.slot) & 1) === 1;
  const isSent = (it) => onClip(it) && it.sentSig === sig(it);
  const pending = () => items.filter((it) => !isSent(it));
  const freeSlots = () => lib.max - used().length;

  // What one press of the send button will do.
  function plan() {
    const todo = pending();
    const updates = todo.filter(onClip), adds = todo.filter((it) => !onClip(it));
    const fit = adds.slice(0, freeSlots());
    return { updates, adds, fit, batch: [...updates, ...fit] };
  }

  function updateSend() {
    const { updates, adds, fit, batch } = plan();
    const free = freeSlots(), n = batch.length;
    el.send.disabled = !(bt.device && lib.authed && !bt.busy && n > 0);
    const what = updates.length && !adds.length
      ? (n > 1 ? `Update ${n} photos on clip` : "Update photo on clip")
      : updates.length
        ? `Send ${n} photos to clip`
        : (adds.length > fit.length && fit.length ? `Add ${n} of ${adds.length} photos to clip`
           : n > 1 ? `Add ${n} photos to clip` : "Add photo to clip");
    el.send.innerHTML = '<i class="fa-solid fa-paper-plane"></i> ' + what;
    const todo = adds.length;

    let note = "";
    if (lib.authed) {
      if (!free && adds.length) {
        note = `The clip is full (${lib.max} photos). Delete some below` +
               (cur ? ", or use “Replace” to swap one for the photo you're editing." : ".");
      } else if (todo > free) {
        note = `The clip has room for ${free} more, so ${todo - free} won't fit. ` +
               "Delete some below to make room for them.";
      } else if (items.length && !n) {
        note = "All your chosen photos are on the clip. Choose more above to add them.";
      }
    }
    el.sendNote.hidden = !note;
    el.sendNote.textContent = note;

    el.libGrid.querySelectorAll("button").forEach((b) => { b.disabled = bt.busy; });
    // Replace is always offered while a photo is being edited: it's also how
    // you re-crop a photo that was sent before the page was reloaded.
    el.libGrid.querySelectorAll(".mc-replace").forEach((b) => { b.hidden = !cur; });
  }

  el.code.addEventListener("input", () => {
    el.code.value = el.code.value.replace(/\D/g, "").slice(0, 4);
    if (/^\d{4}$/.test(el.code.value) && bt.device && !lib.authed) unlock();
  });

  // Status notifications go to whoever is waiting, oldest first.
  function onStatus(e) {
    const s = new TextDecoder().decode(e.target.value);
    const w = bt.waiters.shift();
    if (w) w(s);
  }
  function nextStatus(ms) {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        bt.waiters = bt.waiters.filter((f) => f !== done);
        reject(new Error("The clip didn't answer."));
      }, ms);
      const done = (s) => { clearTimeout(t); resolve(s); };
      bt.waiters.push(done);
    });
  }

  const ERRORS = {
    "err:code": "That code doesn't match. Check the code on the clip's screen and try again.",
    "err:size": "The clip expected a different photo size. Reconnect and try again.",
    "err:mem": "The clip ran out of memory. Restart it and try again.",
    "err:busy": "The clip is busy. Try again in a moment.",
    "err:short": "Part of the photo didn't arrive. Move closer and try again.",
    "err:crc": "The photo got garbled on the way. Try again.",
    "err:full": "The clip is full. Delete a photo first, or replace one.",
    "err:space": "The clip's storage is full. Delete a photo first.",
    "err:save": "The clip couldn't save the photo. Try again.",
    "err:nofs": "The clip's storage isn't working, so it can't keep photos.",
    "err:empty": "That photo isn't on the clip any more.",
    "err:disconnected": "The clip disconnected.",
  };
  // An Error whose message is already written for the user.
  const clipError = (s) => Object.assign(new Error(ERRORS[s] || `The clip said: ${s}`), { clip: true });

  const u16 = (v) => [v & 0xff, v >> 8];
  const u32 = (v) => [v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >>> 24) & 0xff];
  const codeBytes = () => u16(+el.code.value);

  // Send one CTRL command and wait for its status reply.
  async function command(bytes, ms = 10000) {
    const reply = nextStatus(ms);
    await bt.ctrl.writeValueWithResponse(new Uint8Array(bytes));
    return reply;
  }

  // Run one clip operation at a time: GATT allows only one request in flight,
  // and a thumbnail download mustn't interleave with an upload.
  let queue = Promise.resolve();
  function exclusive(fn) {
    const run = queue.then(async () => {
      bt.busy = true; updateSend();
      try { return await fn(); } finally { bt.busy = false; updateSend(); }
    });
    queue = run.catch(() => {});
    return run;
  }

  el.connect.addEventListener("click", async () => {
    if (bt.device) { bt.device.gatt.disconnect(); return; }
    try {
      say("Pick “MoodClip” in the list your browser shows.");
      const device = await navigator.bluetooth.requestDevice({ filters: [{ services: [SVC] }] });
      say("Connecting…");
      const server = await device.gatt.connect();
      const svc = await server.getPrimaryService(SVC);
      const [info, ctrl, data, status, thumb] = await Promise.all(
        [INFO, CTRL, DATA, STATUS, THUMB].map((u) => svc.getCharacteristic(u)));

      // "W,H,rgb565le,MAX,TW,TH"
      const f = new TextDecoder().decode(await info.readValue()).split(",");
      const w = +f[0], h = +f[1];
      Object.assign(lib, { authed: false, max: +f[3] || 1, tw: +f[4] || 0, th: +f[5] || 0,
                           mask: 0, shown: -1, thumbs: new Map(), recs: new Map() });
      if (w > 0 && h > 0 && (w !== W || h !== H)) {
        W = w; H = h;
        recropAll();
      }

      await status.startNotifications();
      status.addEventListener("characteristicvaluechanged", onStatus);
      Object.assign(bt, { device, ctrl, data, status, thumb, waiters: [] });
      device.addEventListener("gattserverdisconnected", onDisconnected);

      el.connState.textContent = `Connected to ${device.name || "MoodClip"} (${W} × ${H} screen)`;
      el.connect.innerHTML = '<i class="fa-brands fa-bluetooth-b"></i> Disconnect';
      el.codeRow.hidden = false;
      el.code.value = "";
      el.code.disabled = false;
      el.code.focus();
      say("Type the 4-digit code shown on the clip.");
      updateSend();
    } catch (err) {
      if (err.name === "NotFoundError") say("No clip chosen.");
      else say(`Couldn't connect: ${err.message}`, "error");
    }
  });

  function onDisconnected() {
    Object.assign(bt, { device: null, ctrl: null, data: null, status: null, thumb: null, busy: false });
    bt.waiters.forEach((w) => w("err:disconnected"));
    bt.waiters = [];
    lib.authed = false;
    el.connState.textContent = "Not connected";
    el.connect.innerHTML = '<i class="fa-brands fa-bluetooth-b"></i> Connect to clip';
    el.codeRow.hidden = true;
    el.library.hidden = true;
    el.progress.hidden = true;
    updateSend();
  }

  // Check the code by asking for the photo list.
  function unlock() {
    return exclusive(async () => {
      say("Checking the code…");
      const s = await command(["L".charCodeAt(0), ...codeBytes()], 5000);
      if (s === "err:code") {
        el.code.value = "";
        say(ERRORS["err:code"], "error");
        return;
      }
      lib.authed = true;
      el.code.disabled = true;
      el.library.hidden = false;
      applyList(s);
      say(items.length ? "Unlocked. Add your photos to the clip, or manage the ones below."
                       : "Unlocked. Choose photos above to add them, or manage the ones below.", "ok");
    }).then(loadThumbs).catch((err) => say(err.message, "error"));
  }

  async function refreshList() {
    applyList(await command(["L".charCodeAt(0), ...codeBytes()], 5000));
  }
  function applyList(s) {
    const m = /^list:([0-9a-f]+):([0-9a-f]+)$/.exec(s);
    if (!m) throw clipError(s);
    lib.mask = parseInt(m[1], 16);
    const shown = parseInt(m[2], 16);
    lib.shown = shown === 0xff ? -1 : shown;
    for (const k of lib.thumbs.keys()) if (!((lib.mask >> k) & 1)) lib.thumbs.delete(k);
    for (const k of lib.recs.keys()) if (!((lib.mask >> k) & 1)) lib.recs.delete(k);
    renderLibrary();
  }

  // Fetch any thumbnails we don't have yet, one at a time, drawing as they land.
  function loadThumbs() {
    return exclusive(async () => {
      for (const slot of used()) {
        if (lib.thumbs.has(slot) || !bt.device) continue;
        const s = await command(["T".charCodeAt(0), ...codeBytes(), slot], 5000);
        const m = /^thumb:(\d+):(\d+)$/.exec(s);
        if (!m) continue;
        const n = +m[2], buf = new Uint8Array(n);
        let got = 0;
        while (got < n) {
          const v = new Uint8Array((await bt.thumb.readValue()).buffer);
          if ((v[0] | (v[1] << 8)) !== got || v.length <= 2) throw new Error("Thumbnail got out of step.");
          buf.set(v.subarray(2), got);
          got += v.length - 2;
        }
        lib.thumbs.set(slot, buf);
        drawThumb(slot);
        matchOriginal(slot, buf);
      }
    }).catch((err) => say(`Couldn't load the photo list: ${err.message}`, "error"));
  }

  function renderLibrary() {
    const slots = used();
    el.libCount.textContent = `${slots.length} of ${lib.max}`;
    el.libGrid.innerHTML = "";
    if (!slots.length) {
      el.libGrid.innerHTML = '<p class="mc-small">No photos on the clip yet.</p>';
    }
    slots.forEach((slot, i) => {
      const tile = document.createElement("div");
      tile.className = "mc-tile" + (slot === lib.shown ? " mc-shown" : "");
      tile.dataset.slot = slot;
      tile.innerHTML = `
        <div class="mc-thumb"><canvas width="${lib.tw}" height="${lib.th}"></canvas>
          ${slot === lib.shown ? '<span class="mc-badge">On screen</span>' : ""}</div>
        <div class="mc-tile-row">
          <span class="mc-small">Photo ${i + 1}</span>
          <span class="mc-tile-btns">
            <button type="button" class="mc-icon mc-recrop" title="Re-crop this photo"
                    aria-label="Re-crop photo ${i + 1}" hidden><i class="fa-solid fa-crop-simple"></i></button>
            <button type="button" class="mc-icon mc-view" title="Show on the clip"
                    aria-label="Show photo ${i + 1} on the clip"><i class="fa-solid fa-eye"></i></button>
            <button type="button" class="mc-icon mc-del" title="Delete from the clip"
                    aria-label="Delete photo ${i + 1}"><i class="fa-solid fa-trash"></i></button>
          </span>
        </div>
        <button type="button" class="mc-btn mc-btn-quiet mc-replace" hidden>Replace with the photo you're editing</button>`;
      tile.querySelector(".mc-recrop").onclick = () => recropSlot(slot);
      tile.querySelector(".mc-recrop").hidden = !lib.recs.has(slot);
      tile.querySelector(".mc-view").onclick = () => viewSlot(slot);
      tile.querySelector(".mc-del").onclick = () => deleteSlot(slot, i + 1);
      tile.querySelector(".mc-replace").onclick = () => sendPhoto(slot, i + 1);
      el.libGrid.appendChild(tile);
      drawThumb(slot);
    });
    updateSend();
  }

  function drawThumb(slot) {
    const data = lib.thumbs.get(slot);
    const cv = el.libGrid.querySelector(`.mc-tile[data-slot="${slot}"] canvas`);
    if (!data || !cv) return;
    const id = new ImageData(lib.tw, lib.th);
    for (let i = 0, o = 0; o < data.length; i += 4, o += 2) {
      const v = data[o] | (data[o + 1] << 8);
      id.data[i] = ((v >> 11) & 31) * 255 / 31;
      id.data[i + 1] = ((v >> 5) & 63) * 255 / 63;
      id.data[i + 2] = (v & 31) * 255 / 31;
      id.data[i + 3] = 255;
    }
    cv.getContext("2d").putImageData(id, 0, 0);
    cv.parentElement.classList.add("mc-loaded");
  }

  function viewSlot(slot) {
    exclusive(async () => {
      const s = await command(["V".charCodeAt(0), ...codeBytes(), slot]);
      if (s !== "ok") throw clipError(s);
      await refreshList();
      say("Showing that photo on the clip.", "ok");
    }).catch((err) => say(err.clip ? err.message : `Couldn't show it: ${err.message}`, "error"));
  }

  function deleteSlot(slot, n) {
    if (!confirm(`Delete photo ${n} from the clip?`)) return;
    exclusive(async () => {
      const s = await command(["X".charCodeAt(0), ...codeBytes(), slot]);
      if (s !== "ok") throw clipError(s);
      const rec = lib.recs.get(slot);
      if (rec) forgetOriginal(rec.key);
      items.forEach((o) => { if (o.slot === slot) { o.slot = null; o.sentSig = null; } });
      lib.thumbs.delete(slot);
      await refreshList();
      say(`Photo ${n} deleted.`, "ok");
    }).catch((err) => say(err.clip ? err.message : `Couldn't delete it: ${err.message}`, "error"));
  }

  // Send one photo. slot 0xff = the clip picks the first free slot; otherwise
  // that slot is replaced. `label` prefixes the progress text ("Photo 2 of 5: ").
  async function upload(it, slot, label) {
    // Choose the slot ourselves (the clip would pick the same first free one),
    // so the page knows where each photo lives for later updates.
    if (slot === 0xff) slot = [...Array(lib.max).keys()].find((i) => !((lib.mask >> i) & 1)) ?? 0xff;
    const signature = sig(it);
    const { bytes } = renderFrame(it);
    let s = await command(["S".charCodeAt(0), ...codeBytes(), ...u32(bytes.length),
                           ...u32(crc32(bytes)), slot], 5000);
    if (s !== "ready") throw clipError(s);
    for (let off = 0; off < bytes.length; off += CHUNK) {
      const part = bytes.subarray(off, off + CHUNK);
      const pkt = new Uint8Array(4 + part.length);
      pkt.set(u32(off)); pkt.set(part, 4);
      await bt.data.writeValueWithResponse(pkt);
      const pct = Math.round((off + part.length) / bytes.length * 100);
      el.progressFill.style.width = `${pct}%`;
      say(`${label}sending… ${pct}%`);
    }
    say(`${label}saving on the clip…`);
    s = await command(["C".charCodeAt(0)]);
    if (s !== "ok") throw clipError(s);
    // Whatever was in this slot before is gone from the clip now.
    items.forEach((o) => { if (o !== it && o.slot === slot) { o.slot = null; o.sentSig = null; } });
    it.slot = slot;
    it.sentSig = signature;
    lib.thumbs.delete(slot);
    await rememberOriginal(it, slot, bytes);
    await refreshList();
    renderStrip();
  }

  function withProgress(job) {
    el.progress.hidden = false;
    return exclusive(job).finally(() => {
      el.progress.hidden = true;
      el.progressFill.style.width = "0";
      loadThumbs();
    });
  }

  // Add every not-yet-sent photo that fits, one after another.
  el.send.addEventListener("click", () => {
    const { batch } = plan();
    if (!batch.length || !bt.device) return;
    let done = 0;
    withProgress(async () => {
      for (const it of batch) {
        const label = batch.length > 1 ? `Photo ${done + 1} of ${batch.length}: ` : "";
        await upload(it, onClip(it) ? it.slot : 0xff, label);
        done++;
      }
      say(batch.length > 1 ? `Done! All ${batch.length} photos are on the clip.`
                           : "Done! It's on the clip.", "ok");
    }).catch((err) => {
      const why = err.clip ? err.message : `Sending failed: ${err.message}`;
      say(done ? `${done} of ${batch.length} sent, then: ${why}` : why, "error");
    });
  });

  // Swap a stored photo for the one being edited (also how you re-crop a photo
  // sent in an earlier visit: choose it again, crop it, replace the old one).
  function sendPhoto(slot, replacing) {
    if (!bt.device || !cur) return;
    if (!confirm(`Replace photo ${replacing} on the clip with the photo you're editing?`)) return;
    const it = cur;
    withProgress(async () => {
      await upload(it, slot, "");
      say(`Done! Photo ${replacing} replaced, and it's on screen now.`, "ok");
    }).catch((err) => say(err.clip ? err.message : `Sending failed: ${err.message}`, "error"));
  }

  // ───────────────────────── saved originals ─────────────────────────
  //
  // The clip keeps only the cropped frame, so to re-crop a photo in a later
  // visit the page keeps each sent photo's original (the downscaled `src`) and
  // its crop in this browser's IndexedDB. A record is keyed by the CRC of the
  // thumbnail the clip will report for that frame, computed here the same way
  // the firmware does. On the next connect, every thumbnail the clip sends is
  // looked up: a match means that slot still holds exactly the frame we sent,
  // even if the photos were shuffled or other phones changed other slots. A
  // slot that another phone overwrote simply finds no match.
  const DB_NAME = "moodclip", STORE = "originals", MAX_RECORDS = 40;
  let dbPromise = null;
  function db() {
    if (!window.indexedDB) return Promise.reject(new Error("no IndexedDB"));
    dbPromise = dbPromise || new Promise((resolve, reject) => {
      const rq = indexedDB.open(DB_NAME, 1);
      rq.onupgradeneeded = () => rq.result.createObjectStore(STORE, { keyPath: "key" });
      rq.onsuccess = () => resolve(rq.result);
      rq.onerror = () => reject(rq.error);
    });
    return dbPromise;
  }
  async function dbDo(mode, fn) {
    const d = await db();
    return new Promise((resolve, reject) => {
      const tx = d.transaction(STORE, mode);
      const rq = fn(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(rq && rq.result);
      tx.onerror = tx.onabort = () => reject(tx.error);
    });
  }
  const recKey = (thumbCrc) => `${W}x${H}:${thumbCrc.toString(16)}`;

  // The firmware's buildThumb(): average each DIV x DIV block of the RGB565
  // frame per channel, with integer division.
  function thumbOf(bytes) {
    const tw = lib.tw, th = lib.th;
    if (!tw || !th) return null;
    const div = Math.floor(W / tw);
    const out = new Uint8Array(tw * th * 2), n = div * div;
    for (let ty = 0; ty < th; ty++) {
      for (let tx = 0; tx < tw; tx++) {
        let r = 0, g = 0, b = 0;
        for (let dy = 0; dy < div; dy++) {
          for (let dx = 0; dx < div; dx++) {
            const o = ((ty * div + dy) * W + tx * div + dx) * 2;
            const c = bytes[o] | (bytes[o + 1] << 8);
            r += c >> 11; g += (c >> 5) & 0x3f; b += c & 0x1f;
          }
        }
        const c = (Math.floor(r / n) << 11) | (Math.floor(g / n) << 5) | Math.floor(b / n);
        out[(ty * tw + tx) * 2] = c & 0xff;
        out[(ty * tw + tx) * 2 + 1] = c >> 8;
      }
    }
    return out;
  }

  const srcBlob = (it) => it.srcBlob || new Promise((resolve) =>
    it.src.toBlob((b) => resolve(it.srcBlob = b), "image/jpeg", 0.92));

  // After a successful upload. Failures here only cost the re-crop feature,
  // never the upload, so they're swallowed.
  async function rememberOriginal(it, slot, bytes) {
    try {
      const thumb = thumbOf(bytes);
      if (!thumb) return;
      const key = recKey(crc32(thumb));
      const rec = { key, blob: await srcBlob(it), crop: { ...it.crop }, w: W, h: H,
                    used: Date.now() };
      // The old crop of this photo, and whatever photo this slot held, are gone.
      const prev = lib.recs.get(slot);
      if (prev && prev.key !== key) await forgetOriginal(prev.key);
      if (it.recKey && it.recKey !== key) await forgetOriginal(it.recKey);
      await dbDo("readwrite", (st) => st.put(rec));
      it.recKey = key;
      lib.recs.set(slot, rec);
      if (navigator.storage && navigator.storage.persist) navigator.storage.persist();
      prune();
    } catch (err) {
      console.warn("MoodClip: couldn't save the original for re-cropping", err);
    }
  }

  function forgetOriginal(key) {
    return dbDo("readwrite", (st) => st.delete(key)).catch(() => {});
  }

  // Keep the newest MAX_RECORDS; photos deleted from other phones leave
  // records nothing will ever match again.
  async function prune() {
    const all = await dbDo("readonly", (st) => st.getAll());
    if (all.length <= MAX_RECORDS) return;
    all.sort((a, b) => b.used - a.used);
    for (const r of all.slice(MAX_RECORDS)) await forgetOriginal(r.key);
  }

  async function matchOriginal(slot, thumb) {
    try {
      const key = recKey(crc32(thumb));
      const rec = await dbDo("readonly", (st) => st.get(key));
      if (!rec || !((lib.mask >> slot) & 1)) return;
      lib.recs.set(slot, rec);
      rec.used = Date.now();
      dbDo("readwrite", (st) => st.put(rec)).catch(() => {});
      const btn = el.libGrid.querySelector(`.mc-tile[data-slot="${slot}"] .mc-recrop`);
      if (btn) btn.hidden = false;
    } catch { /* no IndexedDB (private mode): just no re-crop buttons */ }
  }

  // Re-crop button on a stored photo: bring its original back into the editor.
  // It counts as sent until the crop changes; then the send button updates
  // that same slot.
  async function recropSlot(slot) {
    const rec = lib.recs.get(slot);
    if (!rec) return;
    let it = items.find((o) => o.recKey === rec.key);
    if (!it) {
      if (items.length >= MAX_ITEMS) {
        say(`You're editing ${MAX_ITEMS} photos already. Remove one from the list above first.`, "error");
        return;
      }
      try {
        it = await loadItem(rec.blob, rec.crop);
      } catch {
        say("Couldn't open the saved original of that photo.", "error");
        return;
      }
      it.recKey = rec.key;
      it.srcBlob = rec.blob;
      items.push(it);
    }
    it.slot = slot;
    it.sentSig = sig(it);
    el.cropStep.hidden = false;
    select(it);
    el.cropStep.scrollIntoView({ behavior: "smooth", block: "start" });
    say("Move or zoom the box, then press “Update photo on clip”.", "ok");
  }

  // Standard CRC-32 (zlib / IEEE), matching the firmware.
  const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c >>> 0;
    }
    return t;
  })();
  function crc32(buf) {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }
})();
