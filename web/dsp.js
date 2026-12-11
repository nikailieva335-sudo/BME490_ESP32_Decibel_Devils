(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.DSP = api;
})(typeof self !== 'undefined' ? self : this, function () {
  const SERVICE_UUID = '6e400001-a1b2-4c3d-9e8f-0123456789ab';
  const AUDIO_UUID = '6e400002-a1b2-4c3d-9e8f-0123456789ab';
  const ERROR_UUID = '6e400003-a1b2-4c3d-9e8f-0123456789ab';

  const FRAME = 512;
  const RATE = 8000;
  const HEADER_BYTES = 8;
  const MAX_PENDING = 8;

  const PITCH_MIN_LAG = 8;
  const PITCH_MAX_LAG = 133;
  const PITCH_THRESHOLD = 0.3;
  const PITCH_MIN_HZ = 60;
  const PITCH_MAX_HZ = 1200;
  const PITCH_HISTORY = 7;
  const PITCH_DROP_AFTER = 3;

  function aWeightDB(f) {
    const f2 = f * f;
    const ra = (12194 ** 2 * f2 * f2) /
      ((f2 + 20.6 ** 2) * Math.sqrt((f2 + 107.7 ** 2) * (f2 + 737.9 ** 2)) * (f2 + 12194 ** 2));
    return 20 * Math.log10(ra) + 2.0;
  }

  const tableCache = {};
  function tables(n) {
    if (tableCache[n]) return tableCache[n];
    const win = new Float64Array(n);
    for (let i = 0; i < n; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1));
    const bins = n / 2 + 1;
    const gain = new Float64Array(bins);
    for (let k = 0; k < bins; k++) {
      const f = (k * RATE) / n;
      const multiplier = k === 0 || k === n / 2 ? 1 : 2;
      gain[k] = 10 ** (aWeightDB(f) / 10) * multiplier;
    }
    const bits = Math.log2(n);
    const rev = new Uint32Array(n);
    for (let i = 0; i < n; i++) {
      let r = 0;
      for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b);
      rev[i] = r;
    }
    const twr = new Float64Array(n / 2);
    const twi = new Float64Array(n / 2);
    for (let k = 0; k < n / 2; k++) {
      twr[k] = Math.cos((2 * Math.PI * k) / n);
      twi[k] = -Math.sin((2 * Math.PI * k) / n);
    }
    return (tableCache[n] = { win, gain, bins, rev, twr, twi });
  }

  function fftInPlace(re, im, t) {
    const n = re.length;
    for (let i = 0; i < n; i++) {
      const j = t.rev[i];
      if (i < j) {
        let tmp = re[i]; re[i] = re[j]; re[j] = tmp;
        tmp = im[i]; im[i] = im[j]; im[j] = tmp;
      }
    }
    for (let size = 2; size <= n; size <<= 1) {
      const half = size >> 1;
      const step = n / size;
      for (let start = 0; start < n; start += size) {
        for (let j = 0; j < half; j++) {
          const wr = t.twr[j * step];
          const wi = t.twi[j * step];
          const a = start + j;
          const b = a + half;
          const tr = re[b] * wr - im[b] * wi;
          const ti = re[b] * wi + im[b] * wr;
          re[b] = re[a] - tr;
          im[b] = im[a] - ti;
          re[a] += tr;
          im[a] += ti;
        }
      }
    }
  }

  function aWeightedDBFS(samples) {
    const n = samples.length;
    const t = tables(n);
    let mean = 0;
    for (let i = 0; i < n; i++) mean += samples[i];
    mean /= n;
    const re = new Float64Array(n);
    const im = new Float64Array(n);
    for (let i = 0; i < n; i++) re[i] = (samples[i] - mean) * t.win[i];
    fftInPlace(re, im, t);

    let weighted = 0;
    for (let k = 0; k < t.bins; k++) {
      weighted += (re[k] * re[k] + im[k] * im[k]) * t.gain[k];
    }
    const meanSquare = weighted / (n * n * 0.375);
    const rms = Math.sqrt(Math.max(meanSquare, 0));
    return 20 * Math.log10(Math.max(rms, 1) / (32768 / Math.SQRT2));
  }

  function peakNormalized(samples) {
    const n = samples.length;
    let mean = 0;
    for (let i = 0; i < n; i++) mean += samples[i];
    mean /= n;
    let peak = 0;
    for (let i = 0; i < n; i++) peak = Math.max(peak, Math.abs(samples[i] - mean));
    return peak / 32768;
  }

  class PacketAssembler {
    constructor() {
      this.pending = new Map();
    }

    push(view) {
      const done = [];
      if (view.byteLength < HEADER_BYTES) return done;
      const frameID = view.getUint16(0, true);
      const offset = view.getUint16(2, true);
      const count = view.getUint16(4, true);
      const rate = view.getUint16(6, true);
      if (offset + count > FRAME || view.byteLength < HEADER_BYTES + count * 2) return done;

      let frame = this.pending.get(frameID);
      if (!frame) {
        frame = { samples: new Int16Array(FRAME), got: 0, rate };
        this.pending.set(frameID, frame);
        while (this.pending.size > MAX_PENDING) {
          this.pending.delete(this.pending.keys().next().value);
        }
      }
      for (let i = 0; i < count; i++) {
        frame.samples[offset + i] = view.getInt16(HEADER_BYTES + i * 2, true);
      }
      frame.got += count;
      if (frame.got >= FRAME) {
        this.pending.delete(frameID);
        done.push({ id: frameID, samples: frame.samples, rate: frame.rate });
      }
      return done;
    }
  }

  function highPassCoefficients(f0, fs, q) {
    const w0 = (2 * Math.PI * f0) / fs;
    const alpha = Math.sin(w0) / (2 * q);
    const cosw = Math.cos(w0);
    const a0 = 1 + alpha;
    return {
      b0: (1 + cosw) / 2 / a0,
      b1: -(1 + cosw) / a0,
      b2: (1 + cosw) / 2 / a0,
      a1: (-2 * cosw) / a0,
      a2: (1 - alpha) / a0,
    };
  }

  function biquad(input, c, state) {
    const out = new Float64Array(input.length);
    for (let i = 0; i < input.length; i++) {
      const x = input[i];
      const y = c.b0 * x + state.x1 * c.b1 + state.x2 * c.b2 - state.y1 * c.a1 - state.y2 * c.a2;
      state.x2 = state.x1;
      state.x1 = x;
      state.y2 = state.y1;
      state.y1 = y;
      out[i] = y;
    }
    return out;
  }

  class PitchTracker {
    constructor() {
      this.coeffs = highPassCoefficients(80, RATE, Math.SQRT1_2);
      this.filterState = { x1: 0, x2: 0, y1: 0, y2: 0 };
      this.history = [];
      this.misses = 0;
    }

    detectRaw(samples) {
      const n = samples.length;
      const x = biquad(samples, this.coeffs, this.filterState);
      const maxLag = PITCH_MAX_LAG;
      const win = n - maxLag;
      const d = new Float64Array(maxLag + 1);
      for (let tau = 1; tau <= maxLag; tau++) {
        let s = 0;
        for (let j = 0; j < win; j++) {
          const diff = x[j] - x[j + tau];
          s += diff * diff;
        }
        d[tau] = s;
      }
      const cmnd = new Float64Array(maxLag + 1);
      cmnd[0] = 1;
      let running = 0;
      for (let tau = 1; tau <= maxLag; tau++) {
        running += d[tau];
        cmnd[tau] = running > 0 ? (d[tau] * tau) / running : 1;
      }

      let found = -1;
      for (let t = PITCH_MIN_LAG; t <= maxLag; t++) {
        if (cmnd[t] < PITCH_THRESHOLD) {
          let best = t;
          while (best + 1 <= maxLag && cmnd[best + 1] < cmnd[best]) best++;
          found = best;
          break;
        }
      }
      if (found < 0) return 0;

      let tau = found;
      if (found > 1 && found < maxLag) {
        const s0 = cmnd[found - 1];
        const s1 = cmnd[found];
        const s2 = cmnd[found + 1];
        const denom = s0 - 2 * s1 + s2;
        if (denom !== 0) tau = found + (0.5 * (s0 - s2)) / denom;
      }
      const hz = RATE / tau;
      return hz >= PITCH_MIN_HZ && hz <= PITCH_MAX_HZ ? hz : 0;
    }

    process(samples) {
      const hz = this.detectRaw(samples);
      if (hz > 0) {
        this.misses = 0;
        this.history.push(hz);
        if (this.history.length > PITCH_HISTORY) this.history.shift();
      } else {
        this.misses++;
        if (this.misses >= PITCH_DROP_AFTER) this.history = [];
      }
      if (this.history.length === 0) return 0;
      return this.history.reduce((a, b) => a + b, 0) / this.history.length;
    }
  }

  function autocorrelationPitch(samples, rate) {
    const n = samples.length;
    let energy = 0;
    for (let i = 0; i < n; i++) energy += samples[i] * samples[i];
    if (energy <= 0) return 0;
    const minLag = Math.floor(rate / 500);
    const maxLag = Math.min(Math.floor(rate / 70), n - 1);
    let bestLag = -1;
    let bestCorr = 0;
    for (let lag = minLag; lag <= maxLag; lag++) {
      let c = 0;
      let e1 = 0;
      let e2 = 0;
      for (let i = 0; i + lag < n; i++) {
        c += samples[i] * samples[i + lag];
        e1 += samples[i] * samples[i];
        e2 += samples[i + lag] * samples[i + lag];
      }
      const norm = Math.sqrt(e1 * e2);
      const corr = norm > 0 ? c / norm : 0;
      if (corr > bestCorr) {
        bestCorr = corr;
        bestLag = lag;
      }
    }
    return bestLag > 0 && bestCorr > 0.4 ? rate / bestLag : 0;
  }

  return {
    SERVICE_UUID,
    AUDIO_UUID,
    ERROR_UUID,
    FRAME,
    RATE,
    aWeightDB,
    aWeightedDBFS,
    peakNormalized,
    PacketAssembler,
    PitchTracker,
    autocorrelationPitch,
    highPassCoefficients,
    biquad,
  };
});
