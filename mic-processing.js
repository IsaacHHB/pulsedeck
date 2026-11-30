import CONFIG from './mic-presets.json' with { type: 'json' };

/**
 * Microphone channel strip, in signal order:
 *
 *   input gain → high-pass → [worklet: de-esser → gate → compressor] → 3-band EQ ─┬──────────────┬→ pan → output
 *                                                                                 ├→ exciter ────┤
 *                                                                                 └→ bass enhancer┘
 *
 * The stages and their limits are defined in mic-presets.json, which library.cjs also uses to validate
 * saved values. While the strip is off, the input is wired straight to the output and nothing runs.
 */
export const MIC_STAGES = CONFIG.stages;
export const MIC_PRESETS = CONFIG.presets;
export const MIC_PARAMS = MIC_STAGES.flatMap(stage => stage.params);
export const MIC_TOGGLES = MIC_STAGES.map(stage => stage.toggle).filter(Boolean);
export const MAX_USER_PRESETS = 24;

/** Every value with its default: the strip itself and each stage start switched off. */
export const MIC_DEFAULTS = Object.freeze({
    enabled: false,
    ...Object.fromEntries(MIC_TOGGLES.map(key => [key, false])),
    ...Object.fromEntries(MIC_PARAMS.map(param => [param.key, param.default]))
});

/** A complete, clamped set of values. Unknown keys are dropped; missing ones take `base`. */
export function micValues(values, base = MIC_DEFAULTS) {
    const source = values && typeof values === 'object' ? values : {};
    const out = { enabled: 'enabled' in source ? Boolean(source.enabled) : Boolean(base.enabled) };
    for (const key of MIC_TOGGLES) out[key] = key in source ? Boolean(source[key]) : Boolean(base[key]);
    for (const param of MIC_PARAMS) {
        const value = Number(source[param.key]);
        out[param.key] = param.key in source && Number.isFinite(value) ? Math.max(param.min, Math.min(param.max, value)) : base[param.key] ?? param.default;
    }
    return out;
}

/** Values for a built-in or saved preset, or null when the id is unknown. */
export function presetValues(id, userPresets = []) {
    const preset = MIC_PRESETS.find(p => p.id === id) || userPresets.find(p => p.id === id);
    return preset ? micValues(preset.values) : null;
}

/** True when two sets of values sound the same once switched on (the master switch itself is ignored). */
export const sameValues = (a, b) => Object.keys(MIC_DEFAULTS).every(key => key === 'enabled' || a?.[key] === b?.[key]);

// Both curves have a small-signal gain of DRIVE and saturate smoothly, so quiet speech gets a gentle
// lift and louder speech gains harmonics instead of level.
const DRIVE = 3;
const tanhCurve = Float32Array.from({ length: 2049 }, (_, i) => Math.tanh(DRIVE * (i / 1024 - 1)));
// A little even-order curvature adds the second harmonic that makes low notes read as fuller.
const bassCurve = Float32Array.from({ length: 2049 }, (_, i) => { const t = Math.tanh(DRIVE * (i / 1024 - 1)); return t + 0.25 * t * t; });

/**
 * Builds the strip between `input` and `output`. Returns { active, update, meters, dispose }.
 * `update(values)` changes every control live; only switching the whole strip on or off needs a rebuild.
 * The context must already have loaded mic-strip-worklet.js.
 */
export function buildMicStrip(ctx, input, output, values, { pan = true } = {}) {
    let current = micValues(values);
    if (!current.enabled) {
        input.connect(output);
        return { active: false, update() {}, meters: () => null, dispose() { try { input.disconnect(output); } catch { /* already disconnected */ } } };
    }
    const nodes = [];
    const own = node => { nodes.push(node); return node; };
    const gain = (value = 1) => { const node = own(ctx.createGain()); node.gain.value = value; return node; };
    const filter = type => { const node = own(ctx.createBiquadFilter()); node.type = type; node.Q.value = Math.SQRT1_2; return node; };
    const shaper = curve => { const node = own(ctx.createWaveShaper()); node.curve = curve; return node; };   // no oversampling: it would delay the parallel path

    const trim = gain(), highpass = filter('highpass');
    trim.channelCount = 1; trim.channelCountMode = 'explicit';
    const dynamics = own(new AudioWorkletNode(ctx, 'mic-strip', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1], channelCount: 1, channelCountMode: 'explicit', processorOptions: current }));
    const low = filter('lowshelf'), mid = filter('peaking'), high = filter('highshelf');
    mid.Q.value = 1;
    const sum = gain();
    const exciterBand = filter('highpass'), exciterShape = shaper(tanhCurve), exciterLevel = gain(0);
    const bassBand = filter('lowpass'), bassShape = shaper(bassCurve), bassBlock = filter('highpass'), bassLevel = gain(0);
    bassBlock.frequency.value = 35;                                                                             // removes the DC the curve adds

    for (const path of [
        [input, trim, highpass, dynamics, low, mid, high, sum],
        [high, exciterBand, exciterShape, exciterLevel, sum],
        [high, bassBand, bassShape, bassBlock, bassLevel, sum]
    ]) for (let i = 0; i < path.length - 1; i++) path[i].connect(path[i + 1]);

    let left = null, right = null;
    if (pan) {
        // Balance law: centered is unity on both sides, so adding the pan stage never changes the level.
        left = gain(); right = gain();
        const merger = own(ctx.createChannelMerger(2));
        sum.connect(left); sum.connect(right); left.connect(merger, 0, 0); right.connect(merger, 0, 1);
        merger.connect(output);
    } else sum.connect(output);

    let meter = null;
    dynamics.port.onmessage = event => { meter = event.data; };

    const apply = (immediate = false) => {
        const v = current, now = ctx.currentTime;
        const set = (param, value) => { if (immediate) param.value = value; else param.setTargetAtTime(value, now, 0.02); };
        set(trim.gain, 10 ** (v.gain / 20));
        set(highpass.frequency, v.hpf ? v.hpfFreq : 1);                              // 1 Hz: only blocks DC
        set(low.frequency, v.eqLowFreq); set(low.gain, v.eq ? v.eqLow : 0);
        set(mid.frequency, v.eqMidFreq); set(mid.gain, v.eq ? v.eqMid : 0);
        set(high.frequency, v.eqHighFreq); set(high.gain, v.eq ? v.eqHigh : 0);
        set(exciterBand.frequency, v.exciterFreq); set(exciterLevel.gain, v.exciter ? v.exciterAmount / 100 * 0.3 : 0);
        set(bassBand.frequency, v.bassFreq); set(bassLevel.gain, v.bass ? v.bassAmount / 100 * 0.35 : 0);
        if (left) { set(left.gain, Math.min(1, 1 - v.pan / 100)); set(right.gain, Math.min(1, 1 + v.pan / 100)); }
    };
    apply(true);

    return {
        active: true,
        update(next) {
            current = micValues(next, current);
            dynamics.port.postMessage(current);
            apply();
        },
        /** Latest peak levels (linear) and reductions since the previous report, or null before the first one. */
        meters: () => meter,
        dispose() {
            dynamics.port.onmessage = null;
            try { input.disconnect(trim); } catch { /* already disconnected */ }
            for (const node of nodes) node.disconnect();
        }
    };
}
