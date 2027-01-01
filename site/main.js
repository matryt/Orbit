{
// To change at each release. Old links keep working because GitHub keeps past releases.
const VERSION = '0.8.0';
const RELEASE = `https://github.com/matryt/Orbit/releases/download/v${VERSION}/`;

// English lives in index.html, except for the texts that only exist in this script.
const en = {
  pageTitle: document.title,
  getWin: 'Download for Windows', getMac: 'Download for macOS', getLinux: 'Download for Linux',
  copied: 'Copied',
  farDown: 'Large file, download', farUp: 'Large file, upload', far: 'Distant server, 100 ms',
  smallDown: 'Small files, download', smallUp: 'Small files, upload', near: 'Local network',
  files: 'files/s', mib: 'MiB/s',
};
const fr = {
  pageTitle: 'Orbit, client SFTP, S3 et Kubernetes',
  navFeatures: 'Fonctions', navSpeed: 'Vitesse', navDownload: 'Télécharger',
  title: 'Vos serveurs, buckets et conteneurs dans une seule fenêtre',
  lead: 'Orbit est une application de bureau pour parcourir, transférer et modifier des fichiers en SFTP, sur S3 et dans des conteneurs Kubernetes. Gratuite et open source, sur macOS, Windows et Linux.',
  getAny: 'Télécharger Orbit', getWin: 'Télécharger pour Windows', getMac: 'Télécharger pour macOS', getLinux: 'Télécharger pour Linux',
  others: 'Autres systèmes',
  altWindow: 'Orbit avec les fichiers locaux à gauche, un serveur SFTP à droite et un dossier en cours d’envoi',
  protoTitle: 'Trois types de stockage, les mêmes gestes',
  sftp: 'Mot de passe, clé SSH ou agent SSH, à travers un bastion ou un proxy si besoin. Changez les permissions et les propriétaires, ou ouvrez un terminal dans le dossier courant.',
  s3: 'AWS, Cloudflare R2, MinIO, Scaleway et autres services compatibles. Parcourez tous vos buckets depuis une seule connexion et partagez un fichier par lien temporaire.',
  k8s: 'Passez du namespace au pod puis au fichier, avec votre propre kubectl. Ouvrez un shell, suivez les logs ou redirigez un port d’un clic droit.',
  altSftp: 'Aperçu d’un fichier YAML stocké sur un serveur',
  altS3: 'Menu d’un objet S3, avec l’option de partage par lien',
  altK8s: 'Menu d’un pod Kubernetes : terminal, logs et redirection de port',
  dayTitle: 'Glissez un dossier, appuyez sur Espace pour voir un fichier',
  altDemo: 'Glisser un dossier local vers un serveur, puis afficher l’aperçu d’un fichier distant',
  f1t: 'Modifiez dans votre éditeur', f1: 'Ouvrez un fichier distant dans VS Code, Zed ou un autre éditeur. Chaque enregistrement est renvoyé, et Orbit vous prévient si la copie du serveur a changé entre-temps.',
  f2t: 'Des transferts qui reprennent', f2: 'Mettez en pause, reprenez ou relancez. Un transfert interrompu repart de là où il s’était arrêté.',
  f3t: 'Vos secrets restent dans le trousseau', f3: 'Mots de passe et clés vont dans le trousseau de macOS, Windows ou Linux, jamais dans un fichier en clair.',
  f4t: 'Des connexions partagées en équipe', f4: 'Placez la liste des connexions dans un dépôt Git, sans secrets. Chacun garde son identifiant et sa clé.',
  speedTitle: 'Aussi rapide que FileZilla en SFTP dans nos tests sous Linux',
  speedText: 'Les deux applications ont tourné à tour de rôle sur la même machine, avec leur vraie interface. Chaque fichier a été vérifié après son transfert.',
  speedMemory: 'L’interface moderne d’Orbit a un coût : jusqu’à 517 à 563 Mio de mémoire, contre 81 à 103 pour FileZilla.',
  speedLink: 'Méthode et résultats complets',
  speedNote: 'Orbit 0.8.0 en version de développement et FileZilla 3.66.5 sous Ubuntu 24.04, janvier 2027. Médianes de 3 ou 4 exécutions. Latence simulée. Petits fichiers : 5 000 fichiers de 10 Ko, 8 transferts simultanés dans les deux applications. Chaque paire de barres a sa propre échelle.',
  farDown: 'Gros fichier, réception', farUp: 'Gros fichier, envoi', far: 'Serveur éloigné, 100 ms',
  smallDown: 'Petits fichiers, réception', smallUp: 'Petits fichiers, envoi', near: 'Réseau local',
  files: 'fichiers/s', mib: 'Mio/s',
  dlTitle: 'Télécharger Orbit',
  win: 'Windows 10 et 11, 64 bits.', dlWin: 'Télécharger l’installeur', winget: 'Ou avec WinGet :',
  mac: 'Mac avec puce Apple Silicon (M1 ou plus récente).', dlMac: 'Télécharger le DMG',
  gate: 'Orbit n’a pas de certificat Apple payant, donc macOS bloque son premier lancement. Exécutez cette commande une fois après l’installation :',
  linux: '64 bits, glibc 2.35 ou plus récente (Ubuntu 22.04, Debian 12, Fedora 36).', dlLinux: 'Télécharger l’AppImage', packages: 'Ou le paquet de votre distribution :',
  copy: 'Copier', copied: 'Copié',
  verify: 'Chaque fichier est compilé publiquement par GitHub Actions et peut être vérifié.', verifyLink: 'Vérifier un téléchargement',
  foot: 'Licence MIT. Ce site n’a ni traceur ni cookie.',
  changelog: 'Nouveautés', privacy: 'Confidentialité', bug: 'Signaler un bug',
};

// Interface against interface, see « Orbit corrigé face à FileZilla » in benchmarks/RAPPORT.md
const tests = [
  ['farDown', 'far', 33.2, 28.2, 'mib'],
  ['farUp', 'far', 16.0, 16.3, 'mib'],
  ['smallDown', 'near', 1188, 927, 'files'],
  ['smallUp', 'near', 1368, 1271, 'files'],
];

const all = s => [...document.querySelectorAll(s)];
const byId = id => document.getElementById(id);
const attrs = [['alt', 'alt'], ['label', 'aria-label']];

for (const e of all('[data-t]')) en[e.dataset.t] ??= e.textContent.trim();
for (const [d, a] of attrs) for (const e of all(`[data-${d}]`)) en[e.dataset[d]] = e.getAttribute(a);

const ua = navigator.userAgent;
const os = /Android|iPhone|iPad/.test(ua) || (/Mac/.test(ua) && navigator.maxTouchPoints > 1) ? null
  : /Windows/.test(ua) ? 'win' : /Mac/.test(ua) ? 'mac' : /Linux/.test(ua) ? 'linux' : null;

for (const a of all('[data-file]')) a.href = RELEASE + a.dataset.file.replace('{v}', VERSION);
if (os) {
  const card = document.querySelector(`[data-os=${os}]`);
  card.classList.add('mine');
  byId('get').dataset.t = { win: 'getWin', mac: 'getMac', linux: 'getLinux' }[os];
  // On macOS the visitor must see the first launch command, so the button leads to it.
  if (os !== 'mac') byId('get').href = card.querySelector('.button').href;
  byId('others').hidden = false;
}

let lang, t;
const show = l => {
  lang = l;
  t = l === 'fr' ? fr : en;
  document.documentElement.lang = l;
  document.title = t.pageTitle;
  for (const e of all('[data-t]')) e.textContent = t[e.dataset.t];
  for (const [d, a] of attrs) for (const e of all(`[data-${d}]`)) e.setAttribute(a, t[e.dataset[d]]);
  document.querySelector('#download h2').textContent = `${t.dlTitle} ${VERSION}`;
  byId('lang').textContent = l === 'fr' ? 'English' : 'Français';
  byId('lang').lang = l === 'fr' ? 'en' : 'fr';
  const num = (n, unit) => n.toLocaleString(l, { minimumFractionDigits: unit === 'mib' ? 1 : 0 });
  byId('charts').innerHTML = tests.map(([name, where, orbit, filezilla, unit]) => {
    const bar = (app, n) => `<div class="bar ${app === 'Orbit' ? 'orbit' : ''}"><div><span>${app}</span><b>${num(n, unit)} ${t[unit]}</b></div><i style="width:${n / Math.max(orbit, filezilla) * 100}%"></i></div>`;
    return `<div><h3>${t[name]}<small>${t[where]}</small></h3>${bar('Orbit', orbit)}${bar('FileZilla', filezilla)}</div>`;
  }).join('');
};

let saved = null;
try { saved = localStorage.getItem('lang'); } catch {}
show(saved ?? (navigator.language.startsWith('fr') ? 'fr' : 'en'));
byId('lang').addEventListener('click', () => {
  show(lang === 'fr' ? 'en' : 'fr');
  try { localStorage.setItem('lang', lang); } catch {}
});

for (const b of all('.cmd button')) b.addEventListener('click', async () => {
  const code = b.previousElementSibling;
  try {
    await navigator.clipboard.writeText(code.textContent);
    b.textContent = t.copied;
    setTimeout(() => { b.textContent = t.copy; }, 1500);
  } catch { getSelection().selectAllChildren(code); }
});

if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
  new IntersectionObserver(([e]) => { e.isIntersecting ? e.target.play().catch(() => {}) : e.target.pause(); }, { threshold: .4 }).observe(byId('demo'));
}
}
