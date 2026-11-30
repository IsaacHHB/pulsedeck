const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const { Library, MIC_DEFAULTS, normalizeMicValues } = require('../library.cjs');
const MIC = require('../mic-presets.json');

const RATE = 48000;
const source = fs.readFileSync(path.join(__dirname, '../mic-strip-worklet.js'), 'utf8');

/** Runs the real worklet over `input` in 128-frame blocks, like the audio thread does. */
function render(input, settings, rate = RATE) {
  let Processor;
  const messages = [];
  vm.runInNewContext(source, { sampleRate: rate, Math, Number, Float32Array, AudioWorkletProcessor: class { constructor() { this.port = { postMessage: m => messages.push(m), onmessage: null }; } }, registerProcessor: (_, type) => { Processor = type; } });
  const strip = new Processor({ processorOptions: settings });
  const out = new Float32Array(input.length);
  for (let start = 0; start < input.length; start += 128) {
    const block = input.slice(start, start + 128), output = new Float32Array(block.length);
    strip.process([[block]], [[output]]);
    out.set(output, start);
  }
  return { out, messages, strip };
}
const sine = (hz, seconds, amplitude, rate = RATE) => Float32Array.from({ length: Math.round(rate * seconds) }, (_, i) => Math.sin(2 * Math.PI * hz * i / rate) * amplitude);
const rms = (samples, from = 0, to = samples.length) => { let sum = 0; for (let i = from; i < to; i++) sum += samples[i] * samples[i]; return Math.sqrt(sum / (to - from)); };
const db = value => 20 * Math.log10(value);
const OFF = { deess: false, gate: false, comp: false };

test('with every stage off the strip passes each sample through unchanged at several sample rates', () => {
  for (const rate of [44100, 48000, 96000]) {
    const input = sine(440, 0.5, 0.3, rate);
    assert.deepEqual(render(input, OFF, rate).out, input);
  }
});

test('the gate lowers quiet noise by its range, opens for speech-level audio, and holds before closing', () => {
  const settings = { ...OFF, gate: true, gateThreshold: -40, gateRange: 24, gateAttack: 2, gateHold: 100, gateRelease: 80 };
  const quiet = sine(300, 1, 0.002), loud = sine(300, 1, 0.2);          // −54 dBFS and −14 dBFS peaks
  const closed = render(quiet, settings).out;
  assert.ok(Math.abs(db(rms(closed, RATE / 2) / rms(quiet, RATE / 2)) + 24) < 0.5, 'quiet audio is reduced by the 24 dB range');
  const open = render(loud, settings).out;
  assert.ok(Math.abs(db(rms(open, RATE / 2) / rms(loud, RATE / 2))) < 0.1, 'loud audio passes at unity');
  // Loud for 0.3 s, then quiet: the gate stays open through the hold time, then closes.
  const input = new Float32Array(RATE); input.set(loud.subarray(0, RATE * 0.3)); input.set(quiet.subarray(0, RATE * 0.7), RATE * 0.3);
  const { out } = render(input, settings);
  const at = seconds => db(rms(out, Math.round(RATE * seconds), Math.round(RATE * (seconds + 0.02))) / rms(input, Math.round(RATE * seconds), Math.round(RATE * (seconds + 0.02))));
  assert.ok(Math.abs(at(0.36)) < 1, `still open during hold (${at(0.36).toFixed(1)} dB)`);
  assert.ok(at(0.8) < -23, `closed after release (${at(0.8).toFixed(1)} dB)`);
});

test('the compressor follows its threshold and ratio, leaves quiet audio alone, and reports the reduction', () => {
  const settings = { ...OFF, comp: true, compThreshold: -20, compRatio: 4, compAttack: 5, compRelease: 100, compMakeup: 0 };
  const loud = sine(1000, 1, 10 ** (-8 / 20));                           // 12 dB over the threshold
  const result = render(loud, settings);
  let peak = 0; for (let i = RATE / 2; i < RATE; i++) peak = Math.max(peak, Math.abs(result.out[i]));
  assert.ok(Math.abs(db(peak) - -17) < 1.2, `a −8 dB peak lands near −17 dB at 4:1 (${db(peak).toFixed(1)} dB)`);
  assert.ok(result.messages.at(-1).comp < -7 && result.messages.at(-1).comp > -10, 'the meter reports about 9 dB of reduction');
  const quiet = sine(1000, 0.5, 10 ** (-40 / 20));
  assert.deepEqual(render(quiet, settings).out, quiet);
  const boosted = render(quiet, { ...settings, compMakeup: 6 }).out;
  assert.ok(Math.abs(db(rms(boosted, RATE / 4) / rms(quiet, RATE / 4)) - 6) < 0.1, 'make-up gain raises the level by 6 dB');
});

test('the de-esser turns down sibilance and leaves the body of the voice alone', () => {
  const settings = { ...OFF, deess: true, deessAmount: 60, deessFreq: 6000 };
  const hiss = sine(8000, 0.5, 0.25), body = sine(250, 0.5, 0.25);
  assert.ok(db(rms(render(hiss, settings).out, RATE / 4) / rms(hiss, RATE / 4)) < -4, 'an 8 kHz tone is reduced by more than 4 dB');
  assert.ok(Math.abs(db(rms(render(body, settings).out, RATE / 4) / rms(body, RATE / 4))) < 0.2, 'a 250 Hz tone is unchanged');
});

test('output stays finite for bad input, and settings can change while running', () => {
  const input = sine(500, 0.5, 0.3); input[100] = NaN; input[200] = Infinity; input[300] = -Infinity;
  const { out, strip } = render(input, { deess: true, gate: true, comp: true });
  assert.ok(out.every(Number.isFinite));
  strip.port.onmessage({ data: { comp: false, gate: false, deess: false } });
  const output = new Float32Array(128);
  for (let i = 0; i < 400; i++) strip.process([[sine(500, 128 / RATE, 0.3)]], [[output]]);
  assert.ok(Math.max(...output) > 0.29 && Math.max(...output) <= 0.3001, 'returns to unity gain after the stages are switched off');
});

test('built-in presets are complete, unique, and inside the limits the controls allow', () => {
  const params = MIC.stages.flatMap(stage => stage.params), keys = new Set(['enabled', ...MIC.stages.map(s => s.toggle).filter(Boolean), ...params.map(p => p.key)]);
  assert.equal(new Set(MIC.presets.map(p => p.id)).size, MIC.presets.length);
  assert.equal(MIC.presets[0].id, 'off');
  for (const param of params) assert.ok(param.min <= param.default && param.default <= param.max && param.step > 0, param.key);
  for (const preset of MIC.presets) {
    assert.ok(preset.name && preset.description, preset.id);
    for (const [key, value] of Object.entries(preset.values)) {
      assert.ok(keys.has(key), `${preset.id}: unknown key ${key}`);
      const param = params.find(p => p.key === key);
      if (param) assert.ok(value >= param.min && value <= param.max, `${preset.id}: ${key} out of range`);
    }
    assert.deepEqual(normalizeMicValues(preset.values), { ...MIC_DEFAULTS, ...preset.values });
  }
});

test('saved microphone settings are clamped, unknown presets become custom, and old libraries start with processing off', () => {
  const library = new Library(path.join(__dirname, '..', 'test-results', 'mic-settings-unused'));
  assert.deepEqual(library.state.settings.micProcessing, { preset: 'off', values: { ...MIC_DEFAULTS } });
  library.load({ clips: [], settings: { micVolume: 80 } });
  assert.equal(library.state.settings.micProcessing.values.enabled, false);
  const id = '11111111-1111-4111-8111-111111111111';
  library.updateSettings({
    micPresets: [{ id, name: '  My voice  ', values: { enabled: true, gain: 999, comp: 'yes', nonsense: 1 } }, { id: 'not-a-uuid', name: 'x' }, { id, name: 'duplicate' }, { id: '22222222-2222-4222-8222-222222222222', name: '' }],
    micProcessing: { preset: id, values: { enabled: true, gain: 'loud', hpfFreq: 5, gateThreshold: -500, pan: 400 } }
  });
  const { micPresets, micProcessing } = library.state.settings;
  assert.equal(micPresets.length, 1);
  assert.deepEqual([micPresets[0].name, micPresets[0].values.gain, micPresets[0].values.comp, 'nonsense' in micPresets[0].values], ['My voice', 36, true, false]);
  assert.deepEqual([micProcessing.preset, micProcessing.values.gain, micProcessing.values.hpfFreq, micProcessing.values.gateThreshold, micProcessing.values.pan], [id, 0, 40, -80, 100]);
  library.updateSettings({ micPresets: [] });
  assert.equal(library.state.settings.micProcessing.preset, 'custom', 'a deleted preset no longer names the strip');
  library.updateSettings({ micProcessing: { preset: 'podcast', values: {} }, micPresets: Array.from({ length: 40 }, (_, i) => ({ id: `${String(i).padStart(8, '0')}-1111-4111-8111-111111111111`, name: `P${i}`, values: {} })), fadeSeconds: 99, autoReconnect: 0 });
  assert.deepEqual([library.state.settings.micPresets.length, library.state.settings.micProcessing.preset, library.state.settings.fadeSeconds, library.state.settings.autoReconnect], [24, 'podcast', 10, false]);
});
