const assert = require('assert');
const L = require('../logic.js');

function test(name, fn) {
  try {
    fn();
    console.log('ok   ' + name);
  } catch (e) {
    console.log('FAIL ' + name + '\n     ' + e.message);
    process.exitCode = 1;
  }
}

const thr = { silence: 0.3, loud: 0.6, loudHigh: 0.8 };
const ctx = (now, level, extra = {}) => ({ now, dt: 0.1, level, pitch: 0, ...thr, ...extra });

test('Aah: 5 s in the loud zone completes one rep, then needs silence', () => {
  const ex = new L.AahExercise({ holdGoal: 5, repsGoal: 3 });
  let t = 0;
  for (let i = 0; i < 52; i++, t += 0.1) ex.update(ctx(t, 0.7));
  assert.strictEqual(ex.rep, 1);
  assert.ok(ex.waiting);
  for (let i = 0; i < 20; i++, t += 0.1) ex.update(ctx(t, 0.7));
  assert.strictEqual(ex.rep, 1, 'should not count again while waiting');
  ex.update(ctx(t, 0.1));
  assert.strictEqual(ex.waiting, false);
  assert.strictEqual(ex.held, 0);
});

test('Aah: a short dip under 0.4 s does not reset the hold', () => {
  const ex = new L.AahExercise({ holdGoal: 1, repsGoal: 1 });
  let t = 0;
  for (let i = 0; i < 4; i++, t += 0.1) ex.update(ctx(t, 0.7));
  ex.update(ctx(t, 0.5));
  t += 0.1;
  for (let i = 0; i < 6; i++, t += 0.1) ex.update(ctx(t, 0.7));
  assert.ok(ex.done);
});

test('Pitch: baseline from 5 voiced samples, then sliding 5 semitones completes a rep', () => {
  const ex = new L.PitchExercise();
  let t = 0;
  for (let i = 0; i < 5; i++, t += 0.1) ex.update(ctx(t, 0.5, { pitch: 200 }));
  assert.strictEqual(ex.baseline, 200);
  const target = 200 * 2 ** (5 / 12);
  ex.update(ctx(t, 0.5, { pitch: target + 1 }));
  assert.strictEqual(ex.reps, 1);
});

test('Pitch: 0.6 s of quiet resets the baseline', () => {
  const ex = new L.PitchExercise();
  let t = 0;
  for (let i = 0; i < 5; i++, t += 0.1) ex.update(ctx(t, 0.5, { pitch: 200 }));
  for (let i = 0; i < 10; i++, t += 0.1) ex.update(ctx(t, 0.1, { pitch: 0 }));
  assert.strictEqual(ex.baseline, null);
});

test('Count: word-by-word counting reaches 10', () => {
  const ex = new L.CountExercise({ total: 10 });
  let t = 0;
  for (let w = 0; w < 10; w++) {
    for (let i = 0; i < 3; i++, t += 0.1) ex.update(ctx(t, 0.7));
    for (let i = 0; i < 3; i++, t += 0.1) ex.update(ctx(t, 0.1));
  }
  assert.strictEqual(ex.count, 10);
  assert.ok(ex.done);
});

test('Count: a soft word is flagged as quiet', () => {
  const ex = new L.CountExercise();
  let t = 0;
  for (let i = 0; i < 3; i++, t += 0.1) ex.update(ctx(t, 0.4));
  for (let i = 0; i < 3; i++, t += 0.1) ex.update(ctx(t, 0.1));
  assert.strictEqual(ex.count, 0);
  assert.strictEqual(ex.quietWord, true);
});

test('Read: fewer than 3 s spoken gives the "didn\'t hear much" message', () => {
  const ex = new L.ReadExercise();
  ex.spoken = 2;
  ex.finish();
  assert.ok(ex.message.startsWith("I didn't hear much"));
});

test('Read: 60% loud passes', () => {
  const ex = new L.ReadExercise();
  ex.spoken = 10;
  ex.loudTime = 6;
  ex.finish();
  assert.ok(ex.success);
});

test('Monitor: noise check floor is the 80th percentile and flags too noisy', () => {
  const m = new L.LevelMonitor({ target: 70 });
  m.startNoiseCheck();
  for (let i = 0; i < 20; i++) m.ingest({ dbfs: -60, peak: 0.1, now: i * 0.1 });
  const r = m.finishNoiseCheck();
  assert.ok(Number.isFinite(r.floor));
  assert.strictEqual(r.tooNoisy, r.floor > 58);
});

test('Monitor: too loud needs 0.8 s above target+15', () => {
  const m = new L.LevelMonitor({ target: 70 });
  let t = 0;
  for (let i = 0; i < 40; i++, t += 0.05) m.ingest({ dbfs: -60, peak: 0.1, now: t });
  m.smoothed = 100;
  m.updateTooLoud(0);
  m.updateTooLoud(1);
  assert.strictEqual(m.tooLoud, true);
});

test('Monitor: ESP clipping warning only for ESP source', () => {
  const m = new L.LevelMonitor();
  m.clippingUntil = 10;
  assert.ok(m.warning({ source: 'esp', now: 5 }).includes('Too close'));
  assert.strictEqual(m.warning({ source: 'laptop', now: 5 }), null);
});
