// Checks the files of a release on VirusTotal, sending those it does not know yet.
// Writes virustotal.json once every file is checked. Its list of files is empty if an antivirus flags
// one of them: build.mjs only shows the links of a clean release.
// A problem here never blocks the site: it is deployed without the links.
// Usage: VIRUSTOTAL_API_KEY=... GITHUB_REPOSITORY=matryt/Orbit node site/virustotal.mjs v0.8.0
import { rmSync, writeFileSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';

const out = new URL('virustotal.json', import.meta.url);
const api = process.env.VIRUSTOTAL_API ?? 'https://www.virustotal.com/api/v3';
const github = process.env.GITHUB_API_URL ?? 'https://api.github.com';
const key = process.env.VIRUSTOTAL_API_KEY;
const pause = Number(process.env.VIRUSTOTAL_PAUSE_MS ?? 16_000); // free keys: 4 requests a minute
const MIN_ENGINES = 30; // fewer answers would prove too little
const HOUR = 3600;
const DEADLINE = Date.now() + 25 * 60_000;

const isDownload = name => /\.(exe|msi|dmg|AppImage|deb|rpm)$/.test(name);

async function call(url, options) {
  await wait(pause);
  const response = await fetch(url, { ...options, headers: { 'x-apikey': key }, signal: AbortSignal.timeout(300_000) });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`VirusTotal answered ${response.status}`);
  return (await response.json()).data;
}

const report = sha256 => call(`${api}/files/${sha256}`);

async function fromGithub(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(300_000) });
  if (!response.ok) throw new Error(`GitHub answered ${response.status}`);
  return response;
}

/** Sends a file and returns the id of its analysis. */
async function send(asset) {
  const file = await (await fromGithub(asset.browser_download_url)).blob();
  // Files over 32 MB need an address of their own.
  const url = asset.size > 32_000_000 ? await call(`${api}/files/upload_url`) : `${api}/files`;
  const form = new FormData();
  form.append('file', file, asset.name);
  return (await call(url, { method: 'POST', body: form })).id;
}

async function finished(analysis, name) {
  while ((await call(`${api}/analyses/${analysis}`))?.attributes?.status !== 'completed') {
    if (Date.now() > DEADLINE) throw new Error(`${name}: analysis still not finished`);
  }
}

async function check(asset) {
  const sha256 = asset.digest?.replace(/^sha256:/, '');
  if (!/^[0-9a-f]{64}$/.test(sha256 ?? '')) throw new Error(`${asset.name}: no SHA-256 on GitHub`);
  let data = await report(sha256);
  // A recent report may still be missing answers: only an analysis says when it is finished.
  const age = Date.now() / 1000 - (data?.attributes?.last_analysis_date ?? Infinity);
  if (!(age > HOUR)) {
    const analysis = data ? (await call(`${api}/files/${sha256}/analyse`, { method: 'POST' })).id : await send(asset);
    await finished(analysis, asset.name);
    data = await report(sha256);
  }
  const { malicious = 0, suspicious = 0, undetected = 0, harmless = 0 } = data?.attributes?.last_analysis_stats ?? {};
  const engines = malicious + suspicious + undetected + harmless;
  if (engines < MIN_ENGINES) throw new Error(`${asset.name}: only ${engines} antivirus engines answered`);
  console.log(`${asset.name}: ${malicious + suspicious} detection(s) out of ${engines}, https://www.virustotal.com/gui/file/${sha256}`);
  return { name: asset.name, sha256, flagged: malicious + suspicious > 0 };
}

rmSync(out, { force: true });
const tag = process.argv[2];
if (!key) {
  console.log('No VIRUSTOTAL_API_KEY: the site will not show VirusTotal links.');
} else {
  try {
    const response = await fromGithub(`${github}/repos/${process.env.GITHUB_REPOSITORY}/releases/tags/${tag}`);
    const files = [];
    for (const asset of (await response.json()).assets.filter(a => isDownload(a.name))) files.push(await check(asset));
    const flagged = files.filter(f => f.flagged).map(f => f.name);
    if (!files.length) throw new Error('No file found in the release');
    if (flagged.length) console.log(`::warning::VirusTotal links hidden. Flagged: ${flagged.join(', ')}`);
    const date = new Date().toISOString().slice(0, 10);
    writeFileSync(out, JSON.stringify({ version: tag.replace(/^v/, ''), date, files: flagged.length ? [] : files }, null, 2));
  } catch (error) {
    console.log(`::warning::VirusTotal links hidden. ${error.message}`);
  }
}
