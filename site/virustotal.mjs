// Checks the files of a release on VirusTotal, sending those it does not know yet.
// Writes virustotal.json only if no antivirus flags any of them; build.mjs then shows the links.
// A problem here never blocks the site: it is deployed without the links.
// Usage: VIRUSTOTAL_API_KEY=... GITHUB_REPOSITORY=matryt/Orbit node site/virustotal.mjs v0.8.0
import { rmSync, writeFileSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';

const out = new URL('virustotal.json', import.meta.url);
const api = process.env.VIRUSTOTAL_API ?? 'https://www.virustotal.com/api/v3';
const github = process.env.GITHUB_API_URL ?? 'https://api.github.com';
const key = process.env.VIRUSTOTAL_API_KEY;
const pause = Number(process.env.VIRUSTOTAL_PAUSE_MS ?? 16_000); // free keys: 4 requests a minute
const MIN_ENGINES = 30; // fewer answers means that the analysis is not complete
const DEADLINE = Date.now() + 25 * 60_000;

const isDownload = name => /\.(exe|dmg|AppImage|deb|rpm)$/.test(name);

async function call(url, options) {
  await wait(pause);
  const response = await fetch(url, { ...options, headers: { 'x-apikey': key }, signal: AbortSignal.timeout(300_000) });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`VirusTotal answered ${response.status}`);
  return (await response.json()).data;
}

const report = sha256 => call(`${api}/files/${sha256}`);

async function send(asset) {
  const file = await (await fetch(asset.browser_download_url)).blob();
  // Files over 32 MB need an address of their own.
  const url = asset.size > 32_000_000 ? await call(`${api}/files/upload_url`) : `${api}/files`;
  const form = new FormData();
  form.append('file', file, asset.name);
  await call(url, { method: 'POST', body: form });
}

async function check(asset) {
  const sha256 = asset.digest?.replace(/^sha256:/, '');
  if (!/^[0-9a-f]{64}$/.test(sha256 ?? '')) throw new Error(`${asset.name}: no SHA-256 on GitHub`);
  let data = await report(sha256);
  if (!data) await send(asset);
  for (;;) {
    const { malicious = 0, suspicious = 0, undetected = 0, harmless = 0 } = data?.attributes?.last_analysis_stats ?? {};
    const engines = malicious + suspicious + undetected + harmless;
    if (malicious + suspicious > 0 || engines >= MIN_ENGINES) {
      console.log(`${asset.name}: ${malicious + suspicious} detection(s) out of ${engines}, https://www.virustotal.com/gui/file/${sha256}`);
      return { name: asset.name, sha256, flagged: malicious + suspicious > 0 };
    }
    if (Date.now() > DEADLINE) throw new Error(`${asset.name}: analysis still not finished`);
    await wait(pause);
    data = await report(sha256);
  }
}

rmSync(out, { force: true });
const tag = process.argv[2];
if (!key) {
  console.log('No VIRUSTOTAL_API_KEY: the site will not show VirusTotal links.');
} else {
  try {
    const response = await fetch(`${github}/repos/${process.env.GITHUB_REPOSITORY}/releases/tags/${tag}`);
    if (!response.ok) throw new Error(`GitHub answered ${response.status}`);
    const files = [];
    for (const asset of (await response.json()).assets.filter(a => isDownload(a.name))) files.push(await check(asset));
    const flagged = files.filter(f => f.flagged).map(f => f.name);
    if (flagged.length || !files.length) console.log(`::warning::VirusTotal links hidden. Flagged: ${flagged.join(', ') || 'no file found'}`);
    else writeFileSync(out, JSON.stringify({ version: tag.replace(/^v/, ''), date: new Date().toISOString().slice(0, 10), files }, null, 2));
  } catch (error) {
    console.log(`::warning::VirusTotal links hidden. ${error.message}`);
  }
}
