# Mesures de performance d'Orbit

Compare Orbit à FileZilla, `sftp` (OpenSSH) et rclone sous Linux. Résultats et analyse :
[RAPPORT.md](RAPPORT.md). Mesures brutes : `results/*.jsonl`, une ligne par exécution.

## Rejouer

À lancer en root sur une machine **jetable** : les scripts créent un compte local `bench` au mot de
passe public (joignable depuis 127.0.0.1 seulement), un dossier `/00-bench` et un tmpfs de 9 Go.
Il faut 16 Go de RAM, Docker démarré et Rust.

```sh
apt install libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev patchelf \
  openssh-server filezilla xvfb openbox xdotool x11-apps imagemagick gnome-keyring \
  dbus libsecret-tools sqlite3
# rclone 1.76.1 (version officielle, sur GitHub) dans /usr/local/bin/rclone-1.76.1

# Orbit et le programme de mesure, avec le même profil release
npm ci && npx tauri build --no-bundle
install src-tauri/target/release/orbit /usr/local/bin/orbit
(cd benchmarks/orbit-bench && CARGO_TARGET_DIR=../../src-tauri/target cargo build --release)

cd benchmarks
./servers.sh start
install ../src-tauri/target/release/orbit-bench /mnt/orbit-bench/run/
source env.sh && python3 check_relay.py    # la latence simulée est-elle juste ?
mv results results-precedents              # sinon les exécutions déjà présentes sont sautées
./run.sh                                   # ou : ./run.sh cli latency proto gui startup extra
python3 tables.py
./servers.sh stop
```

Ouvrir un dossier pendant trois transferts, sur une connexion lente (environ 1 min par commande, après
`servers.sh start`) :

```sh
source env.sh
python3 browse.py results/browse.jsonl ma-version                  # comme Orbit : une connexion SSH
python3 browse.py results/browse.jsonl ma-version --mode browse2   # navigation sur une 2e connexion
```

Orbit face à FileZilla dans leur vraie interface (environ 20 min, après `servers.sh start` et l'installation d'Orbit
ci-dessus ; un fichier de résultats neuf, sinon les nouvelles exécutions s'ajoutent aux anciennes) :

```sh
source env.sh && ./gui-session.sh
python3 versus.py results/versus-ma-version.jsonl
```

## Fichiers

| Fichier | Rôle |
|---|---|
| `servers.sh`, `dataset.py`, `env.sh` | sshd, SeaweedFS, relais et fichiers à transférer |
| `relay.rs`, `check_relay.py` | relais TCP qui retarde sans limiter le débit, et sa vérification |
| `orbit-bench/` | appelle les providers Rust d'Orbit sans l'interface ; `proto.rs` contient les prototypes d'améliorations |
| `bench.py` | débit, CPU et RAM de chaque client |
| `proto.py` | gain estimé des améliorations |
| `slow_relay.rs`, `browse.py` | relais TCP qui limite le débit, et temps d'ouverture d'un dossier pendant trois transferts |
| `gui-session.sh`, `gui.py` | transferts dans la vraie interface, démarrage, RAM au repos |
| `versus.py` | Orbit et FileZilla dans leur vraie interface, à tour de rôle sur la même machine |
| `diagnose.py` | part du rendu et du JavaScript dans la lenteur de l'interface |
| `small_files.py` | allers-retours par petit fichier selon le nombre de transferts simultanés |
| `common.py` | mesure CPU/PSS d'un arbre de processus, pilotage de FileZilla |
| `tables.py` | tableaux du rapport |

`gui.py` clique à des positions fixes, valables pour Orbit 0.7.0 : à revoir si l'interface change.

`servers.sh stop` arrête les serveurs, mais laisse le compte `bench`, le tmpfs et `/00-bench` (point de
montage) : machine jetable.
