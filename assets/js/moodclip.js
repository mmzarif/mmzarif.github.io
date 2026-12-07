// MoodClip photo uploader: crop a photo to the clip's screen and send it over
// Web Bluetooth. The protocol is documented at the top of the clip firmware
// (firmware/mood_clip/mood_clip.ino in the moodclip repo).
(function () {
  "use strict";

  const U = (n) => `41ab84${n}-da84-4441-a223-74aa03b239d3`;
  const SVC = U("00"), INFO = U("01"), CTRL = U("02"), DATA = U("03"), STATUS = U("04");
  const CHUNK = 508;               // + 4-byte offset header = 512, the GATT maximum

  const $ = (id) => document.getElementById(id);
  const el = {
    unsupported: $("mc-unsupported"), file: $("mc-file"), drop: $("mc-drop"),
    fileErr: $("mc-file-err"), cropStep: $("mc-crop-step"), stage: $("mc-stage"),
    img: $("mc-img"), box: $("mc-box"), handle: $("mc-handle"), zoom: $("mc-zoom"),
    reset: $("mc-reset"), meter: $("mc-meter-fill"), coverage: $("mc-coverage-text"),
    preview: $("mc-preview"), previewSize: $("mc-preview-size"),
    connect: $("mc-connect"), connState: $("mc-conn-state"), codeRow: $("mc-code-row"),
    code: $("mc-code"), send: $("mc-send"), remove: $("mc-remove"),
    progress: $("mc-progress"), progressFill: $("mc-progress-fill"), msg: $("mc-msg"),
  };

  // Screen size. The Feather's 240x135 until a connected clip says otherwise.
  let W = 240, H = 135;

  // Crop state, in image pixels. cx/cy is the centre; zoom 1 = the largest box
  // with the screen's shape that fits inside the photo.
  const crop = { iw: 0, ih: 0, cx: 0, cy: 0, zoom: 1, maxZoom: 1 };
  let image = null;

  const bt = { device: null, ctrl: null, data: null, status: null, waiters: [], busy: false };

  // ───────────────────────── photo loading ─────────────────────────

  if (!navigator.bluetooth) {
    el.unsupported.hidden = false;
    el.connect.disabled = true;
  }

  el.file.addEventListener("change", () => el.file.files[0] && loadFile(el.file.files[0]));
  ["dragenter", "dragover"].forEach((t) => el.drop.addEventListener(t, (e) => {
    e.preventDefault(); el.drop.classList.add("mc-drag");
  }));
  ["dragleave", "drop"].forEach((t) => el.drop.addEventListener(t, () =>
    el.drop.classList.remove("mc-drag")));
  el.drop.addEventListener("drop", (e) => {
    e.preventDefault();
    const f = e.dataTransfer.files[0];
    if (f) loadFile(f);
  });

  function loadFile(f) {
    el.fileErr.hidden = true;
    const url = URL.createObjectURL(f);
    const img = new Image();
    img.onload = () => {
      image = img;
      el.img.src = url;
      crop.iw = img.naturalWidth;
      crop.ih = img.naturalHeight;
      el.cropStep.hidden = false;
      resetCrop();
      updateSend();
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      el.fileErr.hidden = false;
      el.fileErr.textContent = /heic|heif/i.test(f.type + f.name)
        ? "This browser can't open HEIC photos. Export the photo as a JPEG first (on iPhone: Settings > Camera > Formats > Most Compatible)."
        : "Couldn't open that file. Try a JPEG or PNG.";
    };
    img.src = url;
  }

  // ───────────────────────── crop geometry ─────────────────────────

  // Largest box with the screen's aspect ratio that fits in the photo.
  function fullBox() {
    const a = W / H;
    return crop.iw / crop.ih > a
      ? { w: crop.ih * a, h: crop.ih }
      : { w: crop.iw, h: crop.iw / a };
  }

  function boxSize() {
    const f = fullBox();
    return { w: f.w / crop.zoom, h: f.h / crop.zoom };
  }

  function clampCrop() {
    crop.zoom = Math.min(Math.max(crop.zoom, 1), crop.maxZoom);
    const b = boxSize();
    crop.cx = Math.min(Math.max(crop.cx, b.w / 2), crop.iw - b.w / 2);
    crop.cy = Math.min(Math.max(crop.cy, b.h / 2), crop.ih - b.h / 2);
  }

  function resetCrop() {
    // Zoom in until the box is ~1 screen pixel per photo pixel, but at most 8x.
    crop.maxZoom = Math.max(1, Math.min(8, fullBox().w / W));
    el.zoom.max = crop.maxZoom;
    el.zoom.disabled = crop.maxZoom <= 1;
    crop.zoom = 1;
    crop.cx = crop.iw / 2;
    crop.cy = crop.ih / 2;
    draw();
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
  function renderFrame() {
    const c = document.createElement("canvas");
    c.width = W; c.height = H;
    const g = c.getContext("2d");
    g.imageSmoothingEnabled = true;
    g.imageSmoothingQuality = "high";
    const b = boxSize();
    g.drawImage(image, crop.cx - b.w / 2, crop.cy - b.h / 2, b.w, b.h, 0, 0, W, H);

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
      el.preview.getContext("2d").putImageData(renderFrame().canvasData, 0, 0);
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

  function say(text, kind) {
    el.msg.textContent = text;
    el.msg.className = "mc-msg" + (kind ? ` mc-${kind}` : "");
  }

  function updateSend() {
    el.send.disabled = !(bt.device && image && /^\d{4}$/.test(el.code.value) && !bt.busy);
    el.remove.disabled = !(bt.device && /^\d{4}$/.test(el.code.value) && !bt.busy);
  }
  el.code.addEventListener("input", () => {
    el.code.value = el.code.value.replace(/\D/g, "").slice(0, 4);
    updateSend();
  });
  el.code.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !el.send.disabled) el.send.click();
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

  el.connect.addEventListener("click", async () => {
    if (bt.device) { bt.device.gatt.disconnect(); return; }
    try {
      say("Pick “MoodClip” in the list your browser shows.");
      const device = await navigator.bluetooth.requestDevice({ filters: [{ services: [SVC] }] });
      say("Connecting…");
      const server = await device.gatt.connect();
      const svc = await server.getPrimaryService(SVC);
      const [info, ctrl, data, status] = await Promise.all(
        [INFO, CTRL, DATA, STATUS].map((u) => svc.getCharacteristic(u)));

      const [w, h] = new TextDecoder().decode(await info.readValue()).split(",").map(Number);
      if (w > 0 && h > 0 && (w !== W || h !== H)) {
        W = w; H = h;
        if (image) resetCrop();
      }

      await status.startNotifications();
      status.addEventListener("characteristicvaluechanged", onStatus);
      Object.assign(bt, { device, ctrl, data, status, waiters: [] });
      device.addEventListener("gattserverdisconnected", onDisconnected);

      el.connState.textContent = `Connected to ${device.name || "MoodClip"} (${W} × ${H} screen)`;
      el.connect.innerHTML = '<i class="fa-brands fa-bluetooth-b"></i> Disconnect';
      el.codeRow.hidden = false;
      el.code.value = "";
      el.code.focus();
      say(image ? "Type the 4-digit code shown on the clip, then send."
                : "Type the code shown on the clip, and choose a photo above.");
      updateSend();
    } catch (err) {
      if (err.name === "NotFoundError") say("No clip chosen.");
      else say(`Couldn't connect: ${err.message}`, "error");
    }
  });

  function onDisconnected() {
    Object.assign(bt, { device: null, ctrl: null, data: null, status: null, busy: false });
    bt.waiters.forEach((w) => w("err:disconnected"));
    bt.waiters = [];
    el.connState.textContent = "Not connected";
    el.connect.innerHTML = '<i class="fa-brands fa-bluetooth-b"></i> Connect to clip';
    el.codeRow.hidden = true;
    el.progress.hidden = true;
    updateSend();
  }

  const ERRORS = {
    "err:code": "That code doesn't match. Check the code on the clip's screen and try again.",
    "err:size": "The clip expected a different photo size. Reconnect and try again.",
    "err:mem": "The clip ran out of memory. Restart it and try again.",
    "err:busy": "The clip is still saving the last photo. Try again in a moment.",
    "err:short": "Part of the photo didn't arrive. Move closer and try again.",
    "err:crc": "The photo got garbled on the way. Try again.",
    "err:disconnected": "The clip disconnected.",
  };
  // An Error whose message is already written for the user.
  const clipError = (s) => Object.assign(new Error(ERRORS[s] || `The clip said: ${s}`), { clip: true });

  function u16(v) { return [v & 0xff, v >> 8]; }
  function u32(v) { return [v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >>> 24) & 0xff]; }

  el.send.addEventListener("click", async () => {
    if (!bt.device || !image) return;
    const { bytes } = renderFrame();
    const code = +el.code.value;
    bt.busy = true; updateSend();
    try {
      say("Checking the code…");
      let reply = nextStatus(5000);
      await bt.ctrl.writeValueWithResponse(
        new Uint8Array([0x53, ...u16(code), ...u32(bytes.length), ...u32(crc32(bytes))]));
      let s = await reply;
      if (s !== "ready") throw clipError(s);

      el.progress.hidden = false;
      for (let off = 0; off < bytes.length; off += CHUNK) {
        const part = bytes.subarray(off, off + CHUNK);
        const pkt = new Uint8Array(4 + part.length);
        pkt.set(u32(off)); pkt.set(part, 4);
        await bt.data.writeValueWithResponse(pkt);
        const pct = Math.round((off + part.length) / bytes.length * 100);
        el.progressFill.style.width = `${pct}%`;
        say(`Sending… ${pct}%`);
      }

      say("Saving on the clip…");
      reply = nextStatus(10000);
      await bt.ctrl.writeValueWithResponse(new Uint8Array([0x43]));
      s = await reply;
      if (s === "ok") say("Done! Your photo is on the clip.", "ok");
      else if (s === "ok:unsaved") say("It's showing on the clip, but couldn't be saved, so it'll be gone after a restart.", "warn");
      else throw clipError(s);
    } catch (err) {
      say(err.clip ? err.message : `Sending failed: ${err.message}`, "error");
    } finally {
      bt.busy = false;
      el.progress.hidden = true;
      el.progressFill.style.width = "0";
      updateSend();
    }
  });

  el.remove.addEventListener("click", async () => {
    if (!bt.device) return;
    if (!confirm("Remove the photo from the clip?")) return;
    bt.busy = true; updateSend();
    try {
      const reply = nextStatus(5000);
      await bt.ctrl.writeValueWithResponse(new Uint8Array([0x58, ...u16(+el.code.value)]));
      const s = await reply;
      if (s !== "ok") throw clipError(s);
      say("Photo removed from the clip.", "ok");
    } catch (err) {
      say(err.clip ? err.message : `Couldn't remove it: ${err.message}`, "error");
    } finally {
      bt.busy = false; updateSend();
    }
  });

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
