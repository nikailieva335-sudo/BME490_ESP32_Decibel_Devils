(function () {
  'use strict';

  const { SERVICE_UUID, AUDIO_UUID, ERROR_UUID, aWeightedDBFS, peakNormalized, PacketAssembler, PitchTracker, autocorrelationPitch } = DSP;
  const { LevelMonitor, AahExercise, PitchExercise, CountExercise, ReadExercise, PASSAGES } = Logic;

  const EXERCISES = {
    aah: { title: 'Long "Ahh"', subtitle: 'Hold a strong "Ahh"', icon: '😮', color: '#c62828', tint: '#ffebee' },
    pitch: { title: 'Pitch Glides', subtitle: 'Slide from low to high', icon: '🎵', color: '#7b1fa2', tint: '#f3e5f5' },
    count: { title: 'Counting', subtitle: 'Count from 1 to 10', icon: '🔢', color: '#ef6c00', tint: '#fff3e0' },
    read: { title: 'Reading', subtitle: 'Read a short story out loud', icon: '📖', color: '#2e7d32', tint: '#e8f5e9' },
  };
  const ROLES = {
    patient: "I have Parkinson's",
    caregiver: "I'm a Caregiver",
    slp: "I'm a Speech-Language Pathologist",
  };
  const TIMES = [1, 2, 3, 4, 5, 6, 7];
  const MINUTES = [5, 10, 15, 20, 30, 45, 60];
  const LOUDNESS = [55, 60, 65, 70, 75, 80, 85, 90];
  const HOLDS = [3, 5, 8, 10, 15];
  const ERR_AUDIO_READ = 1;
  const DEFAULT_PLAN = {
    timesPerWeek: 5,
    minutesPerDay: 15,
    targetDB: 70,
    holdSeconds: 5,
    enabled: { aah: true, pitch: true, count: true, read: true },
  };

  const app = document.getElementById('app');
  const store = {
    get(key, fallback) {
      try {
        const v = localStorage.getItem(key);
        return v === null ? fallback : JSON.parse(v);
      } catch (err) {
        return fallback;
      }
    },
    set(key, value) {
      localStorage.setItem(key, JSON.stringify(value));
    },
  };

  const state = {
    role: null,
    code: null,
    plan: null,
    screen: 'role',
    exId: 'aah',
    doneEx: null,
    source: 'esp',
    showDiag: false,
    trim: store.get('dbdevils.trim', 0),
    status: '',
    notice: '',
    noiseMsg: null,
  };
  let mic = null;

  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const nowSec = () => performance.now() / 1000;
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const newCode = () => String(Math.floor(100000 + Math.random() * 900000));
  const fmtCode = (c) => c.slice(0, 3) + ' ' + c.slice(3);
  const todayKey = () => {
    const d = new Date();
    return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-');
  };
  const homeScreen = () => (state.role === 'slp' ? 'slp' : 'home');

  function withTimeout(promise, ms, message) {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(message)), ms);
      promise.then(
        (v) => { clearTimeout(t); resolve(v); },
        (e) => { clearTimeout(t); reject(e); }
      );
    });
  }

  function friendly(err) {
    if (err && err.name === 'NotFoundError') return 'No ESP32 was chosen. Make sure MicDB is powered on and try again.';
    if (err && err.name === 'NotAllowedError') return 'Permission was blocked. Allow Bluetooth or the microphone for this site, then try again.';
    return (err && err.message) || String(err);
  }

  function setStatus(msg, isErr) {
    state.status = msg;
    const el = document.getElementById('status');
    if (el) {
      el.textContent = msg;
      el.style.color = isErr ? 'var(--red)' : '';
    }
  }

  // ---------- Storage: plans, logs, codes ----------

  function loadPlan(code) {
    const saved = store.get('dbdevils.plan.' + code, {});
    return { ...DEFAULT_PLAN, ...saved, enabled: { ...DEFAULT_PLAN.enabled, ...(saved.enabled || {}) } };
  }

  function loadCode(code) {
    state.code = code;
    state.plan = loadPlan(code);
  }

  const logKey = () => 'dbdevils.log.' + state.code;
  const readLog = () => store.get(logKey(), []);

  function addLog(exId) {
    const log = readLog();
    log.push({ date: todayKey(), ex: exId });
    store.set(logKey(), log);
  }

  function daysThisWeek() {
    const cutoff = Date.now() - 7 * 86400000;
    const days = new Set(readLog().filter((e) => new Date(e.date + 'T00:00:00').getTime() >= cutoff).map((e) => e.date));
    return days.size;
  }

  // ---------- Mic session ----------

  function createMic(source) {
    return {
      source,
      stage: 'idle',
      monitor: new LevelMonitor({ target: state.plan ? state.plan.targetDB : 70, trim: state.trim }),
      tracker: new PitchTracker(),
      assembler: new PacketAssembler(),
      device: null,
      micName: '',
      stream: null,
      audioCtx: null,
      timer: null,
      timers: [],
      exercise: null,
      result: null,
      lastNow: 0,
      lastPacket: 0,
      lastReading: null,
      lost: false,
      tulipKey: null,
      sunKey: null,
      dotsKey: null,
    };
  }

  function stopMic() {
    const m = mic;
    if (!m) return;
    mic = null;
    m.timers.forEach((t) => { clearTimeout(t); clearInterval(t); });
    if (m.timer) clearInterval(m.timer);
    if (m.device) {
      m.device.removeEventListener('gattserverdisconnected', onESPDisconnected);
      if (m.device.gatt && m.device.gatt.connected) m.device.gatt.disconnect();
    }
    if (m.stream) m.stream.getTracks().forEach((t) => t.stop());
    if (m.audioCtx) m.audioCtx.close();
    hideLost();
  }

  function applyErrorBits(view) {
    if (!mic || !view || view.byteLength < 4) return;
    const bits = view.getUint32(0, true);
    mic.monitor.boardMessage = bits & ERR_AUDIO_READ ? 'audio read error on the board. Check the wiring.' : null;
  }

  function onErrorPacket(e) {
    applyErrorBits(e.target.value);
  }

  function onAudioPacket(e) {
    if (!mic || mic.source !== 'esp') return;
    const frames = mic.assembler.push(e.target.value);
    for (const f of frames) {
      const pitchHz = mic.tracker.process(f.samples);
      ingestFrame(aWeightedDBFS(f.samples), peakNormalized(f.samples), pitchHz, nowSec());
    }
  }

  async function attachESP(device) {
    const server = await withTimeout(device.gatt.connect(), 15000, 'Timed out connecting to MicDB. Make sure the ESP32 is on and close by.');
    const service = await server.getPrimaryService(SERVICE_UUID);
    const audio = await service.getCharacteristic(AUDIO_UUID);
    const errors = await service.getCharacteristic(ERROR_UUID);
    audio.addEventListener('characteristicvaluechanged', onAudioPacket);
    errors.addEventListener('characteristicvaluechanged', onErrorPacket);
    await audio.startNotifications();
    await errors.startNotifications();
    applyErrorBits(await errors.readValue());
    if (mic) {
      mic.assembler = new PacketAssembler();
      mic.micName = device.name || 'MicDB';
    }
  }

  async function connectESP() {
    if (!navigator.bluetooth) {
      throw new Error('Web Bluetooth is not available in this browser. Open this page in Chrome or Edge on this laptop.');
    }
    if (!mic.device) {
      mic.device = await navigator.bluetooth.requestDevice({
        filters: [{ services: [SERVICE_UUID] }],
        optionalServices: [SERVICE_UUID],
      });
      mic.device.addEventListener('gattserverdisconnected', onESPDisconnected);
    }
    await attachESP(mic.device);
  }

  async function startLaptop() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error('This browser cannot open a microphone here.');
    }
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    });
    const audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    await audioCtx.resume();
    const src = audioCtx.createMediaStreamSource(stream);
    const hp = audioCtx.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.value = 100;
    const lp = audioCtx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = Math.min(3400, audioCtx.sampleRate * 0.42);
    const analyser = audioCtx.createAnalyser();
    analyser.fftSize = 2048;
    src.connect(hp);
    hp.connect(lp);
    lp.connect(analyser);

    if (!mic) { stream.getTracks().forEach((t) => t.stop()); audioCtx.close(); return; }
    mic.stream = stream;
    mic.audioCtx = audioCtx;
    mic.micName = "This laptop's microphone";

    const buf = new Float32Array(analyser.fftSize);
    mic.timer = setInterval(() => {
      if (!mic) return;
      analyser.getFloatTimeDomainData(buf);
      let sum = 0;
      let peak = 0;
      for (let i = 0; i < buf.length; i++) {
        const v = buf[i];
        sum += v * v;
        const a = Math.abs(v);
        if (a > peak) peak = a;
      }
      const rms = Math.max(Math.sqrt(sum / buf.length), 1e-6);
      const dbfs = 20 * Math.log10(rms) + 3.01;
      ingestFrame(dbfs, peak, autocorrelationPitch(buf, audioCtx.sampleRate), nowSec());
    }, 30);
  }

  function ingestFrame(dbfs, peak, pitchHz, now) {
    const m = mic;
    if (!m) return;
    m.lastPacket = now;
    m.lastReading = { dbfs, peak, pitchHz };
    const mon = m.monitor;
    mon.ingest({ dbfs, peak, now });
    if (now - mon.lastCheck >= 0.5) mon.backgroundCheck(now);

    if (m.stage === 'exercise' && m.exercise && !m.lost) {
      const dt = m.lastNow ? clamp(now - m.lastNow, 0, 0.25) : 0;
      m.lastNow = now;
      const th = mon.thresholds();
      m.result = m.exercise.update({
        now,
        dt,
        level: mon.level(mon.smoothed),
        silence: th.silence,
        loud: th.loud,
        loudHigh: th.loudHigh,
        pitch: pitchHz,
      });
      if (m.result.done) {
        finishExercise();
        return;
      }
    }
    if (m.stage === 'exercise' || m.stage === 'diag') paintLive();
  }

  // ---------- Lost-mic handling ----------

  function showLost(msg) {
    let el = document.getElementById('lost-overlay');
    if (!el) {
      el = document.createElement('div');
      el.id = 'lost-overlay';
      el.className = 'overlay';
      el.innerHTML = `
        <div class="spinner"></div>
        <h2>Lost the ESP32 mic</h2>
        <p class="muted" id="lost-status"></p>
        <button class="btn btn-primary" data-action="reconnect">Reconnect</button>
        <button class="btn btn-secondary" data-action="stopSession">Stop Exercise</button>`;
      document.body.appendChild(el);
    }
    document.getElementById('lost-status').textContent = msg;
  }

  function hideLost() {
    const el = document.getElementById('lost-overlay');
    if (el) el.remove();
  }

  function onESPDisconnected() {
    if (!mic || mic.source !== 'esp' || mic.lost) return;
    if (mic.stage === 'connect') {
      setStatus('The ESP32 disconnected. Press Connect again.', true);
      return;
    }
    if (mic.stage === 'exercise' || mic.stage === 'noise' || mic.stage === 'diag') {
      mic.lost = true;
      showLost('The ESP32 disconnected. Trying to reconnect…');
      mic.timers.push(setTimeout(tryReconnect, 1500));
    }
  }

  async function tryReconnect() {
    if (!mic || !mic.lost || !mic.device) return;
    try {
      await attachESP(mic.device);
      if (!mic) return;
      mic.lost = false;
      mic.lastNow = 0;
      hideLost();
    } catch (err) {
      if (!mic) return;
      showLost('Not reconnected yet. Make sure the ESP32 is on and close by.');
      mic.timers.push(setTimeout(tryReconnect, 3000));
    }
  }

  // ---------- Exercise flow ----------

  function makeExercise(id, plan) {
    switch (id) {
      case 'aah': return new AahExercise({ holdGoal: plan.holdSeconds, repsGoal: 3 });
      case 'pitch': return new PitchExercise();
      case 'count': return new CountExercise({ total: 10 });
      default: return new ReadExercise();
    }
  }

  function beginNoiseCheck() {
    if (!mic) return;
    state.noiseMsg = null;
    mic.stage = 'noise';
    mic.monitor.startNoiseCheck();
    go('noise');
    mic.timers.push(setTimeout(finishNoise, 2000));
  }

  function finishNoise() {
    if (!mic || mic.stage !== 'noise') return;
    const count = (mic.monitor.noiseSamples || []).length;
    if (count < 5) {
      state.noiseMsg = 'No audio is arriving yet. Check that the mic is on and close by, then try again.';
      go('noisy');
      return;
    }
    const { tooNoisy } = mic.monitor.finishNoiseCheck();
    if (tooNoisy) {
      go('noisy');
      return;
    }
    startExercise();
  }

  function startExercise() {
    if (!mic) return;
    mic.stage = 'exercise';
    mic.exercise = makeExercise(state.exId, state.plan);
    mic.result = null;
    mic.lastNow = 0;
    go('exercise');
  }

  function finishExercise() {
    if (!mic || mic.stage !== 'exercise') return;
    addLog(state.exId);
    state.doneEx = state.exId;
    stopMic();
    spawnConfetti();
    go('done');
  }

  function stopSession() {
    stopMic();
    state.showDiag = false;
    go(homeScreen());
  }

  function leaveToHome() {
    stopMic();
    state.showDiag = false;
    go(homeScreen());
  }

  function progressOf(ex) {
    if (ex instanceof AahExercise) {
      const hold = Math.min(ex.held / ex.holdGoal, 1);
      return { growth: (ex.rep + hold) / ex.repsGoal, dots: ex.rep, dotsTotal: ex.repsGoal };
    }
    if (ex instanceof PitchExercise) {
      return { growth: (ex.reps + ex.progress) / ex.repsGoal, dots: ex.reps, dotsTotal: ex.repsGoal };
    }
    if (ex instanceof CountExercise) {
      return { growth: ex.count / ex.total, dots: ex.count, dotsTotal: ex.total };
    }
    return { growth: ex.percentLoud / 100, dots: 0, dotsTotal: 0 };
  }

  function tulipSVG(g) {
    const top = 220 - 110 * g;
    const bloom = clamp((g - 0.4) / 0.6, 0, 1);
    const scale = 0.6 + 0.4 * bloom;
    const petal = (angle, fill) =>
      `<path transform="translate(100 ${top.toFixed(1)}) rotate(${angle.toFixed(1)}) scale(${scale.toFixed(3)})" d="M0 0 C -26 -18 -24 -62 0 -78 C 24 -62 26 -18 0 0 Z" fill="${fill}"/>`;
    const leafScale = (0.2 + 0.8 * clamp(g / 0.5, 0, 1)).toFixed(3);
    return `<svg viewBox="0 0 200 260" role="img" aria-label="Tulip">
      <path d="M100 250 L100 ${top.toFixed(1)}" stroke="#4d8c4d" stroke-width="6" fill="none" stroke-linecap="round"/>
      <path transform="translate(100 250) scale(${leafScale}) translate(-100 -250)" d="M100 200 Q58 178 56 140 Q96 150 100 200 Z" fill="#4d8c4d"/>
      <path transform="translate(100 250) scale(${leafScale}) translate(-100 -250)" d="M100 215 Q142 193 144 155 Q104 165 100 215 Z" fill="#5f9f5f"/>
      ${petal(-28 * bloom, '#e53935')}${petal(28 * bloom, '#e53935')}${petal(0, '#c62828')}
    </svg>`;
  }

  function sunSVG(level) {
    const r = 22 + 12 * clamp(level, 0, 1);
    let rays = '';
    for (let i = 0; i < 8; i++) {
      const a = (i * Math.PI) / 4;
      const x1 = 48 + (r + 6) * Math.cos(a);
      const y1 = 48 + (r + 6) * Math.sin(a);
      const x2 = 48 + (r + 12) * Math.cos(a);
      const y2 = 48 + (r + 12) * Math.sin(a);
      rays += `<line x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}"/>`;
    }
    return `<svg viewBox="0 0 96 96" role="img" aria-label="Loudness sun"><g stroke="#ffb300" stroke-width="4" stroke-linecap="round">${rays}</g><circle cx="48" cy="48" r="${r.toFixed(1)}" fill="#ffd54f"/></svg>`;
  }

  function paintExercise() {
    if (!mic || mic.stage !== 'exercise' || !mic.exercise) return;
    const prompt = document.getElementById('prompt');
    if (!prompt) return;
    const mon = mic.monitor;
    const th = mon.thresholds();
    const level = clamp(mon.level(mon.smoothed), 0, 1);
    const r = mic.result || { text: 'Get ready…', color: 'black' };
    prompt.textContent = r.text;
    prompt.className = 'prompt ' + (r.color || 'black');

    const fill = document.getElementById('fill');
    fill.style.width = (level * 100).toFixed(1) + '%';
    fill.className = 'fill' + (level >= th.loud ? ' ok' : '');
    document.getElementById('mark').style.left = (th.loud * 100).toFixed(1) + '%';

    const warning = mon.warning({ source: mic.source, now: nowSec() });
    const banner = document.getElementById('banner');
    banner.hidden = !warning;
    banner.textContent = warning || '';

    const p = progressOf(mic.exercise);
    const growth = clamp(p.growth, 0, 1);
    const tKey = Math.round(growth * 100);
    if (tKey !== mic.tulipKey) {
      mic.tulipKey = tKey;
      document.getElementById('tulip').innerHTML = tulipSVG(growth);
    }
    const sKey = Math.round(level * 10);
    if (sKey !== mic.sunKey) {
      mic.sunKey = sKey;
      document.getElementById('sun').innerHTML = sunSVG(level);
    }
    const dotsEl = document.getElementById('dots');
    if (dotsEl) {
      const dKey = p.dots + '/' + p.dotsTotal;
      if (dKey !== mic.dotsKey) {
        mic.dotsKey = dKey;
        dotsEl.innerHTML = Array.from({ length: p.dotsTotal }, (_, i) => `<span class="dot${i < p.dots ? ' on' : ''}"></span>`).join('');
      }
    }
    const pct = document.getElementById('readpct');
    if (pct) pct.textContent = `Loud enough: ${mic.exercise.percentLoud}%`;
  }

  function spawnConfetti() {
    const colors = ['#e53935', '#fdd835', '#43a047', '#1e88e5', '#8e24aa', '#ff7043'];
    for (let i = 0; i < 70; i++) {
      const piece = document.createElement('div');
      piece.className = 'confetti';
      piece.style.left = (Math.random() * 100).toFixed(1) + 'vw';
      piece.style.background = colors[i % colors.length];
      piece.style.animationDelay = (Math.random() * 0.8).toFixed(2) + 's';
      document.body.appendChild(piece);
      setTimeout(() => piece.remove(), 4000);
    }
  }

  // ---------- Diagnostics ----------

  function diagInner() {
    return `
      <div class="diag-row"><span><strong>Mic:</strong> <span id="dg-source">—</span></span><span class="muted small" id="dg-age"></span></div>
      <div class="diag-row"><span>Raw: <strong id="dg-raw">—</strong></span><span>Smoothed: <strong id="dg-smooth">—</strong></span><span>Level: <strong id="dg-level">—</strong></span></div>
      <div class="diag-row"><span class="small muted" id="dg-thr"></span></div>
      <div class="diag-row">
        <span>Pitch: <strong id="dg-pitch">—</strong></span>
        <span class="row">Trim:
          <button class="btn btn-secondary btn-small" data-action="trim" data-d="-1">−1</button>
          <strong id="dg-trim">${state.trim}</strong>
          <button class="btn btn-secondary btn-small" data-action="trim" data-d="1">+1</button>
        </span>
      </div>
      <div class="diag-row"><span class="error" id="dg-board"></span></div>`;
  }

  function paintLive() {
    if (!mic) return;
    const m = mic;
    const mon = m.monitor;
    const r = m.lastReading;
    const set = (id, text) => {
      const el = document.getElementById(id);
      if (el) el.textContent = text;
    };
    const fmt = (v) => (v === null || v <= -99 ? '—' : v.toFixed(1) + ' dB');
    set('dg-source', m.source === 'esp' ? 'ESP32 · ' + m.micName : 'Laptop mic (rough test)');
    set('dg-raw', fmt(mon.raw));
    set('dg-smooth', fmt(mon.smoothed));
    set('dg-level', mon.level(mon.smoothed).toFixed(2));
    const th = mon.thresholds();
    set('dg-thr', `Thresholds: silence ${th.silence.toFixed(2)} · loud ${th.loud.toFixed(2)} · target ${mon.target} dB`);
    set('dg-pitch', r && r.pitchHz ? r.pitchHz.toFixed(0) + ' Hz' : '—');
    set('dg-trim', String(mon.trim));
    set('dg-board', mon.boardMessage || '');
    set('dg-age', m.lastPacket ? (nowSec() - m.lastPacket).toFixed(1) + ' s since last reading' : 'No readings yet');
    if (m.stage === 'exercise') paintExercise();
  }

  async function startDiag(source) {
    stopMic();
    mic = createMic(source);
    mic.stage = 'diag';
    go('diag');
    const m = mic;
    try {
      if (source === 'esp') await connectESP();
      else await startLaptop();
      if (mic === m) setStatus('Receiving live readings.');
    } catch (err) {
      if (mic === m) setStatus(friendly(err), true);
    }
  }

  // ---------- Screens ----------

  function tilesHTML(ids) {
    return ids
      .map((id) => {
        const e = EXERCISES[id];
        return `<button class="tile" data-action="setup" data-ex="${id}">
          <span class="tile-icon" style="background:${e.tint};color:${e.color}">${e.icon}</span>
          <span class="tile-text"><strong>${e.title}</strong><span class="muted">${e.subtitle}</span></span>
          <span class="badge">Start</span>
        </button>`;
      })
      .join('');
  }

  function renderRole() {
    app.innerHTML = `
      <div class="stack">
        <div class="big-icon">🌷</div>
        <h1 class="center">dB Devils</h1>
        <p class="lead center">Who is using the app?</p>
        ${['patient', 'caregiver', 'slp']
          .map((r) => `<button class="btn btn-primary" data-action="role" data-role="${r}">${ROLES[r]}</button>`)
          .join('')}
      </div>`;
  }

  function renderEnterCode() {
    const slp = state.role === 'slp';
    app.innerHTML = `
      <div class="topbar"><button class="btn btn-secondary btn-small" data-action="switchRole">← Back</button><span></span></div>
      <div class="stack">
        <div class="big-icon">🔑</div>
        <h1 class="center">Enter the patient code</h1>
        <p class="lead center">${slp ? 'Ask the patient for the 6-digit code shown on their home screen.' : 'Ask the patient for their 6-digit code.'}</p>
      </div>
      <div class="card">
        <input class="field" id="code-input" inputmode="numeric" maxlength="7" placeholder="123 456" autocomplete="off" style="width:100%;text-align:center;letter-spacing:0.1em">
      </div>
      <p class="lead center" id="status"></p>
      <button class="btn btn-primary" data-action="submitCode">Continue</button>`;
    setStatus(state.status, state.status.toLowerCase().includes('enter'));
  }

  function renderHome() {
    const plan = state.plan;
    const enabled = Object.keys(EXERCISES).filter((id) => plan.enabled[id]);
    const days = daysThisWeek();
    const pct = clamp((days / plan.timesPerWeek) * 100, 0, 100);
    app.innerHTML = `
      <div class="topbar">
        <h1>dB Devils</h1>
        <button class="btn btn-quiet btn-small" data-action="switchRole">Switch Role</button>
      </div>
      <div class="card center">
        <p class="label">${state.role === 'patient' ? 'Your connect code' : 'Patient code'}</p>
        <div class="code">${fmtCode(state.code)}</div>
        ${state.role === 'patient' ? '<p class="muted small">Share this code with your Speech-Language Pathologist.</p>' : ''}
      </div>
      <div class="card">
        <h2>This week</h2>
        <p class="muted">Goal: ${plan.timesPerWeek} days a week · ${plan.minutesPerDay} min a day · ${plan.targetDB} dB target</p>
        <div class="progress"><div style="width:${pct.toFixed(0)}%"></div></div>
        <p class="small muted">${days} of ${plan.timesPerWeek} days practiced in the last 7 days</p>
      </div>
      ${enabled.length ? tilesHTML(enabled) : '<p class="notice">Your Speech-Language Pathologist has not turned on any exercises yet.</p>'}
      <button class="btn btn-secondary" data-action="diag">Mic Diagnostics</button>`;
  }

  function renderSLP() {
    const p = state.plan;
    const selectRow = (key, label, options, current, fmt) => `
      <div class="field-row">
        <span>${label}</span>
        <select class="field" data-plan="${key}">
          ${options.map((o) => `<option value="${o}" ${o === current ? 'selected' : ''}>${fmt(o)}</option>`).join('')}
        </select>
      </div>`;
    const checks = Object.keys(EXERCISES)
      .map((id) => `
        <label class="check-item">
          <input type="checkbox" data-plan-enabled="${id}" ${p.enabled[id] ? 'checked' : ''}>
          <span>${EXERCISES[id].title}</span>
        </label>`)
      .join('');
    app.innerHTML = `
      <div class="topbar">
        <h1>Plan</h1>
        <button class="btn btn-quiet btn-small" data-action="switchRole">Switch Role</button>
      </div>
      <div class="card">
        <p class="label">Patient code</p>
        <div class="code">${fmtCode(state.code)}</div>
        <button class="btn btn-secondary btn-small" data-action="changeCode">Change Code</button>
      </div>
      <div class="card picker">
        ${selectRow('timesPerWeek', 'Times per week', TIMES, p.timesPerWeek, (v) => v + ' days')}
        ${selectRow('minutesPerDay', 'Minutes per day', MINUTES, p.minutesPerDay, (v) => v + ' min')}
        ${selectRow('targetDB', 'Target loudness', LOUDNESS, p.targetDB, (v) => v + ' dB')}
        ${selectRow('holdSeconds', 'Hold time (Ahh)', HOLDS, p.holdSeconds, (v) => v + ' s')}
      </div>
      <div class="card picker"><h2>Exercises</h2>${checks}</div>
      ${state.notice ? `<p class="notice">${esc(state.notice)}</p>` : ''}
      <button class="btn btn-primary" data-action="savePlan">Save Plan</button>
      <div class="card"><h2>Preview an exercise</h2><div class="picker">${tilesHTML(Object.keys(EXERCISES))}</div></div>
      <button class="btn btn-secondary" data-action="diag">Mic Diagnostics</button>`;
  }

  function renderSetup() {
    const ex = EXERCISES[state.exId];
    const p = state.plan;
    const esp = state.source === 'esp';
    app.innerHTML = `
      <div class="topbar"><button class="btn btn-secondary btn-small" data-action="home">← Back</button><span></span></div>
      <div class="stack">
        <div class="big-icon">${ex.icon}</div>
        <h1 class="center">${esc(ex.title)}</h1>
        <p class="lead center">${esc(ex.subtitle)}</p>
      </div>
      <div class="card">
        <p class="label">Target loudness</p>
        <p><strong>${p.targetDB} dB</strong>${state.exId === 'aah' ? ` · hold ${p.holdSeconds} s` : ''}</p>
      </div>
      <div class="card">
        <p class="label">Microphone</p>
        <div class="mic-card">
          <div class="mic-icon">${esp ? '🎙️' : '💻'}</div>
          <div>
            <div class="mic-name">${esp ? 'ESP32 mic (MicDB)' : "This laptop's microphone"}</div>
            <div class="muted small">${esp ? 'Connects over Bluetooth' : 'For testing only; less accurate'}</div>
          </div>
        </div>
        <div class="row" style="margin-top:12px">
          <button class="btn btn-secondary btn-small" data-action="useSource" data-src="esp">Use ESP32</button>
          <button class="btn btn-secondary btn-small" data-action="useSource" data-src="laptop">Use laptop mic</button>
        </div>
      </div>
      ${esp ? `
      <div class="card">
        <div class="check-item"><span class="icon">🔌</span><span>Make sure the ESP32 board is powered on and close to this device.</span></div>
        <div class="check-item"><span class="icon">🎙️</span><span>Is the ESP32 mic on? It should be advertising as <strong>MicDB</strong>.</span></div>
        <div class="check-item"><span class="icon">📏</span><span>Mic about 18 inches away?</span></div>
      </div>` : ''}
      <button class="btn btn-primary big" data-action="ready">I'm Ready</button>`;
  }

  function renderConnect() {
    const esp = mic.source === 'esp';
    app.innerHTML = `
      <div class="topbar"><button class="btn btn-secondary btn-small" data-action="backSetup">← Back</button><span></span></div>
      <div class="stack">
        <div class="big-icon">${esp ? '🎙️' : '💻'}</div>
        <h1 class="center">${esp ? 'Connect to the ESP32' : 'Allow the microphone'}</h1>
        <p class="lead center">${esp ? 'Press the button, then pick <strong>MicDB</strong> in the list.' : 'Your browser will ask for permission to use the microphone.'}</p>
        <p class="lead center" id="status">${esc(state.status)}</p>
      </div>
      <button class="btn btn-primary big" data-action="connect">${esp ? 'Connect ESP32' : 'Allow microphone'}</button>
      ${esp ? '<button class="btn btn-secondary" data-action="useLaptop">Use a Different Microphone</button>' : ''}`;
  }

  function renderNoise() {
    app.innerHTML = `
      <div class="stack">
        <div class="big-icon">🤫</div>
        <h1 class="center">Stay quiet for a moment</h1>
        <p class="lead center">Checking the room noise for 2 seconds…</p>
      </div>
      <button class="btn btn-quiet" data-action="backSetup">Cancel</button>`;
  }

  function renderNoisy() {
    const msg = state.noiseMsg;
    app.innerHTML = `
      <div class="stack">
        <div class="big-icon">${msg ? '🎙️' : '🔊'}</div>
        <h1 class="center">${msg ? 'Not ready yet' : 'It is a bit noisy'}</h1>
        <p class="lead center">${esc(msg || 'Background noise is high. Try a quieter room, or continue anyway.')}</p>
      </div>
      <button class="btn btn-primary" data-action="retryNoise">Try Again</button>
      ${msg ? '' : '<button class="btn btn-secondary" data-action="continueNoisy">Continue Anyway</button>'}
      <button class="btn btn-quiet" data-action="backSetup">Back</button>`;
  }

  function readCard() {
    return `
      <div class="card passage">
        <p id="passage">${esc(PASSAGES[mic.exercise.index])}</p>
        <div class="row">
          <button class="btn btn-primary btn-small" data-action="finishRead">Finish reading</button>
          <button class="btn btn-secondary btn-small" data-action="nextStory">Another story</button>
        </div>
        <p class="notice" id="readmsg" hidden></p>
      </div>`;
  }

  function renderExercise() {
    if (!mic || !mic.exercise) {
      go(homeScreen());
      return;
    }
    mic.tulipKey = null;
    mic.sunKey = null;
    mic.dotsKey = null;
    const ex = EXERCISES[state.exId];
    const isRead = mic.exercise instanceof ReadExercise;
    app.innerHTML = `
      <div class="topbar">
        <button class="btn btn-secondary btn-small" data-action="stopSession">Stop</button>
        <div class="sunwrap"><div class="sun" id="sun"></div></div>
        <div class="micname">${esc(mic.source === 'esp' ? mic.micName || 'ESP32' : "Laptop mic")}</div>
      </div>
      <div class="ex-kicker">${esc(ex.title)}</div>
      <div class="banner" id="banner" hidden></div>
      <div class="tulip" id="tulip"></div>
      <div class="prompt" id="prompt"></div>
      ${isRead ? readCard() : ''}
      <div class="meter"><div class="fill" id="fill"></div><div class="mark" id="mark"></div></div>
      <div class="meter-labels"><span>Quiet</span><span>Loud</span></div>
      ${isRead ? '<p class="small muted center" id="readpct"></p>' : '<div class="dots"><div class="dots-row" id="dots"></div></div>'}
      <div class="row"><button class="btn btn-quiet btn-small" data-action="toggleDiag">${state.showDiag ? 'Hide' : 'Show'} Mic Diagnostics</button></div>
      ${state.showDiag ? `<div class="diag">${diagInner()}</div>` : ''}`;
    paintLive();
  }

  function renderDone() {
    const ex = EXERCISES[state.doneEx];
    app.innerHTML = `
      <div class="stack">
        <div class="big-icon">🌷</div>
        <h1 class="center">Nice work!</h1>
        <p class="lead center">${esc(ex.title)} complete and logged for today.</p>
      </div>
      <button class="btn btn-primary" data-action="home">Back to Home</button>
      <button class="btn btn-secondary" data-action="doneAgain">Do It Again</button>`;
  }

  function renderDiag() {
    app.innerHTML = `
      <div class="topbar"><button class="btn btn-secondary btn-small" data-action="home">← Back</button><span></span></div>
      <h1>Mic Diagnostics</h1>
      <div class="card">${diagInner()}</div>
      <p class="lead center" id="status">${esc(state.status)}</p>
      <button class="btn btn-primary" data-action="diagEsp">Connect ESP32</button>
      <button class="btn btn-secondary" data-action="diagLaptop">Use laptop mic</button>`;
    paintLive();
  }

  const screens = {
    role: renderRole,
    enterCode: renderEnterCode,
    home: renderHome,
    slp: renderSLP,
    setup: renderSetup,
    connect: renderConnect,
    noise: renderNoise,
    noisy: renderNoisy,
    exercise: renderExercise,
    done: renderDone,
    diag: renderDiag,
  };

  function render() {
    app.classList.toggle('has-diag', state.screen === 'exercise' && state.showDiag);
    (screens[state.screen] || renderRole)();
  }

  function go(screen) {
    state.screen = screen;
    state.status = '';
    if (screen !== 'slp') state.notice = '';
    render();
  }

  // ---------- Actions ----------

  async function connectFlow() {
    const m = mic;
    if (!m) return;
    setStatus(m.source === 'esp' ? 'Looking for MicDB…' : 'Waiting for permission…');
    try {
      if (m.source === 'esp') await connectESP();
      else await startLaptop();
      if (mic === m) beginNoiseCheck();
    } catch (err) {
      if (mic === m) setStatus(friendly(err), true);
    }
  }

  const actions = {
    role(el) {
      const role = el.dataset.role;
      state.role = role;
      if (role === 'patient') {
        let code = store.get('dbdevils.patientCode', null);
        if (!code) {
          code = newCode();
          store.set('dbdevils.patientCode', code);
        }
        loadCode(code);
        go('home');
        return;
      }
      go('enterCode');
    },
    switchRole() {
      stopMic();
      state.role = null;
      state.code = null;
      state.plan = null;
      state.showDiag = false;
      go('role');
    },
    submitCode() {
      const digits = (document.getElementById('code-input').value || '').replace(/\D/g, '');
      if (digits.length !== 6) {
        setStatus('Enter the 6-digit code shown on the patient home screen.', true);
        return;
      }
      loadCode(digits);
      go(state.role === 'slp' ? 'slp' : 'home');
    },
    changeCode() {
      go('enterCode');
    },
    savePlan() {
      store.set('dbdevils.plan.' + state.code, state.plan);
      state.notice = 'Plan saved for ' + fmtCode(state.code) + '.';
      go('slp');
    },
    setup(el) {
      state.exId = el.dataset.ex;
      state.showDiag = false;
      go('setup');
    },
    useSource(el) {
      state.source = el.dataset.src;
      render();
    },
    ready() {
      stopMic();
      mic = createMic(state.source);
      mic.stage = 'connect';
      go('connect');
    },
    backSetup() {
      stopMic();
      go('setup');
    },
    connect() {
      return connectFlow();
    },
    useLaptop() {
      stopMic();
      state.source = 'laptop';
      mic = createMic('laptop');
      mic.stage = 'connect';
      go('connect');
    },
    retryNoise() {
      beginNoiseCheck();
    },
    continueNoisy() {
      if (mic && mic.stage === 'noise') startExercise();
    },
    stopSession,
    home: leaveToHome,
    toggleDiag() {
      state.showDiag = !state.showDiag;
      render();
    },
    finishRead() {
      if (!mic || !(mic.exercise instanceof ReadExercise)) return;
      mic.exercise.finish();
      if (mic.exercise.success) {
        finishExercise();
        return;
      }
      const msg = document.getElementById('readmsg');
      if (msg) {
        msg.hidden = false;
        msg.textContent = mic.exercise.message;
      }
    },
    nextStory() {
      if (mic && mic.exercise instanceof ReadExercise) {
        mic.exercise.nextStory();
        render();
      }
    },
    reconnect() {
      if (!mic || !mic.lost) return;
      showLost('Reconnecting…');
      return tryReconnect();
    },
    diag() {
      stopMic();
      mic = null;
      go('diag');
    },
    diagEsp() {
      return startDiag('esp');
    },
    diagLaptop() {
      return startDiag('laptop');
    },
    doneAgain() {
      state.exId = state.doneEx;
      state.showDiag = false;
      go('setup');
    },
    trim(el) {
      state.trim = clamp(state.trim + Number(el.dataset.d), -20, 20);
      store.set('dbdevils.trim', state.trim);
      if (mic) mic.monitor.trim = state.trim;
      paintLive();
      const el2 = document.getElementById('dg-trim');
      if (el2) el2.textContent = String(state.trim);
    },
  };

  document.addEventListener('click', (e) => {
    const el = e.target.closest('[data-action]');
    if (!el) return;
    const fn = actions[el.dataset.action];
    if (!fn) return;
    Promise.resolve(fn(el)).catch((err) => setStatus(friendly(err), true));
  });

  document.addEventListener('change', (e) => {
    const t = e.target;
    if (!state.plan) return;
    if (t.dataset && t.dataset.plan) state.plan[t.dataset.plan] = Number(t.value);
    if (t.dataset && t.dataset.planEnabled) state.plan.enabled[t.dataset.planEnabled] = t.checked;
  });

  render();
})();
