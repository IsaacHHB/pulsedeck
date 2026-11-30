// Installs the locally built Mac app (npm run dist:mac:local) into /Applications. Run with: npm run install:mac
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const name = require('./package.json').productName;
const built = path.join(__dirname, 'dist', 'mac-arm64', `${name}.app`);
const target = path.join('/Applications', `${name}.app`);
const staged = `${target}.installing`;
const fail = message => { console.error(message); process.exit(1); };
const running = () => spawnSync('/usr/bin/pgrep', ['-xq', name]).status === 0;

if (process.platform !== 'darwin') fail('This installs the Mac app, so it has to run on a Mac.');
if (!fs.existsSync(path.join(built, 'Contents', 'Info.plist'))) fail(`No built app at ${built}. Run "npm run dist:mac:local" first.`);

// Closing the main window leaves PulseDeck running, so ask it to quit before replacing it.
if (running()) {
    console.log(`Quitting the running copy of ${name}…`);
    spawnSync('/usr/bin/osascript', ['-e', `tell application "${name}" to quit`]);
    for (let i = 0; i < 50 && running(); i++) spawnSync('/bin/sleep', ['0.2']);
    if (running()) fail(`${name} is still running. Quit it from its menu, then run this again.`);
}

// Copy next to the destination first, then swap, so a failed copy never leaves a half-installed app.
fs.rmSync(staged, { recursive: true, force: true });
const copy = spawnSync('/usr/bin/ditto', [built, staged], { stdio: 'inherit' });
if (copy.status !== 0) { fs.rmSync(staged, { recursive: true, force: true }); fail('Could not copy the app into /Applications.'); }
fs.rmSync(target, { recursive: true, force: true });
fs.renameSync(staged, target);

const version = spawnSync('/usr/bin/defaults', ['read', path.join(target, 'Contents', 'Info'), 'CFBundleShortVersionString'], { encoding: 'utf8' }).stdout.trim();
console.log(`Installed ${name} ${version} in /Applications.`);
if (!process.argv.includes('--no-open')) spawnSync('/usr/bin/open', [target]);
