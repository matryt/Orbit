// Runs in the page before Orbit: answers the Tauri commands with demo data instead of Rust.
// `window.__demo` lets capture.mjs freeze the transfers at a given share of the files.
(() => {
  const now = Date.now();
  const at = minutes => new Date(now - minutes * 60_000).toISOString();
  const DAY = 1440;
  const dir = (name, more) => ({ name, is_dir: true, size: 0, modified_at: at(95), permissions: 'rwxr-xr-x', ...more });
  const file = (name, size, more) => ({ name, is_dir: false, size, modified_at: at(14 * DAY), permissions: 'rw-r--r--', ...more });
  const web = { owner: 'deploy', group: 'www-data' };
  const me = { owner: 'alex', group: 'alex' };
  const common = [file('README.md', 1840), file('index.html', 4210, { modified_at: at(3 * DAY) }), file('package.json', 962), file('robots.txt', 68)];

  const remote = {
    web: {
      '/': ['etc', 'home', 'var'].map(n => dir(n)),
      '/var': [dir('log'), dir('www')],
      '/var/www': [dir('shop')],
      '/var/www/shop': [...['assets', 'config', 'logs', 'releases', 'scripts'].map(n => dir(n)), ...common].map(e => ({ ...e, ...web })),
      '/var/www/shop/config': [file('app.yaml', 230, { ...web, modified_at: at(3 * DAY) }), file('nginx.conf', 1312, web)],
    },
    s3: {
      '/': ['shop-backups', 'shop-media'].map(n => dir(n)),
      '/shop-media': [...['brand', 'campaigns', 'products', 'videos'].map(n => dir(n)), file('catalog.json', 18_432, { modified_at: at(40) }), file('robots.txt', 24)],
    },
    k8s: {
      '/': ['default', 'shop'].map(n => dir(n)),
      '/shop': ['redis-0', 'web-0', 'web-1', 'worker-0'].map(n => dir(n)),
    },
  };
  const local = {
    '/home/alex/Projects/shop': [...['campaign', 'dist', 'src'].map(n => dir(n)), ...common].map(e => ({ ...e, ...me })),
  };
  const campaign = ['banner.png', 'hero.mp4', 'poster.pdf', 'teaser.mp4'].map((n, i) => ({ relative_path: n, is_dir: false, size: [9, 21, 12, 18][i] * 1_000_000 }));
  const yaml = `# Shop front, production
server:
  host: 0.0.0.0
  port: 8080
  workers: 4

database:
  url: postgres://shop@db.internal:5432/shop
  pool: 20

cache:
  driver: redis
  ttl: 3600

features:
  new_checkout: true
  gift_cards: false
`;
  const profiles = [
    { id: 'web', name: 'Shop web', type: 'sftp', host: 'web.example.com', port: 22, username: 'deploy', authType: 'agent', folder: 'Production' },
    { id: 'k8s', name: 'Shop cluster', type: 'k8s', folder: 'Production' },
    { id: 's3', name: 'Object storage', type: 's3', endpoint: 'https://s3.example.com', allBuckets: true, region: 'eu-west-3', accessKey: 'DEMO', folder: 'Production' },
    { id: 'staging', name: 'Staging web', type: 'sftp', host: 'staging.example.com', port: 22, username: 'deploy', authType: 'agent', folder: 'Staging' },
  ].map(p => ({
    status: 'idle', isFavorite: false, confirmChanges: Boolean(window.__demoConfirm),
    ...(p.folder === 'Staging' ? { label: 'staging', labelColor: 'orange' } : { label: 'prod', labelColor: 'red' }), ...p,
  }));

  const list = (tree, path) => {
    const clean = path.length > 1 ? path.replace(/\/+$/, '') : path;
    return (tree[clean] ?? []).map(e => ({ ...e, path: `${clean === '/' ? '' : clean}/${e.name}` }));
  };
  const session = profile_id => ({ profile_id, is_elevated: false, sudo_capability: 'none' });
  const callbacks = new Map();
  let nextId = 1;
  const demo = window.__demo = { freezeAt: null, unknown: [] };

  const upload = ({ transferId, localPath, remotePath, progressTx }) => new Promise(resolve => {
    const total = campaign.find(f => localPath.endsWith(f.relative_path))?.size ?? 1_000_000;
    const speed = total / 7;
    let sent = 0, index = 0;
    const timer = setInterval(() => {
      const frozen = demo.freezeAt !== null && sent >= total * demo.freezeAt;
      sent = frozen ? sent : Math.min(total, sent + speed / 10);
      callbacks.get(progressTx.id)?.({ index: index++, message: { transfer_id: transferId, bytes_transferred: Math.round(sent), total_bytes: total, speed_bps: Math.round(speed), status: 'transferring' } });
      if (sent < total) return;
      clearInterval(timer);
      const shop = remote.web['/var/www/shop'];
      if (remotePath.includes('/campaign/') && !shop.some(e => e.name === 'campaign')) shop.push(dir('campaign', { ...web, modified_at: at(0) }));
      resolve(null);
    }, 100);
  });

  const commands = {
    load_profiles: () => profiles,
    connect_sftp: a => session(a.config.profile_id),
    connect_s3: a => session(a.config.profile_id),
    connect_k8s: a => session(a.config.profile_id),
    get_session_info: a => session(a.profileId),
    storage_list_dir: a => list(remote[a.profileId] ?? {}, a.path),
    local_list_dir: a => { const path = a.path && local[a.path] ? a.path : '/home/alex/Projects/shop'; return { current_path: path, entries: list(local, path) }; },
    local_is_dir: () => true,
    local_walk: () => ({ is_dir: true, entries: campaign }),
    storage_walk: () => [],
    storage_ensure_dir: () => null,
    storage_upload_file: upload,
    storage_read_preview: () => new TextEncoder().encode(yaml).buffer,
    storage_list_identities: () => ({ users: ['deploy', 'root'], groups: ['www-data', 'root'] }),
    get_pending_host_key_prompts: () => [],
    get_shared_sources: () => ({ sources: [], warnings: [] }),
    local_edit_list: () => [],
    history_get_settings: () => ({ enabled: false, maxEntries: 100 }),
    history_list: () => [],
    has_secret: () => true,
    check_app_update: () => ({ current_version: '', latest_version: '', has_update: false, release_name: '', release_notes: '', published_at: null, release_url: '', download_url: null, asset_name: null }),
    'plugin:event|listen': () => nextId++,
  };

  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' }, currentWebview: { windowLabel: 'main', label: 'main' } },
    transformCallback: callback => { const id = nextId++; callbacks.set(id, callback); return id; },
    unregisterCallback: id => callbacks.delete(id),
    convertFileSrc: path => path,
    invoke: async (name, args) => {
      if (commands[name]) return commands[name](args);
      if (!name.startsWith('plugin:')) demo.unknown.push(name);
      return null;
    },
  };
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: () => {} };
  window.__TAURI_OS_PLUGIN_INTERNALS__ = { eol: '\n', platform: 'linux', os_type: 'linux', family: 'unix', arch: 'x86_64', version: '', exe_extension: '' };
})();
