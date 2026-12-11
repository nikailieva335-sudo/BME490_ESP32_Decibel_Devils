const assert = require('assert');
const DSP = require('../dsp.js');

const N = DSP.FRAME;
const RATE = DSP.RATE;

function sine(freq, amp, n = N) {
  const out = new Int16Array(n);
  for (let i = 0; i < n; i++) out[i] = Math.round(amp * Math.sin((2 * Math.PI * freq * i) / RATE));
  return out;
}

function test(name, fn) {
  try {
    fn();
    console.log('ok   ' + name);
  } catch (e) {
    console.log('FAIL ' + name + '\n     ' + e.message);
    process.exitCode = 1;
  }
}

test('1 kHz tone at -20 dBFS reads about -20 dBFS and 87 dB display', () => {
  const amp = 32768 * 0.1;
  const dbfs = DSP.aWeightedDBFS(sine(1000, amp));
  assert.ok(Math.abs(dbfs - -20) < 0.5, 'dbfs was ' + dbfs.toFixed(2));
  assert.ok(Math.abs(dbfs + 107 - 87) < 0.5);
});

test('silence clamps to floor (no -Infinity)', () => {
  const dbfs = DSP.aWeightedDBFS(new Int16Array(N));
  assert.ok(Number.isFinite(dbfs));
});

test('DC offset does not change the level', () => {
  const a = sine(1000, 3000);
  const b = a.map((v) => v + 5000);
  const da = DSP.aWeightedDBFS(a);
  const db = DSP.aWeightedDBFS(b);
  assert.ok(Math.abs(da - db) < 0.01, da + ' vs ' + db);
});

test('A-weighting is ~0 dB at 1 kHz and strongly negative at 100 Hz', () => {
  assert.ok(Math.abs(DSP.aWeightDB(1000)) < 0.1);
  assert.ok(DSP.aWeightDB(100) < -15);
});

test('peak measures deviation from mean, normalized to 32768', () => {
  const p = DSP.peakNormalized(sine(1000, 16384));
  assert.ok(Math.abs(p - 0.5) < 0.01, 'peak ' + p);
});

test('packet assembler reassembles a 512-sample frame from chunks', () => {
  const samples = sine(440, 2000);
  const asm = new DSP.PacketAssembler();
  let out = [];
  const chunk = 128;
  for (let off = 0; off < N; off += chunk) {
    const buf = new ArrayBuffer(8 + chunk * 2);
    const v = new DataView(buf);
    v.setUint16(0, 7, true);
    v.setUint16(2, off, true);
    v.setUint16(4, chunk, true);
    v.setUint16(6, RATE, true);
    for (let i = 0; i < chunk; i++) v.setInt16(8 + i * 2, samples[off + i], true);
    out = out.concat(asm.push(v));
  }
  assert.strictEqual(out.length, 1);
  assert.strictEqual(out[0].id, 7);
  assert.deepStrictEqual(Array.from(out[0].samples), Array.from(samples));
});

test('packet assembler ignores malformed packets', () => {
  const asm = new DSP.PacketAssembler();
  assert.deepStrictEqual(asm.push(new DataView(new ArrayBuffer(4))), []);
  const v = new DataView(new ArrayBuffer(8));
  v.setUint16(2, 510, true);
  v.setUint16(4, 10, true);
  assert.deepStrictEqual(asm.push(v), []);
});

test('pitch tracker finds a 200 Hz tone', () => {
  const tracker = new DSP.PitchTracker();
  let hz = 0;
  for (let k = 0; k < 4; k++) hz = tracker.process(sine(200, 8000));
  assert.ok(Math.abs(hz - 200) < 5, 'hz ' + hz);
});

test('pitch tracker returns 0 for silence', () => {
  const tracker = new DSP.PitchTracker();
  assert.strictEqual(tracker.process(new Int16Array(N)), 0);
});
