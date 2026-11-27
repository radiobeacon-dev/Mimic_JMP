/**
 * Verify the MSVC toolchain after VS Build Tools installation.
 *
 * Modes:
 *   node tools/watch-and-verify.cjs --now     run verification immediately
 *   node tools/watch-and-verify.cjs           wait for msvc-install-result.json
 *                                           (written when the installer exits),
 *                                           then verify
 *
 * Verification = inject MSVC env (pure directory enumeration, no vcvars64.bat
 * / reg.exe) + rustc link probe + cargo check on src-tauri.
 *
 * Only the installer result JSON counts as "install finished": vcvars64.bat
 * appears early (VC toolset unpacked) while the Windows SDK is still downloading.
 * If msvc-verify-result.json already reports success, verification is skipped
 * so repeated runs never redo cargo check.
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = 'D:/AI_DEV/mimic-JMP';
const TMP = path.join(ROOT, '.workbuddy', 'tmp');
const INSTALL_RESULT = path.join(TMP, 'msvc-install-result.json');
const VERIFY_RESULT = path.join(TMP, 'msvc-verify-result.json');
const VERIFY_SCRIPT = path.join(ROOT, 'tools', 'verify-msvc.ps1');
const POWERSHELL = 'C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
const SDK_LIB_ROOT = 'C:\\Program Files (x86)\\Windows Kits\\10\\Lib';
const VS_LOG_DIR = 'C:\\Users\\radio\\AppData\\Local\\Temp';

const NOW = process.argv.includes('--now');
const MAX_WAIT_MS = 60 * 60 * 1000;
const POLL_MS = 10 * 1000;
const VERIFY_TIMEOUT_MS = 20 * 60 * 1000;
const SETTLE_MS = 30 * 1000;

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function sdkLibsReady() {
  if (!fs.existsSync(SDK_LIB_ROOT)) return false;
  try {
    for (const v of fs.readdirSync(SDK_LIB_ROOT)) {
      if (fs.existsSync(path.join(SDK_LIB_ROOT, v, 'um', 'x64', 'kernel32.lib'))) return true;
    }
  } catch (e) { /* ignore */ }
  return false;
}

function logFreshness() {
  try {
    let newest = 0;
    for (const n of fs.readdirSync(VS_LOG_DIR)) {
      if (!/^dd_.*\.log$/.test(n)) continue;
      try {
        const t = fs.statSync(path.join(VS_LOG_DIR, n)).mtimeMs;
        if (t > newest) newest = t;
      } catch (e) { /* rotated away */ }
    }
    return newest ? Math.round((Date.now() - newest) / 1000) + 's ago' : 'n/a';
  } catch (e) { return 'n/a'; }
}

function installSignal() {
  if (fs.existsSync(INSTALL_RESULT)) {
    try {
      const j = JSON.parse(fs.readFileSync(INSTALL_RESULT, 'utf8').replace(/^\uFEFF/, ''));
      if (j.success) return { done: true, why: 'result json success, exit=' + j.exitCode };
      return { done: false, fatal: true, why: 'result json FAILED, exit=' + j.exitCode + ' needsReboot=' + j.needsReboot };
    } catch (e) {
      return { done: false, why: 'result json unreadable (still being written)' };
    }
  }
  return { done: false, why: 'sdkLibs=' + sdkLibsReady() + ' | waiting for installer result json' };
}

function verifyAlreadyOk() {
  if (!fs.existsSync(VERIFY_RESULT)) return false;
  try {
    const j = JSON.parse(fs.readFileSync(VERIFY_RESULT, 'utf8').replace(/^\uFEFF/, ''));
    return j.success === true && j.cargoCheckExit === 0;
  } catch (e) { return false; }
}

(async () => {
  if (NOW) {
    console.log('[watch] --now: verifying immediately (VS installer may still be finalizing generic components)');
  } else {
    console.log('[watch] waiting for installer result json (max ' + MAX_WAIT_MS / 60000 + ' min)...');
    const t0 = Date.now();
    let why = null;
    let lastLog = 0;
    while (true) {
      const s = installSignal();
      if (s.done) { why = s.why; break; }
      if (s.fatal) { console.log('[watch] INSTALL FAILED: ' + s.why); process.exit(3); }
      const elapsed = Date.now() - t0;
      if (elapsed > MAX_WAIT_MS) {
        console.log('[watch] TIMEOUT: installer result never appeared. Nothing was verified.');
        process.exit(2);
      }
      if (elapsed - lastLog >= 60000) {
        console.log('[watch] waiting ' + Math.round(elapsed / 1000) + 's | ' + s.why + ' | VS log ' + logFreshness());
        lastLog = elapsed;
      }
      await wait(POLL_MS);
    }
    console.log('[watch] install complete: ' + why);
    await wait(SETTLE_MS);
  }

  if (verifyAlreadyOk()) {
    console.log('[watch] already verified successfully; skipping duplicate cargo check.');
    console.log(fs.readFileSync(VERIFY_RESULT, 'utf8'));
    process.exit(0);
  }

  console.log('[watch] running verification (MSVC env + rustc probe + cargo check)...');
  const r = spawnSync(
    POWERSHELL,
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', VERIFY_SCRIPT],
    { stdio: 'inherit', timeout: VERIFY_TIMEOUT_MS, windowsHide: true }
  );
  console.log('[watch] verify status = ' + r.status + (r.error ? ' err=' + r.error.message : ''));

  if (fs.existsSync(VERIFY_RESULT)) {
    console.log('[watch] === VERIFY RESULT ===');
    console.log(fs.readFileSync(VERIFY_RESULT, 'utf8'));
  } else {
    console.log('[watch] no verify result file written');
  }
  process.exit(r.status === 0 ? 0 : 1);
})().catch((e) => {
  console.error('[watch] FATAL ' + (e && e.stack ? e.stack : e));
  process.exit(1);
});
