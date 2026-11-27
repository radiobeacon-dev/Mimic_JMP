// Download the VC toolset as an OFFLINE LAYOUT (no elevation, no registry writes).
// Used only when UAC elevation is unavailable; the portable toolchain is unpacked
// from this layout so that cargo can link MSVC targets without installing VS.
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const root = 'D:/AI_DEV/mimic-JMP';
const tmp = path.win32.join(root, '.workbuddy', 'tmp', 'vstemp');
const layout = path.win32.join(root, 'vslayout');
const logPath = path.win32.join(root, '.workbuddy', 'tmp', 'vs-layout.log');
const exe = path.win32.join(root, '.workbuddy', 'tmp', 'vs_BuildTools.exe');

fs.mkdirSync(tmp, { recursive: true });
fs.mkdirSync(layout, { recursive: true });

const args = [
  '--layout', layout,
  '--add', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64',
  '--lang', 'en-US',
  '--quiet', '--wait',
];

// The bootstrapper self-extracts into TEMP; the session's default TEMP is
// protected, so point it at a writable directory inside the workspace.
const env = Object.assign({}, process.env, { TEMP: tmp, TMP: tmp });
const logFd = fs.openSync(logPath, 'w');
console.log('START', new Date().toISOString(), 'log =', logPath);
const r = spawnSync(exe, args, { stdio: ['ignore', logFd, logFd], env, windowsHide: true });
fs.closeSync(logFd);
console.log('END', new Date().toISOString(), 'status =', r.status,
  'error =', r.error ? r.error.message : 'none');
process.exit(r.status === null ? 1 : r.status);
