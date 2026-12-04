
(() => {
  const $ = id => document.getElementById(id);
  const setupScreen = $('setup-screen'), viewerScreen = $('viewer-screen');
  const fileInput = $('file-input'), dropzone = $('dropzone');
  const previewWrap = $('preview-wrap'), previewCanvas = $('preview-canvas');
  const titleInput = $('title-input'), secretInput = $('secret-input');
  const gestureField = $('gesture-field'), createBtn = $('create-btn');
  const viewSecretBtn = $('view-secret-btn'), portraitTitleBadge = $('portrait-title-badge');
  const secretHud = $('secret-hud'), secretHintText = $('secret-hint-text');
  const secretProgressBar = $('secret-progress'), secretModal = $('secret-modal');
  const modalTitle = $('modal-title'), modalBody = $('modal-body');
  const toastEl = $('toast'), loadingEl = $('loading'), loadingText = $('loading-text');
  const canvas = $('c'), ctx = canvas.getContext('2d');
  const codeInput = $('code-input'), joinBtn = $('join-btn'), codeBtn = $('code-btn');

  // ---------- state ----------
  let selectedDataUrl = null, unlockMode = 'hold';
  let activeConfig = { img: null, title: '', secret: '', mode: 'hold' };
  let unlockProgress = 0, isUnlocked = false, isHolding = false, rubDistance = 0;
  let hostPeer = null, wakeLock = null, currentCode = '';
  const PREFIX = 'pixelportrait-';

  // ---------- physics constants ----------
  const CELL = 2, SPREAD_MS = 3700, FALL_MS = 2000;
  const RADIUS = 135, STIFFNESS = .21, DAMPING = .76, CONTRAST = 1.25, THRESHOLD = 10;
  let particles = [], img = null, t0 = 0, frame = 0;
  const mouse = { x: -9999, y: -9999, sx: -9999, sy: -9999, prevSx: -9999, prevSy: -9999, vx: 0, vy: 0, active: false, power: 0 };
  const easeOutQuart = t => 1 - Math.pow(1 - t, 4);

  function showToast(msg) {
    toastEl.textContent = msg;
    toastEl.classList.add('show');
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => toastEl.classList.remove('show'), 2800);
  }
  function setLoading(on, text) {
    loadingEl.classList.toggle('show', on);
    if (text) loadingText.textContent = text;
  }

  // ---------- image handling (full quality, never placed in the link) ----------
  function compressImageToDataUrl(im) {
    const maxDim = 1000;
    const scale = Math.min(1, maxDim / Math.max(im.width, im.height));
    const w = Math.max(40, Math.round(im.width * scale));
    const h = Math.max(40, Math.round(im.height * scale));
    const off = document.createElement('canvas');
    off.width = w; off.height = h;
    const o = off.getContext('2d');
    o.imageSmoothingEnabled = true; o.imageSmoothingQuality = 'high';
    o.drawImage(im, 0, 0, w, h);
    const id = o.getImageData(0, 0, w, h), d = id.data;
    for (let i = 0; i < d.length; i += 4) {
      const g = .299 * d[i] + .587 * d[i + 1] + .114 * d[i + 2];
      d[i] = d[i + 1] = d[i + 2] = g;
    }
    o.putImageData(id, 0, 0);
    return off.toDataURL('image/jpeg', .92);
  }

  function renderPreview(im) {
    const scale = Math.min(1, 540 / im.width);
    previewCanvas.width = Math.round(im.width * scale);
    previewCanvas.height = Math.round(im.height * scale);
    const p = previewCanvas.getContext('2d');
    p.imageSmoothingQuality = 'high';
    p.drawImage(im, 0, 0, previewCanvas.width, previewCanvas.height);
    const id = p.getImageData(0, 0, previewCanvas.width, previewCanvas.height), d = id.data;
    for (let i = 0; i < d.length; i += 4) {
      let g = .299 * d[i] + .587 * d[i + 1] + .114 * d[i + 2];
      g = Math.max(0, Math.min(255, (g - 128) * CONTRAST + 128));
      d[i] = d[i + 1] = d[i + 2] = g;
    }
    p.putImageData(id, 0, 0);
    dropzone.style.display = 'none';
    previewWrap.style.display = 'block';
    createBtn.disabled = false;
  }

  function handleUploadedFile(file) {
    if (!file || !file.type.startsWith('image/')) return;
    const reader = new FileReader();
    reader.onload = () => {
      const im = new Image();
      im.onload = () => { selectedDataUrl = compressImageToDataUrl(im); renderPreview(im); };
      im.src = reader.result;
    };
    reader.readAsDataURL(file);
  }

  // ---------- setup events ----------
  dropzone.addEventListener('click', () => fileInput.click());
  $('change-photo-btn').addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', e => e.target.files[0] && handleUploadedFile(e.target.files[0]));
  dropzone.addEventListener('dragover', e => { e.preventDefault(); dropzone.classList.add('dragover'); });
  dropzone.addEventListener('dragleave', () => dropzone.classList.remove('dragover'));
  dropzone.addEventListener('drop', e => {
    e.preventDefault(); dropzone.classList.remove('dragover');
    if (e.dataTransfer.files[0]) handleUploadedFile(e.dataTransfer.files[0]);
  });
  secretInput.addEventListener('input', () => {
    gestureField.style.display = secretInput.value.trim() ? 'block' : 'none';
  });
  document.querySelectorAll('.gesture-option').forEach(btn => btn.addEventListener('click', () => {
    document.querySelectorAll('.gesture-option').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    unlockMode = btn.dataset.mode;
  }));

  // ---------- P2P: host ----------
  function generateCode() {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    return Array.from(crypto.getRandomValues(new Uint8Array(6))).map(b => chars[b % chars.length]).join('');
  }
  function cleanCode(v) { return (v || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6); }

  async function keepAwake() {
    try { if (navigator.wakeLock) wakeLock = await navigator.wakeLock.request('screen'); } catch (_) { }
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && hostPeer) keepAwake();
  });

  function stopHosting() {
    if (hostPeer) { try { hostPeer.destroy(); } catch (_) { } hostPeer = null; }
    currentCode = '';
    if (wakeLock) { try { wakeLock.release(); } catch (_) { } wakeLock = null; }
  }

  function startHosting(payload, tries = 0) {
    if (typeof Peer === 'undefined') { showToast('PeerJS failed to load. Check your internet connection'); createBtn.disabled = false; return; }
    stopHosting();
    createBtn.disabled = true;
    setLoading(false);
    const code = generateCode();
    const id = PREFIX + code;
    const peer = new Peer(id);
    hostPeer = peer;
    let opened = false;

    peer.on('open', () => {
      opened = true;
      setLoading(false);
      createBtn.disabled = false;
      currentCode = code;
      history.replaceState(null, '', '#code=' + code);
      keepAwake();
      launchViewer(payload, false);
    });
    peer.on('connection', conn => {
      conn.on('open', () => conn.send(payload));
    });
    peer.on('disconnected', () => { try { peer.reconnect(); } catch (_) { } });
    peer.on('error', err => {
      if (!opened) {
        if (err.type === 'unavailable-id' && tries < 3) return startHosting(payload, tries + 1);
        setLoading(false);
        createBtn.disabled = false;
        showToast('Could not start peer-to-peer. Check your internet connection');
      }
    });
  }

  createBtn.addEventListener('click', () => {
    if (!selectedDataUrl) return;
    startHosting({ i: selectedDataUrl, t: titleInput.value.trim(), s: secretInput.value.trim(), m: unlockMode });
  });

  // ---------- P2P: viewer ----------
  function joinPeer(code) {
    if (typeof Peer === 'undefined') { showToast('PeerJS failed to load. Check your internet connection'); return; }
    setLoading(true, 'Connecting...');
    const peer = new Peer();
    let got = false;
    const fail = msg => {
      if (got) return;
      setLoading(false);
      showToast(msg || 'Could not connect. Check the code and make sure the owner is online');
      try { peer.destroy(); } catch (_) { }
    };
    const timer = setTimeout(() => fail(), 20000);

    peer.on('open', () => {
      const conn = peer.connect(PREFIX + code, { reliable: true });
      conn.on('data', payload => {
        if (got || !payload || !payload.i) return;
        got = true;
        clearTimeout(timer);
        setLoading(false);
        launchViewer(payload, false);
        setTimeout(() => { try { peer.destroy(); } catch (_) { } }, 1000);
      });
      conn.on('error', () => { clearTimeout(timer); fail(); });
    });
    peer.on('error', () => { clearTimeout(timer); fail(); });
  }

  // ---------- launch viewer ----------
  function launchViewer(payload, autoShare) {
    activeConfig = { img: payload.i, title: payload.t || '', secret: payload.s || '', mode: payload.m || 'hold' };
    unlockProgress = 0; isUnlocked = false; isHolding = false; rubDistance = 0;
    secretProgressBar.style.width = '0%';
    viewSecretBtn.style.display = 'none';
    secretModal.classList.remove('open');
    codeBtn.style.display = hostPeer ? 'inline-block' : 'none';
    codeBtn.textContent = 'Code: ' + currentCode;

    if (activeConfig.title) {
      portraitTitleBadge.textContent = activeConfig.title;
      portraitTitleBadge.style.display = 'inline-block';
    } else portraitTitleBadge.style.display = 'none';

    if (activeConfig.secret) {
      secretHud.classList.add('visible');
      secretHintText.textContent = activeConfig.mode === 'rub'
        ? 'Sweep across the silk curtain to reveal hidden note'
        : 'Press & hold anywhere to unlock hidden note';
    } else secretHud.classList.remove('visible');

    const im = new Image();
    im.onload = () => {
      img = im;
      setupScreen.classList.add('hidden');
      viewerScreen.classList.add('active');
      resize();
      build();
      if (autoShare) shareLink();
    };
    im.src = activeConfig.img;
  }

  async function shareLink() {
    const url = location.href;
    if (navigator.share && /Mobi|Android|iPhone|iPad/i.test(navigator.userAgent)) {
      try {
        await navigator.share({ title: activeConfig.title || 'Pixel Portrait', text: 'Touch & sweep this interactive silk pixel portrait', url });
        return;
      } catch (_) { }
    }
    try {
      await navigator.clipboard.writeText(url);
      showToast('Link copied. Keep this tab open');
    } catch (_) {
      const tmp = document.createElement('input');
      tmp.value = url; document.body.appendChild(tmp); tmp.select();
      document.execCommand('copy'); document.body.removeChild(tmp);
      showToast('Link copied. Keep this tab open');
    }
  }

  // ---------- canvas & simulation ----------
  function resize() {
    canvas.width = innerWidth * devicePixelRatio;
    canvas.height = innerHeight * devicePixelRatio;
    ctx.setTransform(devicePixelRatio, 0, 0, devicePixelRatio, 0, 0);
  }
  addEventListener('resize', () => {
    if (!viewerScreen.classList.contains('active')) return;
    resize();
    if (img) build();
  });

  function build() {
    const W = innerWidth, H = innerHeight;
    const s = Math.min(W / img.width, H / img.height) * .9;
    const w = Math.floor(img.width * s), h = Math.floor(img.height * s);
    const ox = Math.floor((W - w) / 2), oy = Math.floor((H - h) / 2);
    const off = document.createElement('canvas');
    off.width = w; off.height = h;
    const o = off.getContext('2d', { willReadFrequently: true });
    o.imageSmoothingQuality = 'high';
    o.drawImage(img, 0, 0, w, h);
    const d = o.getImageData(0, 0, w, h).data;
    const step = (w * h > 420000) ? 3 : CELL;

    particles = [];
    for (let y = 0; y < h; y += step) {
      const ny = y / (h || 1);
      const drape = .18 + .82 * Math.pow(ny, .72);
      for (let x = 0; x < w; x += step) {
        const i = (y * w + x) * 4;
        if (d[i + 3] < 50) continue;
        let g = .299 * d[i] + .587 * d[i + 1] + .114 * d[i + 2];
        g = Math.max(0, Math.min(255, (g - 128) * CONTRAST + 128));
        if (g < THRESHOLD) continue;
        const hx = ox + x, hy = oy + y;
        particles.push({
          hx, hy, x: hx, y: hy, vx: 0, vy: 0, g, b: g, drape, nx: x / (w || 1), ny,
          baseSize: step, size: step, wob: Math.random() * 6.28, sx: 0, sy: 0, delay: 0, alpha: 0, done: false
        });
      }
    }
    intro();
  }

  function intro() {
    t0 = performance.now();
    let minY = Infinity, maxY = -Infinity;
    for (const p of particles) { if (p.hy < minY) minY = p.hy; if (p.hy > maxY) maxY = p.hy; }
    const range = (maxY - minY) || 1;
    for (const p of particles) {
      p.sx = p.hx + (Math.random() - .5) * 24;
      p.sy = -60 - Math.random() * innerHeight * .5;
      p.x = p.sx; p.y = p.sy; p.vx = 0; p.vy = 0; p.alpha = 0; p.done = false; p.size = p.baseSize;
      p.delay = ((p.hy - minY) / range) * SPREAD_MS + Math.random() * 500;
    }
  }

  function triggerSecretUnlock() {
    if (isUnlocked) return;
    isUnlocked = true; unlockProgress = 1;
    secretProgressBar.style.width = '100%';
    secretHud.classList.remove('visible');
    viewSecretBtn.style.display = 'inline-block';
    for (const p of particles) {
      const dx = p.hx - mouse.sx, dy = p.hy - mouse.sy;
      const dist = Math.hypot(dx, dy) + 1;
      const push = Math.min(28, 1800 / dist) * p.drape;
      p.vx += (dx / dist) * push;
      p.vy += (dy / dist) * push * .6;
    }
    modalTitle.textContent = activeConfig.title || 'Secret Message';
    modalBody.textContent = activeConfig.secret;
    setTimeout(() => secretModal.classList.add('open'), 260);
  }

  function update() {
    frame++;
    const now = performance.now() - t0;
    if (mouse.sx < -999 && mouse.x > -999) { mouse.sx = mouse.prevSx = mouse.x; mouse.sy = mouse.prevSy = mouse.y; }
    mouse.prevSx = mouse.sx; mouse.prevSy = mouse.sy;
    mouse.sx += (mouse.x - mouse.sx) * .48;
    mouse.sy += (mouse.y - mouse.sy) * .48;
    const instVx = mouse.sx - mouse.prevSx, instVy = mouse.sy - mouse.prevSy;
    mouse.vx = mouse.vx * .65 + instVx * .35;
    mouse.vy = mouse.vy * .65 + instVy * .35;
    mouse.power += ((mouse.active ? 1 : 0) - mouse.power) * .28;

    if (activeConfig.secret && !isUnlocked) {
      if (activeConfig.mode === 'hold') {
        unlockProgress = isHolding ? Math.min(1, unlockProgress + .011) : Math.max(0, unlockProgress - .02);
      } else if (mouse.active) {
        const speed = Math.hypot(instVx, instVy);
        if (speed > 1.5 && speed < 140) { rubDistance += speed; unlockProgress = Math.min(1, rubDistance / 1650); }
      }
      secretProgressBar.style.width = (unlockProgress * 100).toFixed(1) + '%';
      if (unlockProgress >= 1) triggerSecretUnlock();
    }

    const speedMag = Math.hypot(mouse.vx, mouse.vy);
    for (const p of particles) {
      if (!p.done) {
        const t = Math.min(1, Math.max(0, (now - p.delay) / FALL_MS));
        if (t <= 0) { p.alpha = 0; continue; }
        const e = easeOutQuart(t);
        p.x = p.sx + (p.hx - p.sx) * e;
        p.y = p.sy + (p.hy - p.sy) * e;
        p.alpha = Math.min(1, t * 3);
        if (t >= 1) { p.done = true; p.x = p.hx; p.y = p.hy; p.vx = p.vy = 0; p.alpha = 1; }
        continue;
      }
      const breeze = Math.sin(frame * .028 + p.nx * 5 + p.ny * 2.2) * .6 * p.drape;
      let tx = p.hx + breeze;
      let ty = p.hy + Math.cos(frame * .022 + p.wob) * .25 * p.drape;
      let size = p.baseSize, bright = p.g;
      const dx = p.hx - mouse.sx, dy = p.hy - mouse.sy;
      const dist = Math.hypot(dx, dy);

      if (dist < RADIUS && mouse.power > .005) {
        const u = 1 - dist / RADIUS;
        const falloff = u * u * (3 - 2 * u) * mouse.power;
        const df = p.drape;
        if (isHolding && activeConfig.secret && !isUnlocked && activeConfig.mode === 'hold') {
          const pull = (.35 + unlockProgress * .45) * falloff;
          tx -= dx * pull; ty -= dy * pull;
          size = p.baseSize * (1 + .55 * falloff);
          bright = Math.min(255, p.g * (1 + .5 * falloff));
        } else {
          const dragX = mouse.vx * 1.45 * falloff * df;
          const dragY = mouse.vy * .85 * falloff * df;
          const partPush = 16 * falloff * df;
          const inv = 1 / (dist + 18);
          const wave = Math.sin(dx * .085 - frame * .24) * (5.5 + speedMag * .22) * falloff * df;
          tx += dragX + dx * inv * partPush + wave;
          ty += dragY + dy * inv * partPush * .45 - Math.abs(wave) * .42;
          const foldSlope = Math.cos(dx * .085 - frame * .24);
          bright = Math.max(12, Math.min(255, p.g * (1 + (foldSlope * .34 + .14) * falloff)));
          size = p.baseSize * (1 + Math.max(0, foldSlope) * .42 * falloff);
        }
      }
      p.vx = (p.vx + (tx - p.x) * STIFFNESS) * DAMPING;
      p.vy = (p.vy + (ty - p.y) * STIFFNESS) * DAMPING;
      p.x += p.vx; p.y += p.vy;
      p.size += (size - p.size) * .32;
      p.b = bright;
    }
  }

  function draw() {
    ctx.globalAlpha = 1;
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, innerWidth, innerHeight);
    for (let pass = 0; pass < 2; pass++) {
      for (const p of particles) {
        if (p.alpha <= 0) continue;
        const big = p.size > p.baseSize * 1.22;
        if ((pass === 0) === big) continue;
        const c = p.b | 0, s = p.size;
        ctx.globalAlpha = p.alpha;
        ctx.fillStyle = `rgb(${c},${c},${c})`;
        ctx.fillRect(p.x - (s - p.baseSize) / 2, p.y - (s - p.baseSize) / 2, s - .35, s - .35);
      }
    }
    ctx.globalAlpha = 1;
  }

  function loop() {
    if (viewerScreen.classList.contains('active')) { update(); draw(); }
    requestAnimationFrame(loop);
  }

  // ---------- pointer ----------
  function setPos(x, y) {
    mouse.x = x; mouse.y = y; mouse.active = true;
    if (mouse.sx < -999) { mouse.sx = mouse.prevSx = x; mouse.sy = mouse.prevSy = y; }
  }
  canvas.addEventListener('pointerdown', e => { setPos(e.clientX, e.clientY); isHolding = true; });
  addEventListener('pointermove', e => { if (viewerScreen.classList.contains('active')) setPos(e.clientX, e.clientY); });
  addEventListener('pointerup', () => { isHolding = false; if (navigator.maxTouchPoints > 0) mouse.active = false; });
  addEventListener('pointercancel', () => { isHolding = false; mouse.active = false; });
  document.addEventListener('mouseleave', () => { isHolding = false; mouse.active = false; });

  // ---------- controls ----------
  $('replay-btn').addEventListener('click', () => { if (particles.length) intro(); });
  $('share-btn').addEventListener('click', shareLink);
  viewSecretBtn.addEventListener('click', () => {
    modalTitle.textContent = activeConfig.title || 'Secret Message';
    modalBody.textContent = activeConfig.secret;
    secretModal.classList.add('open');
  });
  $('modal-close-btn').addEventListener('click', () => secretModal.classList.remove('open'));
  secretModal.addEventListener('click', e => { if (e.target === secretModal) secretModal.classList.remove('open'); });
  $('new-btn').addEventListener('click', () => {
    stopHosting();
    viewerScreen.classList.remove('active');
    setupScreen.classList.remove('hidden');
    history.replaceState(null, '', location.pathname + location.search);
  });

  codeBtn.addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(currentCode); showToast('Code copied'); }
    catch (_) { showToast('Code: ' + currentCode); }
  });
  codeInput.addEventListener('input', () => { codeInput.value = cleanCode(codeInput.value); });
  function joinFromInput() {
    const c = cleanCode(codeInput.value);
    if (c.length < 6) { showToast('Enter the 6-character code'); return; }
    joinPeer(c);
  }
  joinBtn.addEventListener('click', joinFromInput);
  codeInput.addEventListener('keydown', e => { if (e.key === 'Enter') joinFromInput(); });

  // ---------- init ----------
  const hash = location.hash;
  if (hash.startsWith('#code=')) {
    const c = cleanCode(hash.slice(6));
    codeInput.value = c;
    if (c.length === 6) joinPeer(c);
  }
  loop();
})();
