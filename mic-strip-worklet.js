/**
 * Microphone channel-strip dynamics: de-esser → noise gate → compressor.
 *
 * Mono in, mono out, sample-accurate, and no lookahead, so it adds no delay and never changes pitch or
 * duration. Each stage returns smoothly to unity gain when it is switched off. About 15 times a second
 * the processor reports peak levels and how much each stage is reducing, for the meters.
 */
const DB = 20 / Math.LN10;                 // 20·log10(x) = DB · ln(x)
const toGain = db => Math.exp(db / DB);
const smooth = (ms, rate, constants = 3) => Math.exp(-constants / (rate * Math.max(0.0001, ms / 1000)));
const KNEE = 6;

class MicStrip extends AudioWorkletProcessor {
    constructor(options) {
        super();
        this.x1 = 0; this.x2 = 0; this.y1 = 0; this.y2 = 0;       // de-esser detector filter state
        this.shelfIn = 0; this.shelfOut = 0;                      // de-esser shelf (one-pole high-pass) state
        this.deEnv = 0; this.gateEnv = 0; this.gateGain = 1; this.gateHold = 0; this.gateOpen = true;
        this.compGr = 0; this.makeup = 1;
        this.deAttack = smooth(0.5, sampleRate, 1); this.deRelease = smooth(40, sampleRate, 1);
        this.gateDetect = smooth(10, sampleRate, 1); this.makeupCoef = smooth(30, sampleRate);
        this.resetMeter(); this.sinceReport = 0;
        this.configure(options?.processorOptions || {});
        this.port.onmessage = event => this.configure(event.data);
    }

    resetMeter() { this.peakIn = 0; this.peakOut = 0; this.minGate = 1; this.minComp = 0; this.minDe = 1; }

    configure(settings) {
        const s = { ...this.settings, ...settings };
        this.settings = s;
        const num = (value, fallback) => Number.isFinite(Number(value)) ? Number(value) : fallback;
        // De-esser: a 12 dB/octave high-pass detects sibilance. The cut is a dynamic first-order high shelf
        // an octave lower: a one-pole split sums back to the input exactly, so it is transparent when idle.
        this.deOn = Boolean(s.deess);
        const amount = Math.max(0, Math.min(100, num(s.deessAmount, 40)));
        this.deThreshold = toGain(-18 - 0.26 * amount);
        this.deMax = 3 + 0.12 * amount;
        const w = 2 * Math.PI * Math.max(1000, Math.min(sampleRate * 0.45, num(s.deessFreq, 6500))) / sampleRate;
        const cos = Math.cos(w), alpha = Math.sin(w) / Math.SQRT2, a0 = 1 + alpha;
        this.b0 = (1 + cos) / 2 / a0; this.b1 = -(1 + cos) / a0; this.b2 = this.b0;
        this.a1 = -2 * cos / a0; this.a2 = (1 - alpha) / a0;
        this.shelfCoef = 1 / (1 + w / 2);
        // Gate: opens at the threshold and closes 3 dB lower, so a level near the threshold does not chatter.
        this.gateOn = Boolean(s.gate);
        this.gateOpenAt = toGain(num(s.gateThreshold, -50));
        this.gateCloseAt = this.gateOpenAt * toGain(-3);
        this.gateFloor = toGain(-Math.max(0, num(s.gateRange, 18)));
        this.gateAttack = smooth(num(s.gateAttack, 3), sampleRate);
        this.gateRelease = smooth(num(s.gateRelease, 200), sampleRate);
        this.gateHoldFrames = Math.round(sampleRate * Math.max(0, num(s.gateHold, 150)) / 1000);
        // Compressor: feed-forward with a soft knee. Attack and release are 95% times.
        this.compOn = Boolean(s.comp);
        this.compThreshold = num(s.compThreshold, -22);
        this.compSlope = 1 / Math.max(1, num(s.compRatio, 3)) - 1;
        this.compKneeStart = toGain(this.compThreshold - KNEE / 2);
        this.compAttack = smooth(num(s.compAttack, 10), sampleRate);
        this.compRelease = smooth(num(s.compRelease, 160), sampleRate);
        this.makeupTarget = this.compOn ? toGain(Math.max(0, num(s.compMakeup, 0))) : 1;
    }

    process(inputs, outputs) {
        const input = inputs[0]?.[0], output = outputs[0]?.[0];
        if (!output) return true;
        const frames = output.length;
        for (let i = 0; i < frames; i++) {
            const raw = input ? input[i] : 0;
            let x = Number.isFinite(raw) ? raw : 0;
            const level = x < 0 ? -x : x;
            if (level > this.peakIn) this.peakIn = level;

            // De-esser
            const detect = this.b0 * x + this.b1 * this.x1 + this.b2 * this.x2 - this.a1 * this.y1 - this.a2 * this.y2;
            const shelf = this.shelfCoef * (this.shelfOut + x - this.shelfIn);
            this.x2 = this.x1; this.x1 = x; this.y2 = this.y1; this.y1 = Math.abs(detect) < 1e-20 ? 0 : detect;
            this.shelfIn = x; this.shelfOut = Math.abs(shelf) < 1e-20 ? 0 : shelf;
            if (this.deOn || this.deEnv > 1e-6) {
                const hf = detect < 0 ? -detect : detect;
                this.deEnv = hf + (this.deEnv - hf) * (hf > this.deEnv ? this.deAttack : this.deRelease);
                if (this.deOn && this.deEnv > this.deThreshold) {
                    const cut = Math.min(this.deMax, 0.75 * DB * Math.log(this.deEnv / this.deThreshold));
                    const gain = toGain(-cut);
                    if (gain < this.minDe) this.minDe = gain;
                    x -= shelf * (1 - gain);
                }
            }

            // Noise gate
            const abs = x < 0 ? -x : x;
            this.gateEnv = abs > this.gateEnv ? abs : abs + (this.gateEnv - abs) * this.gateDetect;
            let target = 1;
            if (this.gateOn) {
                if (this.gateEnv > this.gateOpenAt) { this.gateOpen = true; this.gateHold = this.gateHoldFrames; }
                else if (this.gateEnv < this.gateCloseAt) { if (this.gateHold > 0) this.gateHold--; else this.gateOpen = false; }
                else if (this.gateOpen) this.gateHold = this.gateHoldFrames;
                if (!this.gateOpen) target = this.gateFloor;
            } else { this.gateOpen = true; this.gateHold = 0; }
            this.gateGain = target + (this.gateGain - target) * (target > this.gateGain ? this.gateAttack : this.gateRelease);
            if (this.gateGain < this.minGate) this.minGate = this.gateGain;
            x *= this.gateGain;

            // Compressor
            let reduce = 0;
            if (this.compOn) {
                const size = x < 0 ? -x : x;
                if (size > this.compKneeStart) {
                    const over = DB * Math.log(size) - this.compThreshold;
                    reduce = over >= KNEE / 2 ? this.compSlope * over : this.compSlope * (over + KNEE / 2) ** 2 / (2 * KNEE);
                }
            }
            this.compGr = reduce + (this.compGr - reduce) * (reduce < this.compGr ? this.compAttack : this.compRelease);
            if (this.compGr > -1e-4) this.compGr = reduce < 0 ? this.compGr : 0;
            if (this.compGr < this.minComp) this.minComp = this.compGr;
            this.makeup = this.makeupTarget + (this.makeup - this.makeupTarget) * this.makeupCoef;
            const y = x * (this.compGr < 0 ? toGain(this.compGr) : 1) * this.makeup;

            output[i] = y;
            const out = y < 0 ? -y : y;
            if (out > this.peakOut) this.peakOut = out;
        }
        this.sinceReport += frames;
        if (this.sinceReport >= sampleRate / 15) {
            this.sinceReport = 0;
            this.port.postMessage({ in: this.peakIn, out: this.peakOut, gate: this.minGate, comp: this.minComp, deess: this.minDe, open: this.gateOpen });
            this.resetMeter();
        }
        return true;
    }
}

registerProcessor('mic-strip', MicStrip);
