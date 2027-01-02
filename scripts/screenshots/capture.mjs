// Retakes every screenshot and the demo video of the README and the site, in both languages.
// The interface is the real one; its backend is replaced by demo-backend.js.
//
//   npm run screenshots                       (needs ffmpeg, and `npx playwright install chromium` once)
//   npm run screenshots -- --no-video         (images only)
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createServer } from 'vite';

const { chromium } = createRequire(import.meta.url)('playwright');
const root = fileURLToPath(new URL('../../', import.meta.url));
const docs = join(root, 'docs/images');
const site = join(root, 'site/img');
const backend = readFileSync(new URL('demo-backend.js', import.meta.url), 'utf8');
const font = name => readFileSync(join(root, 'site/fonts', name)).toString('base64');
const ffmpeg = (...args) => execFileSync('ffmpeg', ['-loglevel', 'error', '-y', ...args], { stdio: 'inherit' });
const encode = (...args) => promisify(execFile)('ffmpeg', ['-loglevel', 'error', '-y', ...args]);
const wait = ms => new Promise(r => setTimeout(r, ms));

// The version is hidden so that the images do not look outdated at each release.
const css = `
@font-face{font-family:"Demo Sans";src:url(data:font/woff2;base64,${font('inter-latin-wght-normal.woff2')});font-weight:100 900}
@font-face{font-family:"Demo Mono";src:url(data:font/woff2;base64,${font('jetbrains-mono-latin-wght-normal.woff2')});font-weight:100 800}
html,body,#root{font-family:"Demo Sans",sans-serif!important}
.font-mono{font-family:"Demo Mono",monospace!important}
button:has(>svg.lucide-rocket){visibility:hidden}`;

const server = await createServer({ root, server: { port: 1431, strictPort: true, hmr: false }, logLevel: 'error' });
await server.listen();
const browser = await chromium.launch();
const work = mkdtempSync(join(tmpdir(), 'orbit-shots-'));

async function open(lang, { theme = 'dark', width = 1280, height = 720, scale = 1.5, confirm = false } = {}) {
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: scale, locale: lang === 'fr' ? 'fr-FR' : 'en-US' });
  await context.addInitScript(([l, t]) => { localStorage.setItem('orbit_language', l); localStorage.setItem('orbit_theme', t); }, [lang, theme]);
  await context.addInitScript(c => { window.__demoConfirm = c; }, confirm);
  await context.addInitScript(backend);
  const page = await context.newPage();
  page.on('pageerror', e => { throw e; });
  await page.goto('http://localhost:1431/');
  await page.addStyleTag({ content: css });
  for (const name of ['Object storage', 'Shop cluster', 'Shop web']) {
    await page.getByText(name, { exact: true }).first().click();
    await wait(300);
  }
  return page;
}

const row = (page, name, pane = 'last') => page.getByText(name, { exact: true })[pane]();
async function enter(page, ...names) {
  for (const name of names) { await row(page, name).dblclick(); await wait(250); }
}
async function connect(page, name) { await page.getByText(name, { exact: true }).first().click(); await wait(300); }

/** Saves a PNG for the README (English only) and a WebP for the site. */
async function shoot(page, lang, { readme, web, crop }) {
  await wait(400);
  const unknown = await page.evaluate(() => window.__demo.unknown);
  if (unknown.length) throw new Error(`Commands missing from demo-backend.js: ${unknown}`);
  const png = join(work, `shot-${lang}.png`);
  await page.screenshot({ path: png });
  if (readme && lang === 'en') ffmpeg('-i', png, '-compression_level', '9', join(docs, readme));
  if (web) ffmpeg('-i', png, ...(crop ? ['-vf', `crop=${crop}`] : []), '-quality', '90', join(site, `${web}-${lang}.webp`));
}

async function images(lang) {
  let page = await open(lang);
  await enter(page, 'var', 'www', 'shop', 'config');
  await row(page, 'app.yaml').click();
  await page.keyboard.press('Space');
  await wait(400);
  const title = await row(page, 'app.yaml').boundingBox();
  const corner = await page.evaluate(([x, y]) => {
    let e = document.elementFromPoint(x, y);
    while (e.parentElement.getBoundingClientRect().width < innerWidth) e = e.parentElement;
    const { left, top } = e.getBoundingClientRect();
    return [left, top];
  }, [title.x + 2, title.y + 2]);
  await shoot(page, lang, { readme: 'quick-look.png', web: 'sftp', crop: `560:420:${corner.map(n => Math.round(n * 1.5)).join(':')}` });
  await page.keyboard.press('Escape');

  await connect(page, 'Object storage');
  await enter(page, 'shop-media');
  await row(page, 'catalog.json').click();
  await row(page, 'catalog.json').click({ button: 'right' });
  await shoot(page, lang, { readme: 's3.png', web: 's3', crop: '560:420:362:290' });
  await page.keyboard.press('Escape');
  await page.mouse.click(900, 650);

  await connect(page, 'Shop cluster');
  await enter(page, 'shop');
  await row(page, 'web-0').click();
  await row(page, 'web-0').click({ button: 'right' });
  await shoot(page, lang, { readme: 'kubernetes.png', web: 'kubernetes', crop: '560:420:362:60' });
  await page.context().close();

  // Wider, so that two panes have room for every column.
  page = await open(lang, { width: 1440, height: 810, scale: 4 / 3 });
  await enter(page, 'var', 'www', 'shop');
  await page.evaluate(() => { window.__demo.freezeAt = .43; });
  await page.keyboard.press('Control+b');
  await wait(400);
  await drag(page);
  await wait(4500);
  await page.mouse.move(640, 560);
  await shoot(page, lang, { readme: 'dual-pane.png', web: 'window' });
  await page.context().close();

  page = await open(lang, { scale: 2, confirm: true });
  await enter(page, 'var', 'www', 'shop');
  await page.keyboard.press('Control+b');
  await wait(400);
  await drag(page);
  await shoot(page, lang, { web: 'confirm', crop: '1040:580:760:430' });
  await page.context().close();

  if (lang !== 'en') return;
  page = await open(lang, { theme: 'light' });
  await enter(page, 'var', 'www', 'shop');
  await row(page, 'README.md').click();
  await shoot(page, lang, { readme: 'light-theme.png' });
  await page.context().close();

  page = await open(lang);
  await enter(page, 'var', 'www', 'shop');
  await row(page, 'README.md').click({ button: 'right' });
  await page.getByText(/^Permissions/).first().click();
  await shoot(page, lang, { readme: 'permissions.png' });
  await page.context().close();
}

const centre = async locator => { const b = await locator.boundingBox(); return [b.x + Math.min(b.width / 2, 40), b.y + b.height / 2]; };
const cursors = new WeakMap();
async function glide(page, [x, y], ms = 0) {
  const steps = ms ? Math.round(ms / 33) : 8;
  const [x0, y0] = cursors.get(page) ?? [600, 560];
  for (let i = 1; i <= steps; i++) {
    const k = i / steps, ease = k * k * (3 - 2 * k);
    await page.mouse.move(x0 + (x - x0) * ease, y0 + (y - y0) * ease);
    if (ms) await wait(28);
  }
  cursors.set(page, [x, y]);
}
async function drag(page, ms = 0) {
  const { width, height } = page.viewportSize();
  await glide(page, await centre(row(page, 'campaign', 'first')), ms);
  await page.mouse.down();
  await wait(ms ? 200 : 50);
  await glide(page, [width * .78, height * .7], ms * 1.6);
  await wait(ms ? 500 : 50);
  await page.mouse.up();
}

async function video(lang) {
  const page = await open(lang, { width: 1440, height: 810, scale: 1 });
  await enter(page, 'var', 'www', 'shop');
  await page.keyboard.press('Control+b');
  await page.evaluate(() => {
    const c = document.createElement('div');
    c.style.cssText = 'position:fixed;z-index:99999;left:0;top:0;pointer-events:none;will-change:transform';
    c.innerHTML = '<svg width="20" height="24" viewBox="0 0 20 24"><path d="M2 2v17l4.6-4.2 3 6.8 3-1.3-3-6.7H16z" fill="#000" stroke="#fff" stroke-width="1.5"/></svg>';
    document.body.append(c);
    addEventListener('pointermove', e => { c.style.transform = `translate(${e.clientX - 2}px,${e.clientY - 2}px)`; }, true);
  });
  cursors.set(page, [600, 560]);
  await page.mouse.move(600, 560);
  await wait(400);

  const frames = [];
  const cdp = await page.context().newCDPSession(page);
  cdp.on('Page.screencastFrame', f => {
    frames.push({ data: f.data, time: f.metadata.timestamp });
    cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => {});
  });
  await cdp.send('Page.startScreencast', { format: 'png', everyNthFrame: 1 });
  await wait(700);
  await drag(page, 800);
  await wait(8200);
  await glide(page, await centre(row(page, 'config')), 700);
  await page.mouse.dblclick(...cursors.get(page));
  await wait(700);
  await glide(page, await centre(row(page, 'app.yaml')), 500);
  await page.mouse.click(...cursors.get(page));
  await wait(500);
  await page.keyboard.press('Space');
  await wait(3200);
  const end = Date.now() / 1000;
  await cdp.send('Page.stopScreencast');
  await page.context().close();

  const folder = join(work, `video-${lang}`);
  mkdirSync(folder);
  const lines = frames.map((f, i) => {
    writeFileSync(join(folder, `${i}.png`), Buffer.from(f.data, 'base64'));
    return `file '${i}.png'\nduration ${Math.max(.001, (frames[i + 1]?.time ?? end) - f.time).toFixed(4)}`;
  });
  writeFileSync(join(folder, 'list.txt'), `${lines.join('\n')}\nfile '${frames.length - 1}.png'\n`);
  const input = ['-f', 'concat', '-i', join(folder, 'list.txt')];
  const even = 'fps=25,crop=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p';
  const jobs = [
    encode(...input, '-vf', even, '-crf', '22', '-movflags', '+faststart', join(site, `demo-${lang}.mp4`)),
    encode(...input, '-vf', even, '-c:v', 'libvpx-vp9', '-crf', '32', '-b:v', '0', '-cpu-used', '4', '-row-mt', '1', join(site, `demo-${lang}.webm`)),
    encode('-i', join(folder, '0.png'), '-quality', '88', join(site, `demo-${lang}.webp`)),
  ];
  if (lang === 'en') jobs.push(encode(...input, '-vf', 'fps=10,scale=1200:-1:flags=lanczos,split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=none:diff_mode=rectangle', join(docs, 'demo.gif')));
  await Promise.all(jobs);
}

/** Image shown when the site is shared, e.g. on LinkedIn. */
async function shareImage(lang) {
  const t = JSON.parse(readFileSync(join(root, 'site', `${lang}.json`), 'utf8'));
  const data = (path, type) => `data:${type};base64,${readFileSync(join(site, path)).toString('base64')}`;
  const page = await browser.newPage({ viewport: { width: 1200, height: 630 } });
  await page.setContent(`<style>${css}
body{margin:0;width:1200px;height:630px;overflow:hidden;position:relative;color:#fff;background:radial-gradient(circle at 900px 560px,#35378a,#0c0d12 640px)}
body>*{position:absolute;left:64px;margin:0}
b{left:150px!important;top:66px;font-size:38px;font-weight:620}
h1{text-wrap:balance;top:160px;width:1060px;font-size:58px;line-height:1.06;letter-spacing:-.03em;font-weight:650}
p{top:306px;font-size:27px;color:#c9cad3}
.w{top:376px;width:1072px;border-radius:14px;border:1px solid #ffffff30}</style>
<img src="${data('logo.svg', 'image/svg+xml')}" width="72" style="top:56px"><b>Orbit</b><h1>${t.title}</h1>
<p>SFTP, S3, Kubernetes · macOS, Windows, Linux</p><img class="w" src="${data(`window-${lang}.webp`, 'image/webp')}">`);
  await wait(300);
  await page.screenshot({ path: join(site, `share-${lang}.png`) });
  await page.close();
}

try {
  const langs = ['en', 'fr'];
  await Promise.all(langs.map(async lang => { await images(lang); await shareImage(lang); }));
  // One at a time, so that the recording stays smooth.
  if (!process.argv.includes('--no-video')) for (const lang of langs) await video(lang);
} finally {
  await browser.close();
  await server.close();
  rmSync(work, { recursive: true, force: true });
}
