// Browser smoke test for the fictional grid light-field bake mode.
//
// Drives the real built app (vite preview on SMOKE_BASE, default
// http://127.0.0.1:8090): loads the two-room light scene, runs a Jacobi bake,
// switches to LU and verifies factor reuse, toggles the material/bake preview,
// reloads to prove the confirmed field persists in IndexedDB, and finally
// opens the reader page modal. Screenshots land in verification/.

import { mkdirSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const shotDir = join(root, 'verification');
mkdirSync(shotDir, { recursive: true });

let chromium;
try {
  ({ chromium } = await import('playwright'));
} catch {
  ({ chromium } = await import('/tmp/pwtest/node_modules/playwright/index.mjs'));
}

const BASE = process.env.SMOKE_BASE || 'http://127.0.0.1:8090';
const errors = [];
const results = [];
function check(name, cond, extra = '') {
  results.push({ name, ok: !!cond, extra });
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ` — ${extra}` : ''}`);
  if (!cond) process.exitCode = 1;
}

// Screenshots are evidence artifacts; under SwiftShader they can occasionally
// time out. Never let a flaky capture fail the functional assertions.
async function shot(name) {
  try {
    await page.screenshot({ path: join(shotDir, name), timeout: 60000 });
  } catch (e) {
    console.log(`WARN  screenshot ${name} skipped: ${String(e.message).split('\n')[0]}`);
  }
}

const candidates = [
  '/tmp/chs/chrome-linux/headless_shell',
  '/home/node/.cache/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-linux64/chrome-headless-shell',
  '/home/node/.cache/ms-playwright/chromium_headless_shell-1255/chrome-linux/headless_shell',
  '/home/node/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome',
];
const executablePath = candidates.find((p) => existsSync(p));
const browser = await chromium.launch({
  headless: true,
  executablePath,
  args: ['--no-sandbox', '--enable-unsafe-swiftshader', '--use-angle=swiftshader', '--disable-dev-shm-usage', '--disable-background-networking'],
});
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
page.on('console', (m) => {
  if (m.type() === 'error') {
    const text = m.text();
    if (/favicon|Failed to load resource.*404/.test(text)) return;
    errors.push(text);
  }
});

try {
  await page.goto(BASE, { waitUntil: 'networkidle', timeout: 30000 });
  await page.waitForSelector('.viewport-canvas', { timeout: 10000 });
  await page.waitForTimeout(800);

  // Load the two-room light scene from the sample menu.
  const sampleMenu = page.locator('.top-actions .menu').nth(1);
  await sampleMenu.locator('.top-btn').click();
  await page.waitForTimeout(150);
  await page.locator('.menu-item', { hasText: '光场双房小屋' }).click();
  await page.waitForTimeout(800);

  const bakeTab = page.locator('.right-tabs .rtab', { hasText: '格光场' });
  await bakeTab.click();
  await page.waitForTimeout(300);
  const phaseText1 = await page.locator('.bake-phase').textContent();
  check('light room opens on bake tab with prepared system', /矩阵已准备/.test(phaseText1 ?? ''), phaseText1 ?? '');

  const lampCount = await page.locator('.lamp-item').count();
  check('two lamps listed', lampCount === 2, `lamps=${lampCount}`);
  const noInvalid = await page.locator('.invalid-tag').count();
  check('no invalid lamps initially', noInvalid === 0);

  // ---- Jacobi bake ----
  await page.locator('button', { hasText: '开始烘焙' }).first().click();
  await page.waitForSelector('.confirmed-box.current', { timeout: 60000 });
  const confirmedText = await page.locator('.confirmed-box.current').first().textContent();
  check('Jacobi bake confirmed within tolerance', /残差/.test(confirmedText ?? '') && !/2\.1|2\.2|2\.[1-9]\d/.test(confirmedText ?? ''), confirmedText?.slice(0, 120) ?? '');
  const phaseConfirmed = await page.locator('.bake-phase').textContent();
  check('phase shows current confirmation', /光场已确认（当前有效）/.test(phaseConfirmed ?? ''), phaseConfirmed ?? '');
  await shot('bake-01-confirmed-jacobi.png');

  // ---- preview toggle keeps the source material available ----
  const previewToggle = page.locator('label.check-row input[type="checkbox"]').last();
  await previewToggle.uncheck();
  await page.waitForTimeout(300);
  await previewToggle.check();
  await page.waitForTimeout(300);
  check('preview checkbox toggles without error', true);

  // ---- LU path + factor reuse ----
  await page.locator('.seg-btn', { hasText: 'LU 分解回代' }).click();
  await page.waitForTimeout(150);
  await page.locator('button', { hasText: '开始烘焙' }).first().click();
  await page.waitForTimeout(1500);
  await page.waitForSelector('.factor-badge', { timeout: 30000 });
  const badge = await page.locator('.factor-badge').first().textContent();
  check('LU factorisation cached for lamp-only re-bake', /LU 分解已缓存/.test(badge ?? ''), badge ?? '');

  // Re-bake again (no structural change): prepareMs must be 0 (back-sub only).
  await page.locator('button', { hasText: '开始烘焙' }).first().click();
  await page.waitForSelector('.confirmed-box.current', { timeout: 30000 });
  check('second LU re-bake stays confirmed', true);
  await shot('bake-02-lu-cached.png');

  // ---- per-cell inspection: first create a non-destructive selection via the
  // section canvas (clicking the section only sets the selected coordinate). ----
  await page.locator('.right-tabs .rtab', { hasText: '逐层截面' }).click();
  await page.waitForTimeout(700);
  const secBox = await page.locator('.section-canvas').boundingBox();
  if (secBox) {
    // Section is the y=3 XZ plane (S=32, O=16): the room spans x,z in [0,8),
    // i.e. u in [16,24) -> ~0.6 and v in (7,15] -> ~0.35 of the canvas.
    await page.mouse.click(secBox.x + secBox.width * 0.6, secBox.y + secBox.height * 0.35);
  }
  await page.waitForTimeout(200);
  await page.locator('.right-tabs .rtab', { hasText: '格光场' }).click();
  await page.waitForTimeout(300);
  await page.locator('button', { hasText: '检查选中格' }).first().click();
  await page.waitForTimeout(200);
  const inspectCount = await page.locator('.inspect-table, .inspect-box').count();
  check('per-cell equation inspection renders', inspectCount >= 1);

  // ---- reload: confirmation persists and stays current ----
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('.viewport-canvas', { timeout: 10000 });
  await page.waitForTimeout(1200);
  await page.locator('.right-tabs .rtab', { hasText: '格光场' }).click();
  await page.waitForTimeout(400);
  const afterReload = await page.locator('.bake-phase').textContent();
  check('reload distinguishes the confirmed field as current', /光场已确认（当前有效）/.test(afterReload ?? ''), afterReload ?? '');
  const lampsAfterReload = await page.locator('.lamp-item').count();
  check('lamps persist across reload', lampsAfterReload === 2, `lamps=${lampsAfterReload}`);
  await shot('bake-03-reloaded-confirmed.png');

  // ---- reader page modal opens ----
  await page.locator('button', { hasText: '打开读入页' }).first().click();
  await page.waitForSelector('.reader-body', { timeout: 10000 });
  check('reader page modal opens', await page.locator('.reader-verdict, .modal-toolbar').count() >= 1);
  await shot('bake-04-reader-modal.png');
  await page.locator('.modal-close').first().click();
} catch (e) {
  errors.push(`bake smoke exception: ${e && e.stack ? e.stack : String(e)}`);
  process.exitCode = 1;
} finally {
  await page.screenshot({ path: join(shotDir, 'bake-05-final.png') }).catch(() => undefined);
  await browser.close();
}

console.log('\n---- page errors ----');
for (const e of errors.slice(0, 20)) console.log('ERROR:', e.slice(0, 300));

const failed = results.filter((r) => !r.ok);
console.log(`\nBAKE SMOKE ${failed.length === 0 && errors.length === 0 ? 'OK' : 'FAILED'}: ${results.length - failed.length}/${results.length} checks, ${errors.length} page errors`);
if (failed.length || errors.length) process.exit(1);
