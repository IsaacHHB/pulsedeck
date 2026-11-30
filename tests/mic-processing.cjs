/**
 * End-to-end checks for microphone processing, Bleep, Fade out, and automatic reconnection.
 * The real app runs with PULSEDECK_TEST=1 and only the hardware boundary is stubbed (see features.cjs).
 * The DSP is measured by rendering the real chain and worklet offline, and by tapping the live engine.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { launch, toneWav, press, askText, choose, pause } = require('./features.cjs');
const MIC = require('../mic-presets.json');

const checks = [];
const pass = name => { checks.push(name); console.log('PASS:', name); };
const wait = (page, fn, arg) => page.waitForFunction(fn, arg, { polling: 25 });
const settings = page => page.evaluate(() => structuredClone(window.__test.state().settings));
const slide = (page, id, value) => page.evaluate(([id, value]) => { const el = document.getElementById(id); el.value = String(value); el.dispatchEvent(new Event('input')); }, [id, value]);

async function interfaceFlow(page, dataDir) {
  await press(page, '#micNav');
  const view = await page.evaluate(() => ({
    visible: !document.querySelector('#micView').hidden, stages: [...document.querySelectorAll('.mic-stage')].map(card => card.dataset.stage),
    presets: [...document.querySelectorAll('#micPreset optgroup:first-child option')].map(option => option.value), nav: document.querySelector('#navMic').textContent,
    enabled: document.querySelector('#micEnabled').checked, sliders: document.querySelectorAll('.mic-stage input[type=range]').length
  }));
  assert.deepEqual(view, { visible: true, stages: MIC.stages.map(s => s.id), presets: MIC.presets.map(p => p.id), nav: 'Off', enabled: false, sliders: MIC.stages.flatMap(s => s.params).length });
  pass('The Mic processing screen lists every stage and preset and starts switched off');

  await page.selectOption('#micPreset', 'podmic-usb');
  let s = await settings(page);
  assert.deepEqual([s.micProcessing.preset, s.micProcessing.values.enabled, s.micProcessing.values.gain, s.micProcessing.values.comp], ['podmic-usb', true, 6, true]);
  assert.deepEqual(await page.evaluate(() => [document.querySelector('#navMic').textContent, document.querySelector('#micPresetName').textContent, document.querySelector('#micEnabled').checked, document.querySelector('#mic-gain-value').textContent, document.querySelector('#mic-comp').checked]), ['On', 'RØDE PodMic USB', true, '+6 dB', true]);
  // A built-in preset without its own gain keeps the gain already set for this microphone.
  await slide(page, 'mic-gain', 9);
  await page.selectOption('#micPreset', 'broadcast');
  s = await settings(page);
  assert.deepEqual([s.micProcessing.preset, s.micProcessing.values.gain, s.micProcessing.values.compRatio], ['broadcast', 9, 4.5]);
  await slide(page, 'mic-compThreshold', -30);
  s = await settings(page);
  assert.deepEqual([s.micProcessing.preset, s.micProcessing.values.compThreshold, await page.textContent('#mic-compThreshold-value'), await page.inputValue('#micPreset')], ['custom', -30, '−30 dB', 'custom']);
  pass('Choosing a preset sets every control, keeps the input gain, and any change afterwards is marked Custom');

  await page.click('#micPresetSave'); await askText(page, 'My voice');
  s = await settings(page);
  assert.equal(s.micPresets.length, 1);
  assert.deepEqual([s.micPresets[0].name, s.micProcessing.preset, s.micPresets[0].values.compThreshold, await page.isHidden('#micPresetDelete')], ['My voice', s.micPresets[0].id, -30, false]);
  // Switching off and on again keeps the preset.
  await page.uncheck('#micEnabled');
  s = await settings(page);
  assert.deepEqual([s.micProcessing.values.enabled, s.micProcessing.preset, await page.textContent('#navMic')], [false, s.micPresets[0].id, 'Off']);
  await page.check('#micEnabled');
  await page.waitForTimeout(500);                                          // settings are saved 200 ms after the last change
  const saved = JSON.parse(await fs.readFile(path.join(dataDir, 'library.json'), 'utf8')).settings;
  assert.deepEqual([saved.micPresets[0].name, saved.micProcessing.preset, saved.micProcessing.values.enabled, saved.micProcessing.values.gain], ['My voice', saved.micPresets[0].id, true, 9]);
  await page.click('#micPresetDelete'); await choose(page, 'delete');
  s = await settings(page);
  assert.deepEqual([s.micPresets.length, s.micProcessing.preset, s.micProcessing.values.compThreshold], [0, 'custom', -30]);
  await page.selectOption('#micPreset', 'off');
  s = await settings(page);
  assert.deepEqual([s.micProcessing.preset, s.micProcessing.values.enabled, s.micProcessing.values.compThreshold], ['off', false, -30]);
  pass('A preset can be saved, survives switching processing off and on, is written to the library, and can be deleted');
}

/** Renders the real chain and worklet offline and measures it. */
async function dspFlow(page) {
  const report = await page.evaluate(async presets => {
    const { buildMicStrip, MIC_DEFAULTS } = await import('./mic-processing.js');
    const RATE = 48000;
    async function render(values, fill, { pan = true, seconds = 1 } = {}) {
      const ctx = new OfflineAudioContext(2, RATE * seconds, RATE);
      await ctx.audioWorklet.addModule('./mic-strip-worklet.js');
      const buffer = ctx.createBuffer(1, RATE * seconds, RATE); fill(buffer.getChannelData(0));
      const source = ctx.createBufferSource(), out = ctx.createGain(); source.buffer = buffer;
      out.connect(ctx.destination);
      buildMicStrip(ctx, source, out, values, { pan }); source.start();
      const rendered = await ctx.startRendering();
      return { input: buffer.getChannelData(0), left: rendered.getChannelData(0), right: rendered.getChannelData(1) };
    }
    const tone = (hz, amplitude) => data => { for (let i = 0; i < data.length; i++) data[i] = Math.sin(2 * Math.PI * hz * i / RATE) * amplitude; };
    const voice = data => { for (let i = 0; i < data.length; i++) data[i] = 0.12 * Math.sin(2 * Math.PI * 180 * i / RATE) + 0.06 * Math.sin(2 * Math.PI * 1400 * i / RATE) + 0.03 * Math.sin(2 * Math.PI * 7000 * i / RATE); };
    const rms = (data, from = RATE / 2) => { let sum = 0; for (let i = from; i < data.length; i++) sum += data[i] * data[i]; return Math.sqrt(sum / (data.length - from)); };
    const db = (a, b) => 20 * Math.log10(a / b);
    const on = values => ({ ...MIC_DEFAULTS, enabled: true, ...values });

    const off = await render({ enabled: false }, voice);
    const idle = await render(on({}), voice);
    let offDifference = 0, idleDifference = 0;
    for (let i = 0; i < off.input.length; i++) { offDifference = Math.max(offDifference, Math.abs(off.left[i] - off.input[i])); if (i > 4800) idleDifference = Math.max(idleDifference, Math.abs(idle.left[i] - idle.input[i])); }
    const presetChecks = [];
    for (const preset of presets) {
      const result = await render({ ...MIC_DEFAULTS, ...preset.values }, voice);
      let peak = 0, finite = true;
      for (const value of result.left) { if (!Number.isFinite(value)) finite = false; peak = Math.max(peak, Math.abs(value)); }
      presetChecks.push({ id: preset.id, finite, peak, level: db(rms(result.left), rms(result.input)), balanced: Math.abs(rms(result.left) - rms(result.right)) < 1e-6 });
    }
    const measure = async (values, hz, amplitude = 0.1) => { const r = await render(on(values), tone(hz, amplitude)); return db(rms(r.left), rms(r.input)); };
    const panned = await render(on({ pan: -100 }), tone(500, 0.2));
    const half = await render(on({ pan: 50 }), tone(500, 0.2));
    return {
      offDifference, idleDifference, presetChecks,
      rumble: await measure({ hpf: true, hpfFreq: 120 }, 30), voiceBand: await measure({ hpf: true, hpfFreq: 120 }, 1000),
      lowShelf: await measure({ eq: true, eqLow: 6, eqLowFreq: 200 }, 50), midBell: await measure({ eq: true, eqMid: -6, eqMidFreq: 1000 }, 1000), highShelf: await measure({ eq: true, eqHigh: 6, eqHighFreq: 4000 }, 12000),
      eqOff: await measure({ eq: false, eqLow: 6, eqMid: 6, eqHigh: 6 }, 1000),
      exciter: await measure({ exciter: true, exciterAmount: 100, exciterFreq: 3000 }, 9000, 0.02), exciterLows: await measure({ exciter: true, exciterAmount: 100, exciterFreq: 3000 }, 200, 0.02),
      bass: await measure({ bass: true, bassAmount: 100, bassFreq: 150 }, 70, 0.02), bassHighs: await measure({ bass: true, bassAmount: 100, bassFreq: 150 }, 3000, 0.02),
      gain: await measure({ gain: 6 }, 1000), gate: await measure({ gate: true, gateThreshold: -40, gateRange: 30 }, 1000, 0.001),
      pan: { left: db(rms(panned.left), rms(panned.input)), right: rms(panned.right), halfLeft: db(rms(half.left), rms(half.input)), halfRight: db(rms(half.right), rms(half.input)) }
    };
  }, MIC.presets);
  assert.equal(report.offDifference, 0, 'Off is a straight wire');
  assert.ok(report.idleDifference < 2e-3, `Switched on with every stage off changes nothing audible (${report.idleDifference})`);
  for (const check of report.presetChecks) {
    assert.ok(check.finite && check.balanced && check.peak < 1.2, JSON.stringify(check));
    if (check.id === 'off') assert.ok(Math.abs(check.level) < 1e-6, JSON.stringify(check)); else assert.ok(check.level > -3 && check.level < 20, JSON.stringify(check));
  }
  const near = (value, target, tolerance, label) => assert.ok(Math.abs(value - target) <= tolerance, `${label}: ${value.toFixed(2)} dB, expected ${target} ± ${tolerance}`);
  assert.ok(report.rumble < -20, `high-pass removes rumble (${report.rumble.toFixed(1)} dB)`); near(report.voiceBand, 0, 0.3, 'high-pass leaves the voice');
  near(report.lowShelf, 6, 0.8, 'low shelf'); near(report.midBell, -6, 0.5, 'mid band'); near(report.highShelf, 6, 0.8, 'high shelf'); near(report.eqOff, 0, 0.1, 'equalizer off');
  assert.ok(report.exciter > 3 && report.exciter < 7, `exciter lifts highs (${report.exciter.toFixed(1)} dB)`); near(report.exciterLows, 0, 0.4, 'exciter leaves lows');
  assert.ok(report.bass > 3 && report.bass < 8, `bass enhancer lifts lows (${report.bass.toFixed(1)} dB)`); near(report.bassHighs, 0, 0.4, 'bass enhancer leaves highs');
  near(report.gain, 6, 0.1, 'input gain'); near(report.gate, -30, 1, 'gate');
  near(report.pan.left, 0, 0.1, 'hard left keeps the left level'); assert.ok(report.pan.right < 1e-6, 'hard left silences the right');
  near(report.pan.halfLeft, -6.02, 0.2, 'half right lowers the left'); near(report.pan.halfRight, 0, 0.1, 'half right keeps the right');
  pass('Off is a straight wire; every preset renders clean, finite, centered audio; each stage measures as labeled');
  return report;
}

async function connect(page, mic) {
  await page.click('#refreshDevices'); await wait(page, () => document.querySelector('#outputDevice').value === 'test-cable');
  await page.selectOption('#micDevice', mic); await page.click('#connectBtn');
  await wait(page, () => document.querySelector('#statusPill').classList.contains('live'));
}
/** Loudest frequency on a live engine node, from a large FFT. */
const dominantHz = (page, node) => page.evaluate(async node => {
  const { engine } = window.__test, ctx = engine.context;
  const analyser = ctx.createAnalyser(); analyser.fftSize = 16384; analyser.smoothingTimeConstant = 0;
  engine[node].connect(analyser);
  const until = ctx.currentTime + 0.6;
  while (ctx.currentTime < until) await new Promise(resolve => setTimeout(resolve, 20));
  const bins = new Float32Array(analyser.frequencyBinCount); analyser.getFloatFrequencyData(bins);
  engine[node].disconnect(analyser);
  let best = 0; for (let i = 1; i < bins.length; i++) if (bins[i] > bins[best]) best = i;
  return { hz: best * ctx.sampleRate / analyser.fftSize, level: bins[best] };
}, node);

async function liveFlow(page) {
  await connect(page, 'test-mic');
  assert.equal(await page.evaluate(() => window.__test.engine.strip.active), false);
  await pause(page, 300);
  const raw = await page.evaluate(() => window.__test.engine.micMeters());
  assert.ok(!raw.active && Math.abs(raw.input - -14) < 1.5, `raw microphone peak reads about −14 dB (${JSON.stringify(raw)})`);
  // Switch processing on live: a compressor with 12 dB of make-up changes the measured output.
  await page.evaluate(() => { const mic = window.__test.mic; mic.choosePreset('cleanup'); mic.edit({ gate: false, comp: true, compThreshold: -30, compRatio: 4, compMakeup: 0 }); });
  await pause(page, 500);
  const processed = await page.evaluate(() => ({ meters: window.__test.engine.micMeters(), active: window.__test.engine.strip.active, level: window.__test.engine.micLevel() }));
  assert.ok(processed.active && processed.meters.active && processed.meters.comp > 8 && processed.meters.comp < 14 && Math.abs(processed.meters.input - -14) < 1.5 && processed.meters.output < -22 && processed.level > 0, JSON.stringify(processed));
  await page.evaluate(() => window.__test.mic.edit({ compMakeup: 12 }));
  await pause(page, 400);
  const louder = await page.evaluate(() => window.__test.engine.micMeters());
  assert.ok(Math.abs(louder.output - processed.meters.output - 12) < 1, `make-up gain applies live without a rebuild (${louder.output} vs ${processed.meters.output})`);
  await press(page, '#micNav'); await pause(page, 250);
  const shown = await page.evaluate(() => ({ input: document.querySelector('#micInValue').textContent, comp: document.querySelector('#micCompValue').textContent, gate: document.querySelector('#micGateValue').textContent }));
  assert.ok(/^−1[345] dB$/.test(shown.input) && /^−\d+ dB$/.test(shown.comp) && shown.gate === 'Off', JSON.stringify(shown));
  await page.evaluate(() => window.__test.mic.choosePreset('off')); await pause(page, 300);
  const bypassed = await page.evaluate(() => ({ active: window.__test.engine.strip.active, level: window.__test.engine.micLevel(), streams: window.__test.engine.micStreams() }));
  assert.ok(!bypassed.active && bypassed.level > 0 && bypassed.streams === 1, JSON.stringify(bypassed));
  pass('Processing switches on and off on a live microphone, controls apply instantly, and the meters show input, reduction, and output');

  // Bleep: the microphone (880 Hz in tests) is replaced by a 1 kHz tone, then returns.
  await press(page, '#boardNav');
  assert.ok(Math.abs((await dominantHz(page, 'mix')).hz - 880) < 6);
  await page.dispatchEvent('#censorBtn', 'pointerdown', { button: 0, pointerId: 1 });
  await wait(page, () => document.querySelector('#censorBtn').getAttribute('aria-pressed') === 'true');
  await pause(page, 150);
  const bleep = await dominantHz(page, 'mix'), voice = await dominantHz(page, 'mic');
  assert.ok(Math.abs(bleep.hz - 1000) < 6 && voice.level < -80, JSON.stringify({ bleep, voice }));
  await page.dispatchEvent('#censorBtn', 'pointerup', { button: 0, pointerId: 1 });
  await wait(page, () => document.querySelector('#censorBtn').getAttribute('aria-pressed') === 'false');
  await pause(page, 200);
  assert.ok(Math.abs((await dominantHz(page, 'mix')).hz - 880) < 6);
  assert.equal(await page.evaluate(() => window.__test.engine.censorTone), null);
  pass('Holding Bleep replaces the live microphone with a 1 kHz tone and releasing it restores the voice');
}

async function fadeFlow(page, app, file) {
  await app.evaluate(({ dialog }, paths) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: paths }); }, [file]);
  await page.click('#importBtn'); await wait(page, () => document.querySelectorAll('.sound-pad').length === 1);
  await page.click('#fadeBtn'); await wait(page, () => (window.__toasts || []).includes('No sounds are playing.'));
  await page.evaluate(() => { document.querySelector('#fadeSeconds').value = '1'; document.querySelector('#fadeSeconds').dispatchEvent(new Event('change')); });
  await press(page, '.pad-main'); await wait(page, () => window.__test.engine.instances.size === 1 && [...window.__test.engine.instances.values()][0].state === 'playing');
  await pause(page, 150);
  // Cancel: a second click during the fade brings the sound back and keeps it playing.
  await press(page, '#fadeBtn'); await wait(page, () => document.querySelector('#fadeBtnText').textContent === 'Cancel fade');
  await pause(page, 400);
  const during = await page.evaluate(() => window.__test.engine.boardIn.gain.value);
  assert.ok(during > 0.3 && during < 0.9, `halfway through a 1 s fade the fader is partly down (${during})`);
  await press(page, '#fadeBtn'); await pause(page, 600);
  assert.deepEqual(await page.evaluate(() => [window.__test.engine.instances.size, window.__test.engine.fading, Math.round(window.__test.engine.boardIn.gain.value * 100) / 100, document.querySelector('#fadeBtnText').textContent]), [1, false, 1, 'Fade out']);
  // Complete: the sound fades to silence, stops, and the fader returns to unity for the next sound.
  await press(page, '#fadeBtn');
  await wait(page, () => window.__test.engine.instances.size === 0);
  await pause(page, 100);
  assert.deepEqual(await page.evaluate(() => [window.__test.engine.fading, document.querySelector('#fadeBtn').getAttribute('aria-pressed'), document.querySelectorAll('.sound-pad.playing').length]), [false, 'false', 0]);
  // An idle fader is not processed, so its level is read while the next sound plays.
  await press(page, '.pad-main'); await wait(page, () => [...window.__test.engine.instances.values()][0]?.state === 'playing');
  await pause(page, 200);
  assert.equal(await page.evaluate(() => window.__test.engine.boardIn.gain.value), 1);
  await press(page, '#stopAll'); await wait(page, () => window.__test.engine.instances.size === 0);
  pass('Fade out lowers every playing sound over the chosen time and stops it; clicking again during the fade brings the sound back');
}

async function reconnectFlow(page) {
  const devicechange = () => page.evaluate(() => navigator.mediaDevices.dispatchEvent(new Event('devicechange')));
  const unplug = () => page.evaluate(() => {
    window.savedDevices = window.testDevices;
    window.testDevices = window.testDevices.filter(d => d.deviceId !== 'test-mic');
    window.testTracks.at(-1).dispatchEvent(new Event('ended'));
    navigator.mediaDevices.dispatchEvent(new Event('devicechange'));
  });
  const live = () => page.evaluate(() => window.__test.engine.connected);
  assert.equal(await live(), true);
  // Headphone monitoring on the same "device" as the microphone, like a USB mic with a headphone jack.
  await page.evaluate(() => { window.testDevices = [...window.testDevices, { kind: 'audiooutput', deviceId: 'test-mic-phones', label: 'Test microphone headphones' }]; });
  await devicechange(); await wait(page, () => [...document.querySelector('#monitorDevice').options].some(o => o.value === 'test-mic-phones'));
  await page.selectOption('#monitorDevice', 'test-mic-phones'); await page.check('#monitorToggle');
  await wait(page, () => window.__test.engine.monitoring);
  await page.evaluate(() => {
    window.savedDevices = window.testDevices;
    window.testDevices = window.testDevices.filter(d => !d.deviceId.startsWith('test-mic'));
    window.testTracks.at(-1).dispatchEvent(new Event('ended'));
    navigator.mediaDevices.dispatchEvent(new Event('devicechange'));
  });
  await wait(page, () => !window.__test.engine.connected && !window.__test.engine.monitoring && !document.querySelector('#statusPill').classList.contains('live'));
  assert.equal(await page.evaluate(() => window.__test.engine.micStreams()), 0);
  await page.evaluate(() => { window.testDevices = window.savedDevices; navigator.mediaDevices.dispatchEvent(new Event('devicechange')); });
  await wait(page, () => window.__test.engine.connected && window.__test.engine.monitoring && document.querySelector('#statusPill').classList.contains('live') && document.querySelector('#monitorToggle').checked);
  assert.ok(await page.evaluate(() => window.__toasts.includes('Your devices are back. Audio reconnected.')));
  await pause(page, 200);
  assert.ok(await page.evaluate(() => window.__test.engine.micLevel() > 0 && window.__test.engine.micStreams() === 1));
  pass('Unplugging a USB microphone that is also the headphones stops the broadcast; plugging it back in restores the broadcast and monitoring');

  // A manual disconnect is never undone, and the option can be switched off.
  await page.click('#connectBtn'); await wait(page, () => !window.__test.engine.connected);
  await unplug(); await page.evaluate(() => { window.testDevices = window.savedDevices; navigator.mediaDevices.dispatchEvent(new Event('devicechange')); });
  await page.waitForTimeout(400);
  assert.equal(await live(), false);
  await page.click('#connectBtn'); await wait(page, () => window.__test.engine.connected);
  await page.uncheck('#autoReconnect');
  await unplug(); await wait(page, () => !window.__test.engine.connected);
  await page.evaluate(() => { window.testDevices = window.savedDevices; navigator.mediaDevices.dispatchEvent(new Event('devicechange')); });
  await page.waitForTimeout(400);
  assert.equal(await live(), false);
  assert.equal((await settings(page)).autoReconnect, false);
  pass('A manual disconnect stays disconnected, and reconnection can be switched off');
}

async function main() {
  const results = path.join(__dirname, '..', 'test-results');
  await fs.mkdir(results, { recursive: true });
  const dataDir = await fs.mkdtemp(path.join(results, 'mic-'));
  const loop = path.join(dataDir, 'Fade test.wav');
  await fs.writeFile(loop, toneWav(440, 20));
  const { app, page, errors } = await launch(dataDir);
  try {
    await interfaceFlow(page, dataDir);
    const dsp = await dspFlow(page);
    await liveFlow(page);
    await fadeFlow(page, app, loop);
    await reconnectFlow(page);
    assert.deepEqual(errors, []);
    const report = { passed: checks.length, checks, dsp, note: 'Hardware endpoints were stubbed; the processing chain, worklets, mixing, persistence, and UI were real.' };
    await fs.writeFile(path.join(results, 'mic-processing-report.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ passed: report.passed, checks }, null, 2));
  } finally { await app.close(); }
}
main().catch(error => {
  console.error(error);
  if (process.env.GITHUB_ACTIONS) console.log(`::error title=mic-processing.cjs failed after: ${(checks.at(-1) || 'start').slice(0, 120).replace(/[:,]/g, ' ')}::${String(error.stack || error).slice(0, 3500).replace(/%/g, '%25').replace(/\r?\n/g, '%0A')}`);
  process.exitCode = 1;
});
