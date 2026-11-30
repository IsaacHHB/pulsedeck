import { MIC_STAGES, MIC_PRESETS, MIC_DEFAULTS, MAX_USER_PRESETS, micValues, presetValues, sameValues } from './mic-processing.js';
import { askText, askChoice } from './dialogs.js';

const $ = id => document.getElementById(id);
const minus = text => String(text).replace('-', '−');
const LEVEL_FLOOR = -60, REDUCTION_RANGE = 24, HOT_DB = -3;

function formatValue(param, value) {
    if (param.key === 'pan') return value === 0 ? 'Center' : `${Math.abs(value)}% ${value < 0 ? 'left' : 'right'}`;
    if (param.unit === ':1') return `${value}:1`;
    if (param.unit === 'dB') return `${value > 0 && param.min < 0 ? '+' : ''}${minus(value)} dB`;
    if (param.unit === 'Hz') return value >= 1000 ? `${(value / 1000).toFixed(value % 1000 ? 1 : 0)} kHz` : `${value} Hz`;
    return `${minus(value)}${param.unit === '%' ? '%' : param.unit ? ` ${param.unit}` : ''}`;
}

/**
 * The Mic processing screen: presets, the stage controls generated from mic-presets.json, and meters.
 * Values live in settings.micProcessing = { preset, values }; saved presets in settings.micPresets.
 */
export function createMicUI({ engine, toast, reportError, getState, saveSettings, onChange = () => {} }) {
    const settings = () => getState().settings;
    const userPresets = () => settings().micPresets || [];
    const current = () => micValues(settings().micProcessing?.values);
    const presetId = () => settings().micProcessing?.preset || 'off';
    const run = async action => { try { return await action(); } catch (error) { reportError(error); } };

    /** Stores new values (always a new object, so the engine sees the change) and applies them live. */
    function commit(values, preset) {
        settings().micProcessing = { preset, values: micValues(values) };
        engine.applySettings(settings());
        saveSettings();
        sync();
        onChange();
    }

    /** After a manual change the strip keeps its preset only while it still matches that preset exactly. */
    function edit(patch) {
        const values = { ...current(), ...patch };
        const base = presetId() === 'off' ? null : presetValues(presetId(), userPresets());
        commit(values, base && sameValues(values, base) ? presetId() : 'custom');
    }

    function buildStages() {
        const host = $('micStages');
        host.replaceChildren();
        for (const stage of MIC_STAGES) {
            const card = document.createElement('div');
            card.className = 'control-card mic-stage'; card.dataset.stage = stage.id;
            const head = document.createElement('div'); head.className = 'control-head';
            const title = document.createElement('span'); title.textContent = stage.name;
            head.append(title);
            if (stage.toggle) {
                const toggle = document.createElement('label'); toggle.className = 'switch';
                const input = document.createElement('input');
                input.type = 'checkbox'; input.id = `mic-${stage.toggle}`; input.setAttribute('aria-label', stage.name);
                input.onchange = () => edit({ [stage.toggle]: input.checked });
                toggle.append(input, document.createElement('span'));
                head.append(toggle);
            }
            const help = document.createElement('p'); help.className = 'field-help'; help.textContent = stage.help;
            const controls = document.createElement('div'); controls.className = 'mic-stage-controls';
            for (const param of stage.params) {
                const row = document.createElement('div'); row.className = 'volume-row';
                const label = document.createElement('label'); label.htmlFor = `mic-${param.key}`; label.textContent = param.label;
                const output = document.createElement('output'); output.id = `mic-${param.key}-value`;
                row.append(label, output);
                const slider = document.createElement('input');
                slider.type = 'range'; slider.id = `mic-${param.key}`;
                slider.min = param.min; slider.max = param.max; slider.step = param.step;
                slider.setAttribute('aria-label', `${stage.name}: ${param.label}`);
                slider.oninput = () => edit({ [param.key]: Number(slider.value) });
                // Double-click returns one control to its default.
                slider.ondblclick = () => edit({ [param.key]: param.default });
                controls.append(row, slider);
            }
            card.append(head, help, controls);
            host.append(card);
        }
    }

    function fillPresets() {
        const select = $('micPreset');
        select.replaceChildren();
        const builtIn = document.createElement('optgroup'); builtIn.label = 'Presets';
        for (const preset of MIC_PRESETS) builtIn.append(new Option(preset.name, preset.id));
        select.append(builtIn);
        if (userPresets().length) {
            const mine = document.createElement('optgroup'); mine.label = 'My presets';
            for (const preset of userPresets()) mine.append(new Option(preset.name, preset.id));
            select.append(mine);
        }
        if (presetId() === 'custom') { const custom = new Option('Custom (not saved)', 'custom'); custom.disabled = true; select.append(custom); }
        select.value = presetId();
    }

    function describe() {
        const id = presetId();
        const builtIn = MIC_PRESETS.find(p => p.id === id), mine = userPresets().find(p => p.id === id);
        if (builtIn) return { name: builtIn.name, description: builtIn.description };
        if (mine) return { name: mine.name, description: 'One of your saved presets.' };
        return { name: 'Custom', description: 'Your own settings. Choose Save as preset to keep them.' };
    }

    function sync() {
        const values = current(), info = describe();
        fillPresets();
        $('micEnabled').checked = values.enabled;
        $('micView').classList.toggle('strip-off', !values.enabled);
        $('micPresetName').textContent = info.name;
        $('micPresetDescription').textContent = info.description;
        $('navMic').textContent = values.enabled ? 'On' : 'Off';
        $('micPresetDelete').hidden = !userPresets().some(p => p.id === presetId());
        for (const stage of MIC_STAGES) {
            if (stage.toggle) {
                $(`mic-${stage.toggle}`).checked = values[stage.toggle];
                document.querySelector(`.mic-stage[data-stage="${stage.id}"]`).classList.toggle('stage-off', !values[stage.toggle]);
            }
            for (const param of stage.params) {
                $(`mic-${param.key}`).value = values[param.key];
                $(`mic-${param.key}-value`).textContent = formatValue(param, values[param.key]);
            }
        }
    }

    function choosePreset(id) {
        const values = presetValues(id, userPresets());
        if (!values) return;
        // Off only switches processing off; every control keeps its value for when it is switched back on.
        if (id === 'off') { commit({ ...current(), enabled: false }, 'off'); return; }
        // A built-in preset that sets no gain keeps yours: input gain belongs to the microphone, not the sound.
        const builtIn = MIC_PRESETS.find(p => p.id === id);
        commit(builtIn && !('gain' in builtIn.values) && current().enabled ? { ...values, gain: current().gain } : values, id);
    }

    $('micPreset').onchange = () => choosePreset($('micPreset').value);
    $('micEnabled').onchange = () => {
        const on = $('micEnabled').checked, values = current();
        // Turning processing on with nothing set up starts from the gentle clean-up preset.
        if (on && presetId() === 'off' && sameValues(values, MIC_DEFAULTS)) { choosePreset('cleanup'); return; }
        // Otherwise the switch keeps the preset, so switching off and on again returns to the same sound.
        commit({ ...values, enabled: on }, on && presetId() === 'off' ? 'custom' : presetId());
    };
    $('micPresetSave').onclick = () => run(async () => {
        if (userPresets().length >= MAX_USER_PRESETS) throw new Error(`You can keep up to ${MAX_USER_PRESETS} presets. Delete one first.`);
        const answer = await askText({ eyebrow: 'Mic processing', title: 'Save as preset', label: 'Preset name', maxLength: 40, confirm: 'Save preset', help: 'Saves every control on this screen, including input gain.' });
        const name = answer?.text.trim();
        if (!name) return;
        const preset = { id: crypto.randomUUID(), name, values: current() };
        settings().micPresets = [...userPresets(), preset];
        commit(preset.values, preset.id);
        toast(`Saved “${name}”. Find it under My presets.`);
    });
    $('micPresetDelete').onclick = () => run(async () => {
        const preset = userPresets().find(p => p.id === presetId());
        if (!preset) return;
        const choice = await askChoice({ eyebrow: 'Mic processing', title: `Delete “${preset.name}”?`, message: 'The preset is removed. Your current settings stay as they are.', choices: [{ id: 'cancel', label: 'Cancel' }, { id: 'delete', label: 'Delete preset', danger: true }] });
        if (choice !== 'delete') return;
        settings().micPresets = userPresets().filter(p => p.id !== preset.id);
        commit(current(), 'custom');
    });

    const bar = (id, amount) => { $(id).style.transform = `scaleX(${Math.max(0, Math.min(1, amount))})`; };
    const level = db => (db - LEVEL_FLOOR) / -LEVEL_FLOOR;
    let hold = { input: -90, output: -90, until: 0 };

    /** Refreshes the meters. Called on the shared UI timer; does nothing while the screen is hidden. */
    function tick() {
        if ($('micView').hidden) return;
        const m = engine.micMeters();
        if (!m) {
            for (const id of ['micInFill', 'micOutFill', 'micGateFill', 'micCompFill', 'micDeessFill']) bar(id, 0);
            $('micInValue').textContent = 'Mic off';
            for (const id of ['micOutValue', 'micGateValue', 'micCompValue', 'micDeessValue']) $(id).textContent = '—';
            $('micInValue').classList.remove('hot'); $('micOutValue').classList.remove('hot');
            $('micMeterHelp').textContent = 'Connect audio or click Hear myself to see your levels. Processing runs before the voice changer, so effects get a clean, even voice.';
            return;
        }
        // Peak readouts hold their highest value for a moment so they can be read.
        const now = performance.now();
        if (now > hold.until || m.input > hold.input || m.output > hold.output) hold = { input: Math.max(m.input, now > hold.until ? -90 : hold.input), output: Math.max(m.output, now > hold.until ? -90 : hold.output), until: now + 900 };
        const reading = db => db <= -89 ? 'Silent' : `${minus(db.toFixed(0))} dB`;
        bar('micInFill', level(m.input)); bar('micOutFill', level(m.output));
        $('micInValue').textContent = reading(hold.input); $('micOutValue').textContent = m.active ? reading(hold.output) : '—';
        $('micInValue').classList.toggle('hot', hold.input > HOT_DB); $('micOutValue').classList.toggle('hot', m.active && hold.output > HOT_DB);
        const values = current();
        const reduction = (fill, label, on, db, idle) => {
            bar(fill, on ? db / REDUCTION_RANGE : 0);
            $(label).textContent = !m.active || !on ? 'Off' : db >= 0.5 ? `−${db.toFixed(0)} dB` : idle;
        };
        reduction('micDeessFill', 'micDeessValue', values.deess, m.deess, 'Idle');
        reduction('micGateFill', 'micGateValue', values.gate, m.gate, 'Open');
        reduction('micCompFill', 'micCompValue', values.comp, m.comp, 'Idle');
        $('micMeterHelp').textContent = hold.input > HOT_DB ? 'Your input is close to clipping. Lower the input gain, or the gain on the microphone itself.'
            : hold.input > -89 && hold.input < -30 ? 'Your input is low. Raise the input gain until normal speech peaks between −18 and −10 dB.'
            : m.active ? 'Speak normally: aim for input peaks between −18 and −10 dB. The yellow bars show how much each stage is turning the microphone down.'
            : 'Processing is off, so this shows your raw microphone. Choose a preset to start.';
    }

    buildStages();
    return { sync, tick, choosePreset, edit };
}
