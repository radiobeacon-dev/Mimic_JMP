// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Phase 2 DOE 浏览器 spike —— 在真实 Chromium 里验证 webR 预置 R 包的
 * 零联网分发路径（WORKERFS packages 挂载）。
 *
 * 回答的问题（决定 Phase 2 架构）：
 *   P1 浏览器里 webR 能否启动？（S1 只在 Node 验证过）
 *   P2 WORKERFS + packages:[{blob, metadata}] 能否把预置 library 挂载为 /rlib
 *      并让 .libPaths() 找到？（浏览器无 NODEFS，这是唯一候选正解）
 *   P3 挂载后 DOE/质量包能否真正加载并算对？（FrF2 / rsm / qcc / AlgDesign / lm）
 *   P4 数值与 Node 侧 golden 是否一致（跨运行环境一致性）
 *
 * 运行：node spike/scripts/probe_webr_browser.mjs
 * 依赖：spike/dist/webr-rlib/{rlib.data,rlib.js.metadata}（npm run r:image）
 *      + spike/node_modules/webr/dist/* 作为静态资源
 *      + 本机 Edge/Chrome（playwright-core）
 */
import { chromium } from 'playwright-core';
import { existsSync, readFileSync, mkdirSync, writeFileSync, readdirSync, statSync, createReadStream } from 'node:fs';
import { join, dirname, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..', '..');
const IMG_DIR = join(ROOT, 'spike', 'dist', 'webr-rlib');
const WEBR_DIST = join(ROOT, 'spike', 'node_modules', 'webr', 'dist');
const WEB_DIR = join(ROOT, 'spike', 'dist', 'web');
const PORT = 18420;

// ---- 前置检查 ----
const imgData = join(IMG_DIR, 'rlib.data');
const imgMeta = join(IMG_DIR, 'rlib.js.metadata');
if (!existsSync(imgData) || !existsSync(imgMeta)) {
  console.error(`[FAIL] 缺镜像：${imgData} / ${imgMeta}。先跑 npm run r:image`);
  process.exit(1);
}
const CANDIDATES = [
  process.env.EDGE_PATH,
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
].filter(Boolean);
const browserPath = CANDIDATES.find((p) => existsSync(p));
if (!browserPath) {
  console.error('[FAIL] 未找到 Edge/Chrome');
  process.exit(1);
}

/**
 * webR 0.6.1 的 webr.mjs 被 esbuild 注入了 Node 兼容头（前 6 行
 * `import { createRequire } from 'module'` 等），浏览器无 `module` 内置会直接报错。
 * 但这些注入的头在浏览器路径上完全没用到：
 *   - `require(` 全文件 0 处使用；
 *   - `worker_threads` 仅在 `h && (globalThis.Worker=...)` 里（h=Node 标志，浏览器 false）；
 *   - `__filename/__dirname` 只在 `h ? __dirname+"/" : ...` 的 Node 分支里。
 * 故浏览器版把头 6 行替换为无害的空 let 声明即可。生成干净副本到 WEB_DIR。
 */
function prepareCleanWebR() {
  mkdirSync(WEB_DIR, { recursive: true });
  const src = readFileSync(join(WEBR_DIST, 'webr.mjs'), 'utf8');
  // 用按行过滤：删除 6 行 Node 兼容头，插入无害占位。
  // 比单条正则稳健（第 6 行有尾随空格）。
  const headerMarkers = [
    /^import \{ createRequire \} from 'module';/,
    /^import \{ fileURLToPath/,
    /^import \{ dirname/,
    /^const require = createRequire\(/,
    /^var __filename = /,
    /^var __dirname = /,
  ];
  const lines = src.split('\n');
  // 找到前 6 行是否都是 header 标记
  const first6 = lines.slice(0, 6);
  if (first6.length < 6 || !first6.every((l, i) => headerMarkers[i].test(l))) {
    console.error('[FAIL] webr.mjs 未包含预期 Node 兼容头，无法安全剥离');
    process.exit(1);
  }
  const cleaned = [
    'let require = undefined; let __filename = undefined; let __dirname = undefined;',
    ...lines.slice(6),
  ].join('\n');
  writeFileSync(join(WEB_DIR, 'webr.mjs'), cleaned);
  for (const f of ['webr-worker.js', 'R.js', 'R.wasm', 'libRblas.so', 'libRlapack.so']) {
    const src = join(WEBR_DIST, f);
    if (existsSync(src)) writeFileSync(join(WEB_DIR, f), readFileSync(src));
  }
}

let pass = 0, fail = 0;
const check = (name, cond, detail = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}${detail ? ' — ' + detail : ''}`); }
  else { fail++; console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`); }
};

/**
 * 简易静态服务器。路由：
 *   /rlib/<rel>  → spike/dist/webr-rlib/<rel>       （镜像 data + metadata）
 *   /vfs/<rel>   → webr/dist/vfs/<rel>             （webR 内置 R 库，lazy FS）
 *   /<rel>       → spike/dist/web/<rel>            （剥离后的 webR 本体）
 */
async function startServer() {
  const { createServer } = await import('node:http');
  const MIME = { '.js': 'text/javascript', '.mjs': 'text/javascript', '.wasm': 'application/wasm',
    '.data': 'application/octet-stream', '.data.gz': 'application/gzip', '.gz': 'application/gzip',
    '.json': 'application/json', '.html': 'text/html', '.so': 'application/octet-stream',
    '.metadata': 'application/json' };
  const server = createServer((req, res) => {
    try {
      const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
      const path = url.pathname;
      if (path === '/index.html') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(INDEX_HTML);
        return;
      }
      let root, rel;
      if (path.startsWith('/rlib/')) { root = IMG_DIR; rel = path.slice('/rlib/'.length); }
      else if (path.startsWith('/vfs/')) { root = join(WEBR_DIST, 'vfs'); rel = path.slice('/vfs/'.length); }
      else { root = WEB_DIR; rel = path.slice(1); }
      const fp = join(root, rel);
      if (existsSync(fp) && statSync(fp).isFile()) {
        const dot = rel.lastIndexOf('.');
        const ext = dot >= 0 ? rel.slice(dot).toLowerCase() : '';
        res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
        createReadStream(fp).pipe(res);
      } else if (existsSync(fp)) {
        // webR lazy FS 会查询目录；返回空 JSON 占位
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('[]');
      } else { res.writeHead(404); res.end('not found'); }
    } catch (e) { res.writeHead(500); res.end(String(e)); }
  });
  return new Promise((resolve) => server.listen(PORT, '127.0.0.1', () => resolve(server)));
}

// ---- 页面：加载 webR 并执行核心验证 ----
// webR 的 R.js 用 `locateFile: t => baseUrl + t` 定位，默认 baseUrl 取自自身脚本路径；
// 我们显式传 baseUrl 指向 /，让 R.js / R.wasm 从根目录取。
const INDEX_HTML = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>webR browser probe</title></head>
<body><div id="status">loading</div>
<script type="module">
import { WebR } from '/webr.mjs';
const status = document.getElementById('status');
const log = [];
function out(s){ log.push(s); status.textContent = s; window.__log = log; }
async function main(){
  try {
    out('webR init...');
    const webR = new WebR({ baseUrl: '/' });
    await webR.init();
    out('webR ready, mounting WORKERFS...');
    const metaRes = await fetch('/rlib/rlib.js.metadata');
    const metadata = await metaRes.json();
    const dataRes = await fetch('/rlib/rlib.data');
    let dataBuf = await dataRes.arrayBuffer();
    if (metadata.gzip) {
      dataBuf = await new Response(new Blob([dataBuf]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
    }
    const blob = new Blob([dataBuf]);
    await webR.FS.mkdir('/rlib');
    await webR.FS.mount('WORKERFS', { packages: [{ blob, metadata }] }, '/rlib');
    out('WORKERFS mounted, setting libPaths...');
    await webR.evalRVoid('.libPaths(c("/rlib", .libPaths()))');
    out('libPaths set, running checks...');
    const r = await webR.evalRString(\`
      local({
        f <- function(code) {
          tryCatch({ eval(parse(text=code)); "OK" }, error=function(e) paste("ERR:", conditionMessage(e)))
        }
        fit <- lm(mpg~wt, mtcars)
        cf <- coef(fit)
        # B2/B3: qcc 确定性数据（seed=2026）
        suppressMessages(library(qcc))
        set.seed(2026)
        y <- rnorm(125, mean=74, sd=0.005)
        g <- qcc.groups(y, rep(1:25, each=5))
        obj <- qcc(g, type="xbar", plot=FALSE)
        invisible(capture.output(pc <- process.capability(obj, spec.limits=c(73.99,74.01))))
        idx <- pc$indices; rn <- rownames(idx)
        pick <- function(pat) as.numeric(idx[grep(pat, rn)[1], "Value"])
        # B4: AlgDesign 闭环（seed=42）
        suppressMessages(library(AlgDesign))
        set.seed(42)
        cand <- gen.factorial(levels=c(3,3,3), nVars=3, varNames=c("A","B","C"))
        des <- optFederov(~ quad(A,B,C), cand, nTrials=14, criterion="D")
        d <- des$design
        d$y <- 10 + 2*d$A - 1.5*d$B + 0.8*d$A*d$B - 0.6*d$C^2 + rnorm(nrow(d), 0, 0.3)
        fit2 <- lm(y ~ A + B + C + A:B + A:C + B:C + I(A^2) + I(B^2) + I(C^2), data=d)
        cf2 <- coef(fit2)
        paste(
          sprintf("FrF2=%s", f("suppressMessages(library(FrF2)); FrF2(16,7)")),
          sprintf("rsm=%s", f("suppressMessages(library(rsm)); rsm::ccd(2)")),
          sprintf("qcc=%s", f("suppressMessages(library(qcc)); qcc.groups(1:10, rep(1:2,each=5))")),
          sprintf("AlgDesign=%s", f("suppressMessages(library(AlgDesign)); gen.factorial(2,2)")),
          sprintf("lm=%.6f/%.6f", cf[1], cf[2]),
          sprintf("qcc_xbar_lcl=%.9f", obj$limits[1]),
          sprintf("qcc_xbar_ucl=%.9f", obj$limits[2]),
          sprintf("qcc_cp=%.9f", pick("^Cp$")),
          sprintf("qcc_cpk=%.9f", pick("Cp_k|Cpk")),
          sprintf("doe_rank=%d", fit2$rank),
          sprintf("doe_r2=%.6f", summary(fit2)$r.squared),
          sprintf("doe_A=%.6f", unname(cf2["A"])),
          sprintf("doe_B=%.6f", unname(cf2["B"])),
          sprintf("libpaths=%s", paste(.libPaths(), collapse="|")),
          sprintf("n_pkgs=%d", length(installed.packages()[,"Package"])),
          sprintf("rlib_fr_files=%d", length(list.files("/rlib/FrF2", recursive=TRUE))),
          sep="\\n"
        )
      })
    \`);
    out('checks done');
    return r;
  } catch(e) {
    out('ERROR: ' + e.message);
    return 'ERROR: ' + e.message;
  }
}
main().then(r => { window.__result = r; });
</script></body></html>`;

async function main() {
  prepareCleanWebR();
  const server = await startServer();
  const browser = await chromium.launch({
    executablePath: browserPath,
    args: ['--no-sandbox', '--disable-gpu', '--enable-features=SharedArrayBuffer'],
  });
  const page = await browser.newPage();
  page.on('console', (m) => { if (m.type() === 'error') console.log('  [page-err]', m.text()); });
  page.on('pageerror', (e) => console.log('  [pageerror]', e.message));
  page.on('requestfailed', (r) => console.log('  [req-fail]', r.url(), r.failure()?.errorText));
  page.on('response', (r) => { if (r.status() >= 400) console.log('  [resp]', r.status(), r.url()); });
  await page.goto(`http://127.0.0.1:${PORT}/index.html`);

  await page.waitForFunction(() => window.__result !== undefined, { timeout: 180000 });
  const result = await page.evaluate(() => window.__result);

  await browser.close();
  server.close();

  console.log('\n=== 浏览器 webR 结果 ===');
  console.log(result);

  const lines = String(result).split('\n').filter((l) => l.includes('='));
  const f = Object.fromEntries(lines.map((l) => { const i = l.indexOf('='); return [l.slice(0, i).trim(), l.slice(i + 1).trim()]; }));
  check('P1 浏览器 webR 启动并完成初始化', !/ERROR/.test(String(result)), String(result).slice(0, 60));
  check('P2 WORKERFS 挂载成功且 /rlib 在 libPaths', (f.libpaths || '').includes('/rlib'), f.libpaths);
  check('P3a FrF2 可加载', (f.FrF2 || '').startsWith('OK'), f.FrF2);
  check('P3b rsm 可加载', (f.rsm || '').startsWith('OK'), f.rsm);
  check('P3c qcc 可加载', (f.qcc || '').startsWith('OK'), f.qcc);
  check('P3d AlgDesign 可加载', (f.AlgDesign || '').startsWith('OK'), f.AlgDesign);
  check('P4 lm(mpg~wt) 数值与 golden 一致', /37\.285126\s*\/\s*-5\.344472/.test(f.lm || ''), f.lm);
  // 数值与 Node 侧 R8 golden 逐位对齐（跨运行环境一致性）
  check('P5 qcc X̄-R 控制限与 Node golden 一致', /73\.992832754/.test(f.qcc_xbar_lcl || '') && /74\.006445508/.test(f.qcc_xbar_ucl || ''), `LCL=${f.qcc_xbar_lcl}, UCL=${f.qcc_xbar_ucl}`);
  check('P5b Cp/Cpk 与 Node golden 一致', /0\.657050884/.test(f.qcc_cp || '') && /0\.633339956/.test(f.qcc_cpk || ''), `Cp=${f.qcc_cp}, Cpk=${f.qcc_cpk}`);
  check('P5c DOE 闭环 rank/R²/系数与 Node golden 一致', String(f.doe_rank) === '10' && /0\.997839/.test(f.doe_r2 || '') && /1\.947786/.test(f.doe_A || '') && /-1\.585402/.test(f.doe_B || ''), `rank=${f.doe_rank}, R²=${f.doe_r2}, Â=${f.doe_A}, B̂=${f.doe_B}`);
  check('P3e 预置包数量 > 20', Number(f.n_pkgs) > 20, `n_pkgs=${f.n_pkgs}`);

  console.log(`\n=== 结论: ${fail === 0 ? 'GO' : 'NO-GO'} | ${pass} 通过 / ${fail} 失败 ===`);
  const report = { spike: 'probe_webr_browser', verdict: fail === 0 ? 'GO' : 'NO-GO', pass, fail, result: f };
  mkdirSync(join(ROOT, 'spike', 'results'), { recursive: true });
  writeFileSync(join(ROOT, 'spike', 'results', 'probe_webr_browser.json'), JSON.stringify(report, null, 2));
  process.exit(fail === 0 ? 0 : 1);
}
main().catch((e) => { console.error(e); process.exit(1); });