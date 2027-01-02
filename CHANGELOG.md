# Changelog

Toutes les modifications notables apportées au projet Orbit sont documentées dans ce fichier.

Le format est basé sur [Keep a Changelog](https://keepachangelog.com/fr/1.1.0/),
et ce projet adhère à [Semantic Versioning](https://semver.org/lang/fr/).

## [Non publié]

### 🚀 Nouveautés

* **Nouveau logo** : Orbit a sa propre icône sur macOS, Windows et Linux, à la place de celle de Tauri.

* **Labels et confirmation par connexion** :
  - Chaque connexion peut porter un label coloré, par exemple « prod » en rouge, visible dans la barre latérale et au-dessus des fichiers.
  - Option « Confirmer avant de modifier » : Orbit demande confirmation avant d'envoyer, de copier ou d'éditer un fichier sur cette connexion, une seule fois par lot.
  - Les fenêtres de création, de renommage, de suppression et de permissions rappellent la connexion concernée.
  - Les profils partagés acceptent ces réglages (`label`, `labelColor`, `confirmChanges`), et chacun peut les personnaliser.

* **Buckets S3 chiffrés avec rclone (`crypt`)** :
  - Nouvelle option « Chiffré avec rclone (crypt) » des connexions S3 : les noms et les contenus sont déchiffrés sur l'ordinateur pour la navigation, l'aperçu, le calcul de taille et le téléchargement (avec pause et reprise).
  - Lecture seule : envoi, création, renommage, copie, suppression, édition locale et liens de partage sont désactivés.
  - Réglages `crypt` par défaut uniquement (`filename_encryption = standard`, `directory_name_encryption = true`, `filename_encoding = base32`), sur un bucket entier.
  - Les deux mots de passe (`password` et `password2`) sont conservés dans le trousseau du système. Un mot de passe incorrect affiche une erreur au lieu d'un dossier vide.

* **Aperçu des images** :
  - L'aperçu rapide affiche les images jusqu'à 32 Mo (JPEG, PNG, WebP, GIF, AVIF, SVG...), en local comme sur toutes les connexions, buckets chiffrés avec rclone compris. Les formats pris en charge dépendent du système : HEIC ne s'affiche que sur macOS.

* **Reprise des transferts Kubernetes** : après une coupure réseau, les envois et téléchargements sont relancés automatiquement et reprennent là où ils s'étaient arrêtés, comme en SFTP et en S3, au lieu de repartir de zéro. Si le pod a été recréé ou le fichier modifié entre-temps, le transfert recommence au début.

### 🐛 Corrections

* **Listes de fichiers** : dans une fenêtre étroite, les permissions, les dates et la barre du bas ne passent plus à la ligne. La colonne des permissions est plus large, et sa valeur complète s'affiche au survol.

## [0.8.0] - 2027-01-01

### 🚀 Nouveautés

* **Interface en anglais** :
  - Orbit est entièrement disponible en français et en anglais, y compris les erreurs SFTP, S3 et terminal, les avertissements des sources partagées et de l'import `~/.ssh/config`.
  - La langue suit celle du système (anglais si elle n'est ni l'une ni l'autre) et se choisit dans les Réglages, section « Général ».

* **Connexions Kubernetes (via `kubectl`)** :
  - Nouveau type de connexion « Kubernetes » qui s'appuie sur le `kubectl` et le kubeconfig de l'utilisateur (contexte, namespace, fichier kubeconfig et chemin de `kubectl` facultatifs) : les plugins d'authentification (EKS, GKE, OIDC...) fonctionnent comme dans un terminal.
  - Le cluster se parcourt comme des dossiers : namespaces, pods, conteneurs, puis le système de fichiers de chaque conteneur. Aperçu, envoi, téléchargement, édition locale, création, renommage, copie, suppression et permissions fonctionnent dans les conteneurs (shell `sh` requis : GNU coreutils et BusyBox sont pris en charge, pas les images « distroless »).
  - Menu clic droit sur un pod ou un conteneur : terminal (`kubectl exec`), suivi des logs (`kubectl logs -f`) et port-forward (`kubectl port-forward`, lié à `127.0.0.1`), ouverts dans le terminal externe.
  - Message dédié quand la session Teleport (`tsh`) a expiré ou que le proxy Teleport est injoignable ; plus généralement, l'échec d'un plugin d'identifiants du kubeconfig n'est plus présenté comme un serveur injoignable.
  - Terminal Windows (repli PowerShell) : les apostrophes typographiques des arguments sont échappées, pour les connexions SSH comme Kubernetes.
  - Les chemins kubectl et kubeconfig d'un profil Kubernetes ne sont jamais repris d'un fichier partagé ni d'un import JSON, car ils désignent des programmes exécutés sur l'ordinateur. Ils restent modifiables localement, y compris sur un profil partagé.
  - Sans contexte indiqué, le contexte courant du kubeconfig est lu à la connexion et gardé pour toute la session. Le kubeconfig effectif est aussi passé explicitement, y compris aux commandes ouvertes dans le terminal. Le shell, les logs et le port-forward réutilisent la session ouverte.
  - Fichiers des conteneurs : les très grands dossiers sont listés en entier ; un dossier contenant un nom avec un retour à la ligne affiche une erreur explicite au lieu d'être listé incomplet ; un envoi écrit à travers un lien symbolique (fichier temporaire créé à côté de la cible), refuse un dossier comme destination, n'aboutit que si les droits du fichier remplacé ont pu être conservés, et son fichier temporaire est privé dès sa création.

* **Fenêtre Réglages** :
  - Le thème, le réseau, l'historique et les mises à jour sont réunis dans une seule fenêtre, ouverte par l'engrenage en bas de la barre latérale ou par `Cmd/Ctrl + ,`.
  - Le numéro de version ouvre la section « Mises à jour », et l'engrenage de l'onglet Historique ouvre la section « Historique ».
  - Choix de l'éditeur utilisé par « Modifier localement » (section « Général ») : éditeur du système, un des éditeurs détectés sur l'ordinateur (VS Code, Zed, Sublime Text, Notepad++, Kate...) ou une autre application. Si l'éditeur choisi a été désinstallé ou si le réglage est illisible, un message l'indique au lieu d'ouvrir le fichier avec un autre programme.

* **Proxy global (réglages « Réseau »)** :
  - Section « Réseau » des Réglages pour définir un proxy HTTP ou SOCKS5 applicable à toute l'application ; le mot de passe est conservé dans le trousseau du système (`network.json` ne contient aucun secret).
  - La vérification des mises à jour et le téléchargement des mises à jour intégrées passent par ce proxy (le téléchargement est désormais piloté par le backend).
  - Option pour y faire passer aussi les connexions SFTP et S3 qui n'ont pas leur propre proxy, avec une liste d'hôtes joints directement (`localhost`, `.intranet.fr`, `*.lan`...). Un proxy défini dans une connexion reste prioritaire ; S3 n'accepte qu'un proxy HTTP.

* **Historique des actions (facultatif)** :
  - Orbit demande au premier lancement s'il doit garder un historique des transferts, suppressions, renommages, copies, changements de permissions et éditions locales. Rien n'est enregistré sans accord.
  - Nouvel onglet à côté des transferts : filtre sur les problèmes, détail des fichiers en échec, nouvelle tentative pour les transferts échoués, rapport à copier et export JSON.
  - De 10 à 1000 actions conservées (100 par défaut), uniquement sur l'ordinateur et sans aucun secret. L'historique peut être désactivé ou effacé dans les Réglages.

* **Transferts simultanés réglables** :
  - Orbit transfère maintenant 8 fichiers à la fois au lieu de 3. Vers un serveur à 30 ms de latence, un dossier de petits fichiers s'envoie environ 2,6 fois plus vite et se reçoit environ 1,6 fois plus vite.
  - Une connexion Kubernetes reste à 3 au plus, car chaque transfert y lance son propre `kubectl`.
  - Le nombre se choisit de 1 à 10 dans Réglages > Général, à baisser si un serveur refuse ou coupe des transferts. Le changement s'applique tout de suite ; les fichiers en cours vont à leur terme.

* **Erreurs d'interface contenues** :
  - Une erreur d'affichage ne vide plus la fenêtre : seule la partie touchée (barre latérale, en-tête, explorateur, transferts ou modale) est remplacée par un message, avec un bouton pour réessayer ou fermer. Si toute l'interface est touchée, un écran de secours propose de réessayer, de recharger ou de fermer Orbit.
  - Les détails techniques peuvent être relus puis copiés pour signaler le problème ; rien n'est envoyé automatiquement.
  - Si la demande de vérification d'une clé de serveur SSH ne peut pas s'afficher, les connexions en attente sont refusées.

* **Journaux sur disque** :
  - Les erreurs de l'application et de l'interface sont enregistrées dans le dossier de journaux standard du système (`orbit.log`, 5 fichiers de 2 Mo au plus). Un plantage du backend laisse une trace dans `crash.log`, dans le même dossier.
  - Bouton « Ouvrir le dossier des journaux » dans Réglages > Général, avec un avertissement si d'autres comptes de l'ordinateur peuvent lire ce dossier.
  - Les secrets, URL, chemins, serveurs, utilisateurs et buckets sont masqués avant l'écriture ; rien n'est envoyé automatiquement.

### 🐛 Corrections

* **Transferts SFTP lents vers les serveurs éloignés** : Orbit garde davantage de données en route. À 100 ms de latence, l'envoi d'un gros fichier est environ 5 fois plus rapide et la réception environ 3 fois. Sur une connexion lente, plusieurs téléchargements simultanés n'échouent plus parce que le serveur tarde à répondre.
* **Petits fichiers en SFTP** : le système retenait les petits paquets envoyés au serveur, car le réglage prévu pour l'éviter n'avait pas d'effet. À 30 ms de latence, un dossier de petits fichiers s'envoie environ 1,6 fois plus vite et se reçoit environ 1,7 fois plus vite. Chaque envoi demande aussi un aller-retour de moins : 23 % de gain en plus à l'envoi.
* **Mémoire des envois S3** : chaque partie de 8 Mio d'un gros fichier n'est plus gardée en double pendant son envoi. Avec 8 gros envois simultanés, Orbit prend environ 40 à 55 Mio de moins.
* **Navigation SFTP pendant les transferts** : les transferts passent par un second canal SFTP de la même connexion SSH, sans nouvelle authentification. Orbit adapte aussi les données en route à la vitesse de la connexion. Sur une connexion lente (8 à 20 Mbit/s), un dossier s'ouvre en environ 1 s pendant trois transferts, au lieu de 9 à 42 s. Si le serveur n'accepte qu'un canal (`MaxSessions 1`), Orbit garde une seule session, comme avant.
* **Envoi et réception de nombreux petits fichiers** : l'interface ne freine plus les transferts. En réseau local, un dossier de 5 000 fichiers de 10 Ko passe d'environ 85 à plus de 1 000 fichiers/s. La progression s'affiche par lots, au plus 10 fois par seconde, et les animations permanentes pendant un transfert (pulsation du compteur, glissement des barres) sont supprimées. Pendant l'envoi de fichiers séparés, la liste du dossier se rafraîchit au plus toutes les 2 secondes, puis à la fin.
* **Pause d'un dossier de petits fichiers** : la pause pouvait être annulée et le transfert rester bloqué quand un fichier se terminait au même moment.
* **Aperçu SFTP tronqué** : les fichiers de plus de 255 Kio n'étaient affichés qu'en partie ; l'aperçu lit maintenant jusqu'à la limite demandée.
* **Dossiers sur SeaweedFS (S3)** : copier ou renommer un dossier créé explicitement échouait (`NoSuchKey`), et un dossier supprimé ou renommé restait affiché vide.
* **Envoi vers un conteneur Kubernetes** : sur certains clusters (constaté avec k3s 1.36), l'envoi d'un fichier de plus de quelques dizaines de Kio échouait (« incomplete upload »).
* **Accès au réseau local sur macOS** : les connexions vers des serveurs du réseau local échouaient même après avoir accordé l'autorisation. L'application est maintenant signée en entier (signature ad hoc), ce qui permet à macOS de la reconnaître.
* **Clés PuTTY (`.ppk`) dans le terminal externe sous Windows** : la copie OpenSSH de la clé n'est plus accessible qu'à l'utilisateur courant. Sur certains postes gérés par une entreprise, elle héritait de droits trop larges et OpenSSH la refusait (« bad permissions »).

### 🔒 Sécurité

* **Dépendances** : `zbus` 5.19.3 (RUSTSEC-2026-0724, RUSTSEC-2026-0740, RUSTSEC-2026-0752) et `zvariant` 5.15.2 (RUSTSEC-2026-0741). `chrono`, qui n'est plus maintenu (RUSTSEC-2026-0543), est remplacé par `jiff`.

### 📦 Distribution

* **WinGet** : Orbit s'installe sous Windows avec `winget install Matryt.Orbit`. Chaque nouvelle version est proposée automatiquement au dépôt WinGet lors de sa publication.
* **Politique de confidentialité** : `PRIVACY.md` décrit les données gardées sur l'ordinateur et celles envoyées aux services choisis.

---

## [0.7.0] - 2026-12-12

### 🚀 Nouveautés majeures

* **Sources de profils partagées avec surcharges locales** :
  - Lecture de profils de connexion depuis des fichiers JSON partagés (par exemple un dépôt git cloné par l'équipe), déclarés dans la nouvelle modale « Sources » (`shared_sources.json`), avec résolution locale de `${USER}` et `${env:NOM}`.
  - Chaque utilisateur peut personnaliser localement un profil partagé (nom, utilisateur, méthode d'authentification, clé, socket d'agent, sudo, clé d'accès S3, dossier) : seuls les champs modifiés sont stockés dans `overrides.json`, et l'action « Réinitialiser » revient à la version partagée.
  - Badges « partagé » et « orphelin » dans la barre latérale ; les champs imposés par la source sont verrouillés dans le formulaire d'édition.
  - Une surcharge dont le profil partagé a disparu devient orpheline : connexion, test, édition et usage comme bastion sont refusés, elle peut seulement être supprimée. Une source illisible masque ses profils au lieu de bloquer l'application.

* **Dossiers de connexions dans la barre latérale** :
  - Champ « Dossier » facultatif dans le formulaire de connexion, avec suggestions des dossiers existants.
  - Dossiers repliables (état mémorisé), menu de dossier (nouvelle connexion ici, renommer / fusionner, retirer le dossier) et action « Déplacer vers... » sur chaque connexion, sans couper la session ouverte.
  - Le dossier est conservé à l'export et à l'import JSON.

* **Duplication de profils de connexion** : nouvelle action pour créer une copie d'un profil existant.

* **Reprise des transferts interrompus** :
  - Les envois et téléchargements interrompus (coupure réseau, reconnexion) reprennent là où ils s'étaient arrêtés au lieu de repartir de zéro ; les envois SFTP passent par un fichier temporaire jusqu'à leur fin.
  - Bouton « Réessayer » sur les transferts en échec, indication de reconnexion dans la file, et nettoyage des fichiers partiels lorsqu'un transfert est abandonné.

### 🐧 Support Linux

* **Paquets Linux x64** : la release publie désormais un `.deb` (Debian / Ubuntu), un `.rpm` (Fedora / openSUSE) et un AppImage, construits sur Ubuntu 22.04 (glibc 2.35 minimum).
* **Mises à jour intégrées** : chaque format se met à jour avec son propre paquet (`latest.json` indexé par type de bundle) ; le lien de téléchargement manuel propose le format installé et l'architecture de la machine.
* **Fenêtre** : décorations GTK natives et fenêtre opaque sous Linux (`tauri.linux.conf.json`), sans la marge réservée aux boutons macOS dans la barre latérale.
* **Pilote NVIDIA** : `WEBKIT_DISABLE_DMABUF_RENDERER=1` est défini automatiquement lorsque le pilote propriétaire est chargé, pour éviter la fenêtre blanche de WebKitGTK.
* **Terminal externe** : prise en charge de `ptyxis`, `kgx` (GNOME Console), `wezterm`, `ghostty`, `foot` et `terminator`, et des options dans `$TERMINAL`, guillemets compris (ex. `alacritty -o 'font.size=12'`).
* **Trousseau** : message d'erreur dédié lorsque aucun fournisseur Secret Service (GNOME Keyring, KWallet, KeePassXC) n'est disponible.

### 🔒 Sécurité

* **Terminal externe via bastion avec clé** : un nom d'utilisateur ou d'hôte de bastion contenant des métacaractères shell (`x$(commande)`) était recopié tel quel dans le `ProxyCommand` d'OpenSSH, qui l'exécute via un shell : ouvrir le terminal d'un profil importé ou partagé pouvait lancer une commande locale (macOS, Windows et Linux). Ces noms sont désormais refusés sur ce chemin.
* **Dépendances** : `p521` passe en 0.14.1 (RUSTSEC-2026-0662, fuite possible de clés privées via les API de signature avec prehash), et mise à jour de `ecdsa` 0.17.0 (version retirée) et `pin-project-lite`.

### ⚡ Améliorations & Stabilité

* **Clés PuTTY (`.ppk`) dans le terminal externe** : les clés de la cible et du bastion sont converties en copie OpenSSH (droits `0600` sous Unix) avant de lancer `ssh`, qui refuse le format PuTTY. Une clé chiffrée est rechiffrée avec la même phrase secrète, lue dans le trousseau. PuTTY reçoit toujours le `.ppk` d'origine.
* **Fondations de la traduction** : mise en place d'i18next, erreurs du backend et journaux de test de connexion structurés en codes traduisibles. L'interface reste **uniquement en français** dans cette version, le temps de terminer la traduction ; la version anglaise arrivera dans une prochaine release.
* **Édition de profils** : une session devenue invalide après la modification d'un profil est fermée avant que la nouvelle définition soit appliquée.
* **Dépendances** : mise à jour de `russh-sftp` (4.0), `notify` (9.0) et des dépendances frontend.

---

## [0.6.0] - 2026-12-03

### 🚀 Nouveautés majeures

* **Authentification via Agent SSH (ssh-agent, 1Password, Secretive)** :
  - Prise en charge native des agents SSH sur macOS, Linux (`SSH_AUTH_SOCK`, 1Password, Secretive) et Windows (named pipe OpenSSH, Pageant).
  - Nouveau type d'authentification « Agent SSH » pour la cible et les bastions, avec sélection optionnelle de la clé publique (`.pub` ou clé privée OpenSSH chiffrée) et du socket personnalisé.
  - Fallback automatique vers l'agent SSH pour les clés chiffrées sans passphrase et en mode automatique, avec messages d'erreur différenciant échec client et rejet serveur.
  - Passage de `-o IdentityAgent=...` lors de l'ouverture dans un terminal externe.

* **Import de profils depuis `~/.ssh/config` et JSON** :
  - Nouvelle modale d'importation (`SSH` et `JSON`) permettant d'importer directement les entrées `Host` de `~/.ssh/config` (`HostName`, `User`, `Port`, `IdentityFile`, `IdentityAgent`, `ProxyJump`).
  - Association automatique des directives `ProxyJump` aux bastions (profil existant ou bastion intégré).
  - Export de profils sécurisé par liste blanche stricte et validation complète à l'import (anti-collision d'identifiants dans le trousseau, anti-SSRF S3, validation des hôtes et utilisateurs SSH).

* **Mode multi-buckets S3 (« Tous les buckets »)** :
  - Nouvelle option permettant de parcourir tous les buckets accessibles depuis un seul profil de connexion S3 (`/<bucket>/<clé>`).
  - Découverte automatique et mise en cache de la région de chaque bucket sur AWS S3.
  - Copie, déplacement et renommage pris en charge entre buckets d'une même connexion.

* **Partage S3 via liens pré-signés** :
  - Nouvelle action contextuelle « Partager un lien... » sur les fichiers S3 avec durée d'expiration configurable (minutes, heures ou jours, jusqu'à la limite SigV4 de 7 jours).
  - Avertissement explicite lorsque l'endpoint S3 utilise du HTTP non chiffré vers un hôte non local.

* **Thème clair & sélecteur d'apparence** :
  - Prise en charge complète d'un thème clair en complément du thème sombre, avec sélecteur **Système / Clair / Sombre** persistant et suivi des préférences système.

* **Opérations avancées dans l'explorateur** :
  - **Copie et duplication** côté serveur sur S3 (`copy_object` et copie multipart au-delà de 5 Gio), en streaming sur SFTP (avec préservation des permissions et liens symboliques) et en local, avec raccourcis `Cmd/Ctrl + C/V/D`.
  - **Création de nouveau fichier vide** sur tous les backends (SFTP, S3, local).
  - **Calcul récursif de la taille des dossiers** dans l'explorateur (avec gestion des sous-dossiers inaccessibles et mise en cache invalidée lors des modifications).

### 🛡️ Durcissement & Sécurité

* **Protection contre l'injection d'options dans « Ouvrir dans un Terminal »** :
  - Refus des noms d'hôtes et d'utilisateurs commençant par `-` (cible et bastion) à la connexion, à l'import et au lancement, ajout de `--` avant la destination `ssh`, et échappement des `;` pour Windows Terminal (`wt.exe`).
* **Certificats d'hôtes SSH & `known_hosts`** :
  - Validation stricte des certificats d'hôte (refus des certificats utilisateur), correspondance OpenSSH (`*`, `?`, négation `!`, `[hôte]:port`), respect de `@revoked` pour les clés et CA, et validation préalable des hôtes avant écriture dans `known_hosts`.
* **Étanchéité des secrets IPC & Trousseau** :
  - Remplacement de `get_secret` par `has_secret` : les secrets ne transitent plus vers la webview et sont résolus exclusivement côté Rust.
  - Validation stricte des identifiants de trousseau (`validate_secret_id`).
* **Protection SSRF S3 & plafonnement des prévisualisations** :
  - Validation des endpoints S3 côté Rust à chaque connexion (blocage des adresses de métadonnées `169.254.0.0/16`, `fd00:ec2::254`, IPv4 mappées, notations décimales/hexadécimales, `metadata.google.internal`, `100.100.100.200`).
  - Plafonnement des prévisualisations à 8 Mio côté Rust avec lecture en flux borné sur S3.
* **SFTP, transferts & mises à jour** :
  - Parcours récursif `chmod` / `chown` SFTP empêchant de descendre dans ou de modifier les liens symboliques.
  - Sonde `sudo` SFTP bornée à 4 Kio avec correspondance stricte par ligne.
  - Réécriture sécurisée des noms de fichiers invalides sous Windows lors des téléchargements.
  - Restriction des liens de release dans l'updater aux URLs officielles `https://github.com/matryt/Orbit/releases/` et blocage des rétrogradations.
* **Audit des dépendances** :
  - Ajout d'un job CI bloquant `dependency-audit` (`cargo audit` et `npm audit --omit=dev --audit-level=high`), suppression de la feature legacy `rustls` sur `aws-sdk-s3` et mise à jour des crates vulnérables (`cookie`, `curve25519-dalek`, `url`).

### ⚡ Améliorations de l'interface & Stabilité

* **Affichage des dates de modification** : distinction stricte du jour calendaire pour l'affichage de l'heure seule et suppression des dates factices sur les dossiers virtuels S3.
* **macOS Réseau local** : ajout des descriptions d'usage réseau local et services Bonjour dans `Info.plist` pour la découverte SSH.
* **Menus & Modales** : correction du z-index du menu des éditions locales au-dessus des panneaux de fichiers, conservation de la multi-sélection au clic droit, et réinitialisation de la liste distante lors du changement de profil.

---

## [0.5.0] - 2026-11-25

### 🚀 Nouveautés majeures

* **Édition locale en direct (Local File Editing) avec synchronisation en temps réel et résolution de conflits** :
  - Ouverture immédiate de n'importe quel fichier distant (SFTP ou S3) dans votre éditeur / IDE local par défaut (VS Code, Cursor, Zed, Sublime, etc.).
  - Surveillance continue des modifications via un watcher de système de fichiers local (`notify`).
  - Synchronisation et téléversement automatiques vers le serveur dès l'enregistrement du fichier.
  - Détection préventive des modifications concurrentes distantes avec empreinte SHA-256 de référence.
  - Modale interactive de résolution des conflits :
    - *Écraser la version du serveur* avec vos modifications locales.
    - *Recharger la version du serveur* pour repartir de la source distante.
    - *Conserver la version locale* et reporter la synchronisation.
  - Indicateur visuel d'éditions actives dans l'en-tête de l'application et badge sur les fichiers en cours d'édition dans l'explorateur.
  - Nettoyage automatique et sécurisé des répertoires temporaires locaux lors de la déconnexion ou fermeture d'Orbit.

* **Mises à jour in-app intégrées (In-App Updates) avec report contextuel (Snooze)** :
  - Installation automatique des nouvelles versions directement dans l'application via `tauri-plugin-updater` et redémarrage automatique via `tauri-plugin-process`.
  - Signature cryptographique Minisign pour garantir l'intégrité de tous les binaires distribués.
  - Menu « Plus tard » avec mise en veille programmable : reporter de 1 heure, 24 heures, 7 jours, ou ignorer la version en cours.
  - Détection intelligente et avertissement préventif si des transferts de fichiers sont en cours avant d'appliquer la mise à jour.
  - Passage exclusif à l'installeur Windows **NSIS** (`Orbit_x.y.z_x64-setup.exe`) pour des installations légères par utilisateur sans élévation de privilèges (UAC) inutile.

* **Gestion complète des permissions et des propriétaires (chmod / chown)** :
  - Nouvelle modale dédiée aux attributs Unix avec matrice graphique intuitive (Lecture, Écriture, Exécution) pour le Propriétaire, le Groupe et les Autres.
  - Saisie dynamique de la valeur octale (ex: `0755`, `0644`) synchronisée en temps réel avec les cases à cocher.
  - Prise en charge des bits spéciaux : **SUID**, **SGID** et **Sticky bit**.
  - Application récursive sur les dossiers et leur contenu avec durcissement de sécurité empêchant de suivre les liens symboliques (`O_NOFOLLOW`).
  - Modification des propriétaires (`chown`) et des groupes (`chgrp`) avec auto-complétion intelligente des utilisateurs et groupes disponibles sur le serveur.

### ⚡ Améliorations de l'interface & Stabilité

* **Déplacement fluide de la fenêtre (Window Dragging)** :
  - Restauration et optimisation du glisser-déplacer de la fenêtre depuis la barre de titre personnalisée sur macOS et Windows (`#44`).
* **Saisie des ports réseau** :
  - Correction sur les champs de saisie de port dans les profils de connexion permettant de vider le champ ou de saisir un zéro sans rester bloqué (`#43`).
* **Stabilité de la CI Linux** :
  - Correction des blocages occasionnels de `needrestart` sur les runners Ubuntu de la CI.
* **Qualité de code & Sécurité** :
  - Intégration et configuration stricte de CodeRabbit pour les revues de code et modèles de menaces automatisés.

---

## [0.4.0] - 2026-11-22

### 🚀 Nouveautés majeures

* **Prise en charge des Bastions SSH (Jump Hosts / ProxyJump)** :
  - Tunneling direct TCP/IP via `russh` pour traverser des serveurs de rebond sans passerelle complexe.
  - Configuration transparente dans les profils de connexion avec support des clés privées et phrases secrètes dédiées.
* **Support des Proxies Réseau** :
  - Proxies **SOCKS5** (RFC 1928 / RFC 1929) avec ou sans authentification login/mot de passe.
  - Proxies **HTTP CONNECT** pour traverser les pares-feux d'entreprise.
  - Implémentation Rust native, performante et sans dépendance externe superflue.
  - Chaînage dynamique complet : `Orbit ➔ Proxy ➔ Bastion ➔ Cible`.
* **Action « Ouvrir dans un Terminal »** :
  - Lancement immédiat d'une session shell interactive externe vers l'hôte SFTP actif.
  - Intégration native selon le système d'exploitation :
    - **macOS** : `Terminal.app` par défaut (et support d'iTerm2).
    - **Windows** : Détection prioritaire de `Windows Terminal` (`wt.exe`), `PuTTY`, avec fallback PowerShell.
    - **Linux** : Détection des émulateurs de terminaux configurés (`$TERMINAL`, `gnome-terminal`, `konsole`, etc.).
  - Positionnement automatique dans le répertoire distant sélectionné via `cd`.
  - Protection stricte contre les injections de commandes shell dans les paramètres de connexion.

### 🛡️ Durcissement & Sécurité

* **Permissions strictes sur les fichiers temporaires `.part` (Unix)** :
  - Application immédiate des permissions `0600` dès l'ouverture des fichiers temporaires `.part` lors des téléchargements SFTP et S3.
  - Protection contre les attaques par liens symboliques pré-plantés (`libc::O_NOFOLLOW` et détection préventive).
* **Upload SFTP atomique avec protection contre l'écrasement partiel** :
  - Téléversement initial vers un fichier temporaire distant `.orbit-tmp-XXXX` avec nonce aléatoire 64-bit et flags exclusifs (`CREATE | EXCLUDE`).
  - Promotion par renommage atomique une fois le transfert garanti et vérifié.
  - Sauvegarde et restauration automatique (`rollback`) du fichier d'origine en cas d'erreur sur les serveurs SFTP stricts.
  - Préservation des permissions et attributs du fichier cible existant lors du remplacement.
* **Attestations de build SLSA in-situ** :
  - Génération des attestations de provenance cryptographique SLSA directement au sein des jobs de build matriciels (`release.yml`) pour macOS et Windows.

### ⚡ Améliorations de l'interface & Stabilité

* **Contrôles Pause / Reprise sur les dossiers** :
  - Possibilité de mettre en pause et de reprendre le transfert d'un dossier complet depuis le tiroir de transferts (`GroupRow`), y compris lorsque le dossier est en attente (`queued`).
  - Respect strict des quotas de concurrence globale (`MAX_CONCURRENT_TRANSFERS`) lors de la reprise.
* **Déconnexion propre** :
  - Annulation immédiate des transferts en cours ou en attente et fermeture propre des modales de conflit lors de la déconnexion d'un profil.
  - Protection contre la reprise de lots orphelins en arrière-plan.

### 📦 Dépendances

* Mise à jour de Tauri vers `2.12.7` et Tauri Build vers `2.7.6`.
* Mise à jour des outils frontend `@tauri-apps/api` (2.12.5) et `@tauri-apps/cli` (2.12.6).
* Mise à jour de `russh` vers `0.65.2`.
* Mise à jour des SDKs AWS S3 (`1.160.0`) et AWS Config (`1.13.3`).

---

## [0.3.0] - 2026-11-18

### Ajouté
* Gestion des conflits de transfert lors des transferts de fichiers et de dossiers (Remplacer, Ignorer, Conserver les deux).
* Transferts de dossiers récursifs avec calcul d'arborescence et barre de progression groupée.
* Séparation des profils de connexion S3 et SFTP avec options avancées.
