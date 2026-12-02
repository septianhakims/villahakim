/* =========================================================
   Villa Hakim — scroll-scrubbed video storytelling
   Video hanya bergerak saat di-scroll (maju & mundur).
   Urutan: kabut -> fajar (drone mendekat) -> interior
           -> kamar -> outdoor -> senja (drone menjauh)

   Cara kerja: video sumber cuma punya 1 keyframe, jadi seek
   langsung (currentTime) patah-patah. Semua frame di-decode di
   background (WebCodecs) ke memori sebagai JPEG, lalu digambar
   ke <canvas> sesuai posisi scroll. Tanpa layar loading.
   ========================================================= */
(() => {
  const $ = (s, c = document) => c.querySelector(s);
  const $$ = (s, c = document) => [...c.querySelectorAll(s)];
  const clamp = (v, a = 0, b = 1) => Math.min(b, Math.max(a, v));
  const lerp = (a, b, t) => a + (b - a) * t;
  const smooth = t => t * t * (3 - 2 * t);
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;

  const FPS = 24;
  const isMobile = matchMedia('(max-width: 760px), (pointer: coarse)').matches;
  const SOURCES = [
    'assets/videos/01-fog.mp4',
    'assets/videos/02-sunrise.mp4',
    'assets/videos/03-interior.mp4',
    'assets/videos/04-bedroom.mp4',
    'assets/videos/05-outdoor.mp4',
    'assets/videos/06-evening-aerial.mp4',
  ];

  const chapters = $$('.chapter');
  const railItems = $$('#rail li');
  const navLinks = $$('.nav__links a');
  const menuLinks = $$('.menu__list a');
  const hud = $('.hud');
  const hudNo = $('#hudNo'), hudName = $('#hudName'), hudCoord = $('#hudCoord');
  const hudTime = $('#hudTime'), hudBar = $('#hudBar');
  const scrollBar = $('#scrollBar');
  const veil = $('#veil');
  const nav = $('#nav');
  const hero = $('.hero');
  const ghost = $('#ghost');
  const canvas = $('#film');
  const ctx = canvas.getContext('2d', { alpha: false });

  let dirty = true;

  /* ---------- Smooth scroll (Lenis, opsional) ---------- */
  let lenis = null;
  if (window.Lenis && !reduceMotion) {
    lenis = new Lenis({ lerp: 0.09, wheelMultiplier: 0.85, touchMultiplier: 1.4, smoothWheel: true });
    lenis.stop();
  }

  /* ---------- Loader: tunggu semua frame selesai di-decode ---------- */
  const loaderBar = $('#loaderBar'), loaderPct = $('#loaderPct');
  let loaded = false;
  const MIN_LOADER_MS = 2500;   // loader tampil minimal segini
  const MAX_LOADER_MS = 20000;  // pengaman: koneksi lambat tetap bisa masuk
  const loaderStart = performance.now();
  function setProgress() {
    if (loaded) return;
    // progres = frame dari SEMUA video yang sudah selesai di-render
    const total = films.reduce((a, f) => a + f.n, 0);
    const done = films.reduce((a, f) => a + (f.mode === 'video' ? f.n : f.lo.filter(Boolean).length), 0);
    const p = clamp(done / total);
    loaderBar.style.transform = `scaleX(${p.toFixed(3)})`;
    loaderPct.textContent = Math.round(p * 100);
  }
  async function finishLoading() {
    if (loaded) return;
    setProgress();
    loaded = true;
    await wait(Math.max(0, MIN_LOADER_MS - (performance.now() - loaderStart)));
    await Promise.race([document.fonts ? document.fonts.ready : Promise.resolve(), wait(500)]);
    await wait(250);
    measure();
    document.body.classList.remove('is-loading');
    if (lenis) lenis.start();
    // teks hero muncul setelah loader mulai memudar
    setTimeout(() => document.body.classList.add('is-ready'), 350);
  }
  setTimeout(finishLoading, MAX_LOADER_MS);

  /* =========================================================
     1. DECODE FRAME DI BACKGROUND
     ========================================================= */
  // blobs = JPEG resolusi penuh (di-decode saat dibutuhkan)
  // lo    = bitmap kecil 320x180 permanen: cadangan supaya background tidak pernah kosong
  const films = SOURCES.map(src => ({ src, n: 121, blobs: [], lo: [], last: null, mode: 'frames', v: null }));

  // --- Demuxer MP4 minimal (cukup untuk H.264, 1 track video) ---
  function demux(buf) {
    const dv = new DataView(buf);
    const u8 = new Uint8Array(buf);
    const type = o => String.fromCharCode(u8[o], u8[o + 1], u8[o + 2], u8[o + 3]);
    function* boxes(s, e) {
      while (s + 8 <= e) {
        let size = dv.getUint32(s), hdr = 8;
        if (size === 1) { size = Number(dv.getBigUint64(s + 8)); hdr = 16; }
        if (size === 0) size = e - s;
        yield { t: type(s + 4), s: s + hdr, e: s + size };
        s += size;
      }
    }
    const find = (s, e, path) => {
      for (const b of boxes(s, e)) if (b.t === path[0]) return path.length === 1 ? b : find(b.s, b.e, path.slice(1));
      return null;
    };
    const moov = find(0, buf.byteLength, ['moov']);
    for (const trak of boxes(moov.s, moov.e)) {
      if (trak.t !== 'trak') continue;
      const hdlr = find(trak.s, trak.e, ['mdia', 'hdlr']);
      if (type(hdlr.s + 8) !== 'vide') continue;
      const mdhd = find(trak.s, trak.e, ['mdia', 'mdhd']);
      const ts = dv.getUint32(mdhd.s + (u8[mdhd.s] === 1 ? 20 : 12));
      const stbl = find(trak.s, trak.e, ['mdia', 'minf', 'stbl']);
      const box = t => find(stbl.s, stbl.e, [t]);

      // stsd -> avc1 -> avcC
      const stsd = box('stsd');
      const entry = stsd.s + 8;
      const codecType = type(entry + 4);
      const entryEnd = entry + dv.getUint32(entry);
      const avcC = find(entry + 8 + 78, entryEnd, ['avcC']);
      const desc = u8.slice(avcC.s, avcC.e);
      const hex = x => x.toString(16).padStart(2, '0');
      const codec = `${codecType}.${hex(desc[1])}${hex(desc[2])}${hex(desc[3])}`;
      const width = dv.getUint16(entry + 8 + 24), height = dv.getUint16(entry + 8 + 26);

      // ukuran sampel
      const stsz = box('stsz');
      const fixed = dv.getUint32(stsz.s + 4), count = dv.getUint32(stsz.s + 8);
      const sizes = [];
      for (let i = 0; i < count; i++) sizes.push(fixed || dv.getUint32(stsz.s + 12 + i * 4));

      // offset chunk
      let co = box('stco'), big = false;
      if (!co) { co = box('co64'); big = true; }
      const nChunks = dv.getUint32(co.s + 4);
      const chunkOff = [];
      for (let i = 0; i < nChunks; i++) chunkOff.push(big ? Number(dv.getBigUint64(co.s + 8 + i * 8)) : dv.getUint32(co.s + 8 + i * 4));

      // sampel per chunk -> offset tiap sampel
      const stsc = box('stsc');
      const nsc = dv.getUint32(stsc.s + 4);
      const sc = [];
      for (let i = 0; i < nsc; i++) sc.push([dv.getUint32(stsc.s + 8 + i * 12), dv.getUint32(stsc.s + 12 + i * 12)]);
      const offsets = [];
      let si = 0;
      for (let c = 0; c < nChunks; c++) {
        let per = sc[0][1];
        for (const [first, n] of sc) if (c + 1 >= first) per = n;
        let off = chunkOff[c];
        for (let k = 0; k < per && si < count; k++) { offsets.push(off); off += sizes[si++]; }
      }

      // waktu decode (stts) + offset komposisi (ctts)
      const stts = box('stts');
      const dts = [];
      let tcur = 0;
      for (let i = 0, ne = dv.getUint32(stts.s + 4); i < ne; i++) {
        const c = dv.getUint32(stts.s + 8 + i * 8), d = dv.getUint32(stts.s + 12 + i * 8);
        for (let k = 0; k < c; k++) { dts.push(tcur); tcur += d; }
      }
      const cts = new Array(count).fill(0);
      const ctts = box('ctts');
      if (ctts) {
        const ver = u8[ctts.s];
        let k = 0;
        for (let i = 0, ne = dv.getUint32(ctts.s + 4); i < ne; i++) {
          const c = dv.getUint32(ctts.s + 8 + i * 8);
          const o = ver === 1 ? dv.getInt32(ctts.s + 12 + i * 8) : dv.getUint32(ctts.s + 12 + i * 8);
          for (let j = 0; j < c; j++) cts[k++] = o;
        }
      }
      const sync = new Set();
      const stss = box('stss');
      if (stss) for (let i = 0, ne = dv.getUint32(stss.s + 4); i < ne; i++) sync.add(dv.getUint32(stss.s + 8 + i * 4) - 1);

      const samples = sizes.map((size, i) => ({
        data: u8.subarray(offsets[i], offsets[i] + size),
        key: stss ? sync.has(i) : true,
        ts: Math.round((dts[i] + cts[i]) / ts * 1e6),
      }));
      return { codec, desc, width, height, samples };
    }
    throw new Error('no video track');
  }

  // decode satu video -> JPEG blob per frame
  async function decodeFilm(f, onFirst) {
    const buf = await (await fetch(f.src)).arrayBuffer();
    const { codec, desc, width, height, samples } = demux(buf);
    const cfg = { codec, description: desc, codedWidth: width, codedHeight: height };
    const sup = await VideoDecoder.isConfigSupported(cfg).catch(() => ({ supported: false }));
    if (!sup.supported) throw new Error('codec tidak didukung: ' + codec);

    f.n = samples.length;
    const order = samples.map(s => s.ts).sort((a, b) => a - b); // urutan tampil
    const indexOf = new Map(order.map((t, i) => [t, i]));
    // simpan frame di resolusi secukupnya (lebih kecil = decode & encode lebih cepat)
    const outW = innerWidth * Math.min(devicePixelRatio || 1, 1.5) > 1100 ? width : Math.round(width * 0.75);
    const outH = Math.round(outW * height / width);
    const oc = new OffscreenCanvas(outW, outH);
    const oc2 = oc.getContext('2d');
    const jobs = [];
    let err = null;

    const dec = new VideoDecoder({
      output: frame => {
        const idx = indexOf.has(frame.timestamp) ? indexOf.get(frame.timestamp) : Math.round(frame.timestamp / 1e6 * FPS);
        oc2.drawImage(frame, 0, 0, outW, outH);
        jobs.push(oc.convertToBlob({ type: 'image/jpeg', quality: 0.82 }).then(b => {
          f.blobs[idx] = b;
          dirty = true;
        }));
        jobs.push(createImageBitmap(frame, isMobile
            ? { resizeWidth: 224, resizeHeight: 126, resizeQuality: 'medium' }
            : { resizeWidth: 320, resizeHeight: 180, resizeQuality: 'medium' })
          .then(bm => { f.lo[idx] = bm; dirty = true; setProgress(); if (idx === 0 && onFirst) onFirst(); })
          .finally(() => frame.close()));
      },
      error: e => { err = e; },
    });
    dec.configure(cfg);
    for (const s of samples) {
      dec.decode(new EncodedVideoChunk({ type: s.key ? 'key' : 'delta', timestamp: s.ts, data: s.data }));
      if (dec.decodeQueueSize > 12) await new Promise(r => dec.addEventListener('dequeue', r, { once: true }));
    }
    await dec.flush();
    dec.close();
    if (err) throw err;
    await Promise.all(jobs);
  }

  // fallback (browser tanpa WebCodecs / file://): scrub langsung dari elemen video
  function useVideoFallback(f) {
    f.mode = 'video';
    const v = document.createElement('video');
    v.muted = true; v.playsInline = true; v.preload = 'auto'; v.src = f.src;
    f.v = v;
  }

  function showFilm() { canvas.classList.add('is-on'); }

  (async () => {
    await wait(0); // tunggu layout & variabel siap
    if (!('VideoDecoder' in window) || !('OffscreenCanvas' in window)) {
      films.forEach(useVideoFallback);
      showFilm();
      finishLoading();
      return;
    }
    // loader menunggu SEMUA video selesai di-render, mulai dari bab yang sedang dilihat
    const cur = currentChapter();
    const run = async i => {
      try { await decodeFilm(films[i], i === cur ? showFilm : null); }
      catch (e) { console.warn('Decode gagal, pakai mode video:', SOURCES[i], e); useVideoFallback(films[i]); }
      setProgress();
    };
    const queue = films.map((_, i) => i).sort((a, b) => (a - cur + 6) % 6 - (b - cur + 6) % 6);
    const worker = async () => { while (queue.length) await run(queue.shift()); };
    await Promise.all([worker(), worker(), worker()]); // 3 sekaligus
    showFilm();
    finishLoading();
  })();

  /* =========================================================
     2. DECODE CACHE (ImageBitmap, LRU)
     ========================================================= */
  const cache = new Map();
  const decoding = new Set();
  const LIMIT = isMobile ? 60 : 150; // jumlah frame tajam di memori
  const keyOf = (i, idx) => i * 10000 + idx;

  function want(i, idx) {
    const k = keyOf(i, idx);
    const bm = cache.get(k);
    if (bm) { cache.delete(k); cache.set(k, bm); return bm; }
    const blob = films[i].blobs[idx];
    if (blob && !decoding.has(k)) {
      decoding.add(k);
      createImageBitmap(blob).then(b => {
        decoding.delete(k);
        cache.set(k, b);
        dirty = true;
        evict();
      }).catch(() => decoding.delete(k));
    }
    return null;
  }

  function evict() {
    if (cache.size <= LIMIT) return;
    const keep = new Set(films.map(f => f.last));
    for (const [k, b] of cache) {
      if (cache.size <= LIMIT) break;
      if (keep.has(b)) continue;
      cache.delete(k);
      b.close && b.close();
    }
  }

  function prefetch(i, pos, dir) {
    const f = films[i];
    if (f.mode !== 'frames') return;
    const base = Math.round(pos);
    const far = isMobile ? 16 : 30, near = isMobile ? 5 : 8;
    const ahead = dir >= 0 ? far : near, behind = dir >= 0 ? near : far;
    for (let d = 0; d <= Math.max(ahead, behind); d++) { // yang terdekat dulu
      if (d <= ahead && base + d < f.n) want(i, base + d);
      if (d && d <= behind && base - d >= 0) want(i, base - d);
    }
  }

  /* =========================================================
     3. RENDER CANVAS
     ========================================================= */
  let cw = 0, ch = 0, dx = 0, dy = 0, dw = 0, dh = 0;
  function sizeCanvas() {
    // ukuran CSS canvas (100lvh: tidak ikut berubah saat address bar HP muncul/hilang)
    const w = canvas.clientWidth || innerWidth, h = canvas.clientHeight || innerHeight;
    // sumber 720p: cukup ~2 juta piksel; layar HP boleh pakai DPR sampai 2 biar tajam
    const scale = Math.min(devicePixelRatio || 1, 2, Math.sqrt(2.2e6 / (w * h)));
    const nw = Math.round(w * Math.max(1, scale)), nh = Math.round(h * Math.max(1, scale));
    if (nw === cw && nh === ch) return;
    cw = nw; ch = nh;
    canvas.width = cw; canvas.height = ch;
    const sr = 16 / 9, cr = cw / ch; // object-fit: cover
    if (cr > sr) { dw = cw; dh = cw / sr; } else { dh = ch; dw = ch * sr; }
    dx = (cw - dw) / 2; dy = (ch - dh) / 2;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    dirty = true;
  }

  function drawFilm(i, pos, alpha) {
    const f = films[i];
    if (alpha <= 0.001) return;
    pos = clamp(pos, 0, f.n - 1);

    if (f.mode === 'video') {
      const v = f.v, t = pos / FPS;
      if (!v.seeking && Math.abs(v.currentTime - t) > 0.5 / FPS) v.currentTime = t;
      if (v.readyState >= 2) { ctx.globalAlpha = alpha; ctx.drawImage(v, dx, dy, dw, dh); }
      return;
    }

    const a = Math.round(pos);
    // 1) resolusi penuh: frame persis / tetangga terdekat
    let A = want(i, a) || cache.get(keyOf(i, a - 1)) || cache.get(keyOf(i, a + 1)) || null;
    // 2) cadangan resolusi kecil frame persis (gerak tetap nyambung)
    if (!A) A = f.lo[a] || null;
    // 3) apa pun yang terakhir tampil
    if (!A) A = f.last;
    if (!A) return;
    f.last = A;
    ctx.globalAlpha = alpha;
    ctx.drawImage(A, dx, dy, dw, dh);
  }
  // apakah bab i sudah punya gambar untuk ditampilkan?
  function hasImage(i, pos) {
    const f = films[i];
    if (f.mode === 'video') return !!f.v && f.v.readyState >= 2;
    return !!(f.lo[Math.round(clamp(pos, 0, f.n - 1))] || f.last);
  }

  /* =========================================================
     4. PEMETAAN SCROLL -> FRAME
     ========================================================= */
  let tops = [], heights = [], vh = innerHeight, maxScroll = 1, docH = 1;
  let Z = 0; // setengah lebar zona transisi antar bab
  function measure() {
    vh = innerHeight;
    tops = chapters.map(c => c.offsetTop);
    heights = chapters.map(c => c.offsetHeight);
    docH = document.documentElement.scrollHeight;
    maxScroll = Math.max(1, docH - vh);
    Z = vh * 0.45;
    sizeCanvas();
  }
  let lastW = innerWidth, lastH = innerHeight;
  addEventListener('resize', () => {
    // di HP, address bar muncul/hilang mengubah tinggi sedikit: jangan hitung ulang semuanya
    if (innerWidth === lastW && Math.abs(innerHeight - lastH) < 160) return;
    lastW = innerWidth; lastH = innerHeight;
    measure();
  });
  addEventListener('load', measure);
  measure();

  function currentChapter() {
    const mid = scrollY + vh * 0.5;
    let idx = 0;
    for (let i = 0; i < tops.length; i++) if (tops[i] <= mid) idx = i;
    return idx;
  }

  // posisi frame video i untuk titik tengah layar c
  function framePos(i, c) {
    const last = chapters.length - 1;
    const start = i === 0 ? vh * 0.5 : tops[i] - Z;
    const end = i === last ? docH - vh * 0.5 : tops[i] + heights[i] + Z;
    return clamp((c - start) / (end - start)) * (films[i].n - 1);
  }
  // seberapa jauh transisi masuk ke bab i (0..1)
  const fadeIn = (i, c) => i === 0 ? 1 : smooth(clamp((c - (tops[i] - Z)) / (2 * Z)));

  /* =========================================================
     5. LOOP UTAMA
     ========================================================= */
  let cs = scrollY + innerHeight * 0.5;
  let lastC = cs;
  let active = -1;
  let lastHud = '';
  let lastSig = '';
  let lastT = performance.now();

  /* Playhead: tiap video mengejar target dari scroll dengan pegas halus.
     Kecepatan minimum = kecepatan asli video, jadi scroll pelan tetap
     terlihat seperti video diputar, bukan slideshow. */
  const ph = films.map(() => null);
  function chase(i, T, dt) {
    if (ph[i] === null || reduceMotion) return (ph[i] = T);
    const d = T - ph[i], ad = Math.abs(d);
    const minStep = FPS * dt / 1000;
    const k = 1 - Math.exp(-dt / 110); // pegas, tidak tergantung refresh rate
    if (ad <= minStep) ph[i] = T;
    else ph[i] += Math.sign(d) * Math.max(ad * k, minStep);
    return ph[i];
  }

  function frame(t) {
    if (lenis) lenis.raf(t);
    const dt = Math.min(50, t - lastT); lastT = t;
    const y = lenis ? lenis.animatedScroll : scrollY;
    const target = y + vh * 0.5;
    cs = (lenis || reduceMotion) ? target : lerp(cs, target, 1 - Math.exp(-dt / 90));
    if (Math.abs(cs - target) < 0.05) cs = target;
    const dir = Math.sign(cs - lastC) || 1;
    lastC = cs;
    if (films.some(f => f.mode === 'video')) dirty = true;

    // bab dasar & bab berikutnya yang sedang fade-in
    let base = 0;
    for (let i = 1; i < chapters.length; i++) if (fadeIn(i, cs) >= 1) base = i;
    const next = base + 1 < chapters.length ? base + 1 : -1;
    const x = next > -1 ? fadeIn(next, cs) : 0;

    const pBase = chase(base, framePos(base, cs), dt);
    prefetch(base, pBase, dir);
    let pNext = 0;
    if (next > -1 && x > 0) { pNext = chase(next, framePos(next, cs), dt); prefetch(next, pNext, dir); }
    else if (next > -1) { ph[next] = null; prefetch(next, 0, 1); }
    for (let i = 0; i < ph.length; i++) if (i !== base && i !== next) ph[i] = null;

    const sig = `${base}:${Math.round(pBase)}:${next}:${Math.round(pNext)}:${x.toFixed(3)}`;
    if (sig !== lastSig) { dirty = true; lastSig = sig; }

    // gambar ulang hanya kalau ada gambar -> canvas tidak pernah jadi hitam/kosong
    if (dirty) {
      const okBase = hasImage(base, pBase);
      const okNext = x > 0 && hasImage(next, pNext);
      if (okBase || okNext) {
        ctx.globalAlpha = 1;
        if (okBase) drawFilm(base, pBase, 1);
        if (okNext) drawFilm(next, pNext, okBase ? x : 1);
        ctx.globalAlpha = 1;
        dirty = false;
      }
    }

    // efek transisi ikut scroll: kabut tipis (tanpa bar hitam)
    const bell = reduceMotion ? 0 : 4 * x * (1 - x);
    const vo = (bell * 0.35).toFixed(3);
    if (veil.style.opacity !== vo) veil.style.opacity = vo;

    // bab aktif (HUD, rail, navbar)
    const act = x >= 0.5 ? next : base;
    activate(act);

    const pos = act === base ? pBase : pNext;
    const secs = pos / FPS;
    const tc = `${String(Math.floor(secs / 60)).padStart(2, '0')}:${String(Math.floor(secs % 60)).padStart(2, '0')}:${String(Math.floor(pos % FPS)).padStart(2, '0')}`;
    if (tc !== lastHud) {
      hudTime.textContent = tc;
      hudBar.style.transform = `scaleX(${(pos / (films[act].n - 1)).toFixed(4)})`;
      lastHud = tc;
    }

    // hero memudar saat mulai scroll
    if (hero && y < vh * 1.2) {
      const hp = clamp(y / (vh * 0.9));
      hero.style.opacity = (1 - hp * 1.2).toFixed(3);
      hero.style.transform = `translate3d(0, ${(hp * -60).toFixed(1)}px, 0)`;
    }
    scrollBar.style.transform = `scaleX(${clamp(y / maxScroll).toFixed(4)})`;
    nav.classList.toggle('is-scrolled', y > 40);

    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);

  /* ---------- HUD / rail saat ganti bab ---------- */
  function activate(i) {
    if (i === active) return;
    const prev = active;
    active = i;
    const c = chapters[i];
    const setHud = () => {
      hudNo.textContent = String(i + 1).padStart(2, '0');
      hudName.textContent = c.dataset.name;
      hudCoord.textContent = c.dataset.coord;
    };
    if (prev > -1) {
      hud.classList.remove('is-swapping'); void hud.offsetWidth; hud.classList.add('is-swapping');
      setTimeout(setHud, 320);
    } else setHud();
    railItems.forEach((li, n) => {
      li.classList.toggle('is-active', n === i);
      li.classList.toggle('is-done', n < i);
    });
    navLinks.forEach(a => a.classList.toggle('is-active', +a.dataset.goto === i));
    menuLinks.forEach(a => a.classList.toggle('is-active', +a.dataset.goto === i));
  }

  /* ---------- Reveal teks ---------- */
  const io = new IntersectionObserver(entries => {
    entries.forEach(e => {
      if (e.isIntersecting) {
        e.target.classList.add('is-in');
        $$('[data-count]', e.target).forEach(countUp);
      } else e.target.classList.remove('is-in');
    });
  }, { threshold: 0.2, rootMargin: '0px 0px -8% 0px' });
  $$('.reveal').forEach(el => { if (!el.closest('.hero')) io.observe(el); });

  function countUp(el) {
    const end = +el.dataset.count;
    const fmt = new Intl.NumberFormat('id-ID');
    if (reduceMotion) { el.textContent = fmt.format(end); return; }
    const t0 = performance.now();
    const from = end * 0.6; // mulai dari 60%, bukan dari 0
    const step = now => {
      const k = clamp((now - t0) / 650);
      el.textContent = fmt.format(Math.round(from + (end - from) * (1 - Math.pow(1 - k, 3))));
      if (k < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }

  /* ---------- Navigasi: langsung ke teks bab yang dituju ---------- */
  // tujuan tiap tombol = panel teks utama bab itu (bukan awal video)
  function targetTop(i, fromCta) {
    if (i === 0) return 0;
    const el = (i === 5 && fromCta) ? $('#booking') : $('.panel, .farewell', chapters[i]);
    // pakai offsetTop (abaikan translateY animasi reveal)
    let top = 0, n = el;
    while (n) { top += n.offsetTop; n = n.offsetParent; }
    return Math.max(0, top + el.offsetHeight / 2 - vh / 2);
  }

  let jumping = false;
  async function goTo(i, fromCta) {
    if (jumping) return;
    const top = Math.min(maxScroll, targetTop(i, fromCta));
    const far = Math.abs(top - scrollY) > vh * 1.6;

    if (!far || reduceMotion) {
      if (lenis) lenis.scrollTo(top, { duration: 1.4 });
      else scrollTo({ top, behavior: reduceMotion ? 'auto' : 'smooth' });
      return;
    }
    // jauh: crossfade gambar lama -> gambar tujuan (tanpa melewati video lain)
    jumping = true;
    ghost.width = cw; ghost.height = ch;
    ghost.getContext('2d').drawImage(canvas, 0, 0); // bekukan gambar sekarang
    ghost.classList.toggle('is-fading', false);
    ghost.style.opacity = '1';
    if (lenis) lenis.scrollTo(top, { immediate: true, force: true });
    else scrollTo(0, top);
    cs = lastC = top + vh * 0.5;
    ph.fill(null);
    dirty = true;
    await wait(120); // beri waktu frame tujuan ter-decode
    requestAnimationFrame(() => {
      ghost.classList.toggle('is-fading', true);
      ghost.style.opacity = '0';
    });
    await wait(1050);
    ghost.classList.toggle('is-fading', false);
    jumping = false;
  }

  /* ---------- Menu mobile ---------- */
  const burger = $('#burger'), menu = $('#menu');
  function setMenu(open) {
    document.body.classList.toggle('menu-open', open);
    burger.setAttribute('aria-expanded', open);
    burger.setAttribute('aria-label', open ? 'Tutup menu' : 'Buka menu');
    menu.setAttribute('aria-hidden', !open);
    if (lenis) open ? lenis.stop() : lenis.start();
  }
  burger.addEventListener('click', () => setMenu(!document.body.classList.contains('menu-open')));
  addEventListener('keydown', e => { if (e.key === 'Escape') setMenu(false); });

  $$('[data-goto]').forEach(el => {
    el.addEventListener('click', ev => {
      ev.preventDefault();
      const fromMenu = !!el.closest('.menu');
      if (fromMenu) setMenu(false);
      // dari menu: tunggu overlay mulai menutup supaya transisi enak
      setTimeout(() => goTo(+el.dataset.goto, !!el.closest('.nav, .hero, .menu')), fromMenu ? 250 : 0);
    });
  });

  /* ---------- Form reservasi (demo, tanpa backend) ---------- */
  const form = $('#bookingForm');
  const note = $('#bookingNote');
  const today = new Date().toISOString().slice(0, 10);
  form.checkin.min = today;
  form.checkout.min = today;
  form.checkin.addEventListener('change', () => { form.checkout.min = form.checkin.value || today; });

  form.addEventListener('submit', ev => {
    ev.preventDefault();
    let ok = true;
    $$('input[required]', form).forEach(inp => {
      const bad = !inp.value.trim();
      inp.classList.toggle('is-invalid', bad);
      if (bad) ok = false;
    });
    if (!ok) { note.textContent = 'Lengkapi data yang ditandai, ya.'; return; }
    if (form.checkout.value <= form.checkin.value) {
      form.checkout.classList.add('is-invalid');
      note.textContent = 'Tanggal check-out harus setelah check-in.';
      return;
    }
    const nights = Math.round((new Date(form.checkout.value) - new Date(form.checkin.value)) / 864e5);
    note.textContent = `Terima kasih, ${form.name.value.split(' ')[0]}. Permintaan ${nights} malam untuk ${form.guests.value} sudah kami terima — tim kami akan menghubungi via WhatsApp.`;
    // TODO: kirim ke backend / WhatsApp API di sini.
    form.reset();
  });
})();
