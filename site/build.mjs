// Writes the English page to dist-site/ and the French one to dist-site/fr/.
// Usage: npm run site. ORBIT_VERSION sets the version offered for download (default: package.json).
// ORBIT_PREVIEW=1 builds the page published under /next/: every section, a banner, hidden from search engines.
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

const here = new URL('./', import.meta.url);
const out = new URL('../dist-site/', here);
const read = path => readFileSync(new URL(path, here), 'utf8');

const preview = process.env.ORBIT_PREVIEW === '1';
const live = 'https://orbit.mathieucuvelier.fr';
const site = preview ? `${live}/next` : live;
const version = (process.env.ORBIT_VERSION || JSON.parse(read('../package.json')).version).replace(/^v/, '');
if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`Invalid version: ${version}`);

// Interface against interface, see « Orbit corrigé face à FileZilla » in benchmarks/RAPPORT.md
const tests = [
  ['farDown', 'far', 33.2, 28.2, 'mib'],
  ['farUp', 'far', 16.0, 16.3, 'mib'],
  ['smallDown', 'near', 1188, 927, 'files'],
  ['smallUp', 'near', 1368, 1271, 'files'],
];

const charts = (lang, t) => tests.map(([name, where, orbit, filezilla, unit]) => {
  const bar = (app, n) => {
    const value = n.toLocaleString(lang, { minimumFractionDigits: unit === 'mib' ? 1 : 0 });
    const width = (n / Math.max(orbit, filezilla) * 100).toFixed(1);
    return `<div class="bar${app === 'Orbit' ? ' orbit' : ''}"><div><span>${app}</span><b>${value} ${t[unit]}</b></div><i style="width:${width}%"></i></div>`;
  };
  return `<div><h3>${t[name]}<small>${t[where]}</small></h3>${bar('Orbit', orbit)}${bar('FileZilla', filezilla)}</div>`;
}).join('\n');

// Written by virustotal.mjs, without any file if one of them was flagged.
const scan = existsSync(new URL('virustotal.json', here)) ? JSON.parse(read('virustotal.json')) : null;
const virustotal = (lang, t) => {
  if (scan?.version !== version || !scan.files.length) return '';
  const date = new Date(scan.date).toLocaleDateString(lang, { dateStyle: 'long', timeZone: 'UTC' });
  const links = scan.files.map(f => `<a href="https://www.virustotal.com/gui/file/${f.sha256}">.${f.name.split('.').pop()}</a>`);
  return `<p class="note">${t.virustotal.replace('{date}', date)} ${links.join(', ')}</p>`;
};

// `<!-- after X -->` … `<!-- /after -->`: left out until a release newer than X is offered for download.
// `<!-- preview -->` … `<!-- /preview -->`: only in the preview, which also shows every `after` section.
const newer = (a, b) => a.localeCompare(b, 'en', { numeric: true }) > 0;
const template = read('index.html')
  .replace(/<!-- after (\S+) -->\n([\s\S]*?)<!-- \/after -->\n\n/g, (_, since, html) =>
    preview || newer(version, since) ? `${html}\n` : '')
  .replace(/<!-- preview -->\n([\s\S]*?)<!-- \/preview -->\n/g, (_, html) => preview ? html : '');
const texts = { en: JSON.parse(read('en.json')), fr: JSON.parse(read('fr.json')) };
for (const key of new Set([...Object.keys(texts.en), ...Object.keys(texts.fr)])) {
  if (!texts.en[key] || !texts.fr[key]) throw new Error(`Missing translation: ${key}`);
}

const page = (lang, extra) => {
  const values = { ...texts[lang], ...extra, lang, site, live, version, charts: charts(lang, texts[lang]), virustotalLinks: virustotal(lang, texts[lang]) };
  return template.replace(/\{\{(\w+)\}\}/g, (_, key) => {
    if (values[key] === undefined) throw new Error(`Unknown key in index.html: ${key}`);
    return values[key];
  });
};

rmSync(out, { recursive: true, force: true });
mkdirSync(new URL('fr/', out), { recursive: true });
for (const path of ['img', 'fonts', 'style.css', 'main.js']) cpSync(new URL(path, here), new URL(path, out), { recursive: true });
writeFileSync(new URL('index.html', out), page('en', { root: '', livePath: '', url: `${site}/`, otherHref: 'fr/', otherLang: 'fr', otherName: 'Français' }));
writeFileSync(new URL('fr/index.html', out), page('fr', { root: '../', livePath: 'fr/', url: `${site}/fr/`, otherHref: '../', otherLang: 'en', otherName: 'English' }));
console.log(`dist-site/ written, downloads point to ${version}${preview ? ' (preview)' : ''}`);
