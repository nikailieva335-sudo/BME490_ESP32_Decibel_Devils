(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Logic = api;
})(typeof self !== 'undefined' ? self : this, function () {
  const PASSAGES = [
    'Spring is here. The tulips in the garden are red and yellow. Every morning I water them and watch them grow a little taller.',
    'On Saturday we went to the farmers market. We bought fresh bread, honey, and a big bunch of flowers for the kitchen table.',
    'My grandson called me today. He told me all about his soccer game. His team won, and he scored the very last goal.',
  ];

  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

  function percentile(values, p) {
    if (values.length === 0) return -100;
    const sorted = values.slice().sort((a, b) => a - b);
    const idx = clamp(Math.round(p * (sorted.length - 1)), 0, sorted.length - 1);
    return sorted[idx];
  }

  function median(values) {
    return percentile(values, 0.5);
  }

  class LevelMonitor {
    constructor(opts = {}) {
      this.target = opts.target ?? 70;
      this.trim = opts.trim ?? 0;
      this.raw = null;
      this.smoothed = -100;
      this.history = [];
      this.noiseFloor = null;
      this.noisy = false;
      this.noisyCount = 0;
      this.noiseLevel = -100;
      this.noiseSamples = null;
      this.clippingUntil = 0;
      this.tooLoudSince = null;
      this.tooLoud = false;
      this.boardMessage = null;
      this.lastCheck = 0;
    }

    get offset() {
      return 107 + this.trim;
    }

    level(db) {
      return clamp((db - (this.target - 30)) / 45, 0, 1);
    }

    thresholds() {
      return {
        silence: this.level(Math.max(this.target - 15, 45)),
        loud: this.level(this.target - 3),
        loudHigh: this.level(this.target + 7),
      };
    }

    removeNoise(v) {
      const noise = this.noiseLevel;
      if (v < noise + 6) return -100;
      const diff = 10 ** (v / 10) - 10 ** (noise / 10);
      return diff > 0 ? 10 * Math.log10(diff) : -100;
    }

    ingest({ dbfs, peak, now }) {
      const db = dbfs + this.offset;
      this.raw = this.raw === null ? db : 0.7 * this.raw + 0.3 * db;
      if (peak >= 0.98) this.clippingUntil = now + 1.2;

      if (this.noiseSamples) {
        this.noiseSamples.push(this.raw);
        return;
      }

      this.history.push({ t: now, v: this.raw });
      while (this.history.length && now - this.history[0].t > 5) this.history.shift();

      const cleaned = this.removeNoise(this.raw);
      const alpha = cleaned > this.smoothed ? 0.9 : 0.6;
      this.smoothed += alpha * (cleaned - this.smoothed);
      this.updateTooLoud(now);
    }

    updateTooLoud(now) {
      const high = this.target + 15;
      if (this.smoothed > high) {
        if (this.tooLoudSince === null) this.tooLoudSince = now;
        if (now - this.tooLoudSince > 0.8) this.tooLoud = true;
      } else {
        this.tooLoudSince = null;
        if (this.smoothed < this.target + 10) this.tooLoud = false;
      }
    }

    backgroundCheck(now) {
      if (this.noiseSamples || this.noiseFloor === null || this.history.length < 4) return;
      this.lastCheck = now;
      const quiet = percentile(this.history.map((h) => h.v), 0.1);
      if (quiet > this.noiseFloor + 8) {
        this.noisyCount++;
        if (this.noisyCount >= 4) {
          this.noisy = true;
          this.noiseLevel = quiet;
        }
      } else {
        this.noisyCount = 0;
        if (this.noisy) {
          this.noisy = false;
          this.noiseLevel = -100;
        }
      }
    }

    startNoiseCheck() {
      this.noiseSamples = [];
    }

    finishNoiseCheck() {
      const samples = this.noiseSamples || [];
      this.noiseSamples = null;
      const floor = percentile(samples, 0.8);
      this.noiseFloor = floor;
      return { floor, tooNoisy: floor > this.target - 12 };
    }

    warning({ source, now }) {
      if (source === 'esp' && this.boardMessage) return 'ESP32 mic: ' + this.boardMessage;
      if (source === 'esp' && now < this.clippingUntil) return 'Too close to the ESP32 mic. Move back a little.';
      if (this.tooLoud) return 'No need to shout. Strong and steady is perfect.';
      return null;
    }
  }

  const DONE = (text) => ({ text, color: 'green', done: true });

  class AahExercise {
    constructor({ holdGoal = 5, repsGoal = 3 } = {}) {
      this.holdGoal = holdGoal;
      this.repsGoal = repsGoal;
      this.rep = 0;
      this.held = 0;
      this.lastInZone = -Infinity;
      this.waiting = false;
    }

    get done() {
      return this.rep >= this.repsGoal;
    }

    update(c) {
      const inZone = c.level >= c.loud;
      if (inZone) this.lastInZone = c.now;
      if (this.done) return DONE('All done! 🌷');
      if (this.waiting) {
        if (c.level < c.silence) {
          this.waiting = false;
          this.held = 0;
        }
      } else if (c.now - this.lastInZone < 0.4) {
        this.held += Math.min(c.dt, 0.1);
        if (this.held >= this.holdGoal) {
          this.rep++;
          this.waiting = true;
        }
      }
      if (this.done) return DONE('All done! 🌷');
      if (this.waiting) return { text: 'Great job! Take a breath.', color: 'green' };
      if (c.level < c.silence) return { text: 'Say a strong "Ahh"', color: 'black' };
      if (!inZone) return { text: 'A little louder!', color: 'red' };
      return { text: 'Great level! Keep going!', color: 'green' };
    }
  }

  class PitchExercise {
    constructor({ goalSemitones = 5, repsGoal = 5 } = {}) {
      this.goalSemitones = goalSemitones;
      this.repsGoal = repsGoal;
      this.reps = 0;
      this.samples = [];
      this.baseline = null;
      this.progress = 0;
      this.reached = false;
      this.quietSince = null;
    }

    get done() {
      return this.reps >= this.repsGoal;
    }

    reset() {
      this.samples = [];
      this.baseline = null;
      this.progress = 0;
      this.reached = false;
    }

    update(c) {
      if (this.done) return DONE('All done! 🌷');
      const voiced = c.level >= c.silence && c.pitch > 0;
      if (!voiced) {
        if (this.quietSince === null) this.quietSince = c.now;
        if (c.now - this.quietSince > 0.6) this.reset();
      } else {
        this.quietSince = null;
        if (this.baseline === null) {
          this.samples.push(c.pitch);
          if (this.samples.length >= 5) this.baseline = median(this.samples);
        } else {
          this.progress = clamp((12 * Math.log2(c.pitch / this.baseline)) / this.goalSemitones, 0, 1);
          if (this.progress >= 1 && !this.reached) {
            this.reached = true;
            this.reps++;
            if (this.done) return DONE('All done! 🌷');
          }
        }
      }
      if (this.reached) return { text: 'It bloomed! 🌷', color: 'green' };
      if (c.level < c.silence) return { text: 'Start low, slide up high', color: 'black' };
      return { text: 'Higher!', color: 'red' };
    }
  }

  class CountExercise {
    constructor({ total = 10 } = {}) {
      this.total = total;
      this.count = 0;
      this.inWord = false;
      this.counted = false;
      this.quietWord = false;
      this.dipSince = null;
      this.quietSince = null;
    }

    get done() {
      return this.count >= this.total;
    }

    update(c) {
      if (this.done) return DONE('You counted to 10! 🌷');
      if (c.level >= c.silence) {
        this.inWord = true;
        this.quietSince = null;
        if (!this.counted && c.level >= c.loud) {
          this.counted = true;
          this.quietWord = false;
          this.count++;
          this.dipSince = null;
        } else if (this.counted) {
          if (c.level < c.loud - 0.12) {
            if (this.dipSince === null) this.dipSince = c.now;
          } else {
            if (this.dipSince !== null && c.now - this.dipSince > 0.12 && c.level >= c.loud) {
              this.quietWord = false;
              this.count++;
            }
            this.dipSince = null;
          }
        }
      } else {
        if (this.quietSince === null) this.quietSince = c.now;
        if (this.inWord && c.now - this.quietSince > 0.06) {
          if (!this.counted) this.quietWord = true;
          this.inWord = false;
          this.counted = false;
          this.dipSince = null;
        }
      }
      if (this.done) return DONE('You counted to 10! 🌷');
      if (this.quietWord) return { text: 'A little louder!', color: 'red' };
      if (this.count === 0 && !this.inWord) return { text: 'Count out loud: 1 to 10', color: 'black' };
      return { text: `Now say ${Math.min(this.count + 1, this.total)}!`, color: 'black' };
    }
  }

  class ReadExercise {
    constructor() {
      this.index = 0;
      this.spoken = 0;
      this.loudTime = 0;
      this.success = false;
      this.message = null;
    }

    get percentLoud() {
      return this.spoken > 0 ? Math.round((100 * this.loudTime) / this.spoken) : 0;
    }

    get passage() {
      return PASSAGES[this.index];
    }

    update(c) {
      if (this.success) return { text: 'Amazing reading! 🎉', color: 'green', done: true };
      if (c.level >= c.silence) {
        this.spoken += c.dt;
        if (c.level >= c.loud) this.loudTime += c.dt;
      }
      if (c.level < c.silence) return { text: 'Read this out loud', color: 'black' };
      if (c.level < c.loud) return { text: 'A little louder!', color: 'red' };
      return { text: 'Great volume!', color: 'green' };
    }

    finish() {
      if (this.spoken <= 3) {
        this.message = "I didn't hear much. Try reading the whole story out loud.";
        return;
      }
      const score = this.loudTime / this.spoken;
      if (score >= 0.6) {
        this.success = true;
        this.message = null;
      } else {
        this.message = `Almost! ${this.percentLoud}% was loud enough. Try again a little louder.`;
        this.spoken = 0;
        this.loudTime = 0;
      }
    }

    nextStory() {
      this.index = (this.index + 1) % PASSAGES.length;
      this.spoken = 0;
      this.loudTime = 0;
      this.success = false;
      this.message = null;
    }
  }

  return { PASSAGES, LevelMonitor, AahExercise, PitchExercise, CountExercise, ReadExercise, percentile, median };
});
