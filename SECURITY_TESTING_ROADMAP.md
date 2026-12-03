# Orbit - Feuille de Route des Tests de Sécurité & Robustesse

Ce document répertorie les vecteurs d'attaque potentiels, l'état actuel de la couverture de tests dans Orbit, et les spécifications de tests de sécurité à implémenter pour pérenniser le code face aux régressions et aux environnements distants hostiles.

---

## 📊 Matrice d'état des lieux de la couverture actuelle

*Dernière mise à jour : 01/12/2026 (audit de sécurité post-0.5.0).*

| Domaine de Sécurité | Statut Actuel | Ce qui est testé aujourd'hui | Lacunes & Risques non couverts |
| :--- | :---: | :--- | :--- |
| **1. Traversée de répertoire & noms locaux** | 🟢 **Couvert** (hors test Windows réel) | Rejet de `..`, `a/../b`, octets nuls, `\` dans `walk.rs`, `sftp/client.rs` et `transferGroups.ts`. Liens symboliques non suivis lors des parcours. Noms invalides sous Windows (`:` / flux NTFS, `<>"\|?*`, `CON`, points finaux) réécrits avant la détection de conflits (`toWindowsSafeName`). | Validation manuelle sur un vrai poste Windows. Les encodages `%2e%2e` sont sans objet : aucun chemin n'est décodé comme une URL. |
| **2. Trousseau & Fuite de secrets** | 🟢 **Couvert** (hors trousseau réel) | Mots de passe de bastion/proxy exclus de l'export (`networkProfile.test.ts`). La webview ne lit plus aucun secret : `get_secret` remplacé par `has_secret`, résolution côté Rust uniquement (`webviewSecurity.test.ts`). Identifiants de trousseau validés (`validate_secret_id` : pas de `:` hors suffixes `:bastion`/`:proxy`, pas de caractères de contrôle). | Pas de test contre le vrai trousseau OS (`keyring` v4 n'offre pas de magasin factice utilisable avec `Entry`). |
| **3. Endpoints S3 & SSRF** | 🟢 **Couvert** | Endpoints de métadonnées refusés côté TS (import) **et** côté Rust (`validate_s3_endpoint`, à chaque connexion) : plage lien-local `169.254.0.0/16`, `fd00:ec2::254`, IPv4 mappé en IPv6, formes décimales / hexadécimales, `metadata.google.internal`, `100.100.100.200`. | Un nom DNS résolvant vers une adresse de métadonnées (`*.nip.io`) n'est pas détecté (pas de résolution à la validation). |
| **4. Intégrité de `known_hosts`** | 🟢 **Couvert** | `validate_ssh_host` refuse contrôles, espaces, métacaractères et `-` initial. Fichier corrompu traité sans panique. Certificats d'hôte (`check_host_certificate`) : type hôte exigé, motifs OpenSSH (`*`, `?`, négation `!`, `[hôte]:port`), `@revoked` appliqué aux clés et aux CA. | Le chemin `learn_known_hosts` (nouvel hôte) délègue l'écriture à `russh` : protégé uniquement par la validation à la connexion. Motifs hachés (`\|1\|`) non pris en charge sur les lignes `@cert-authority` / `@revoked`. |
| **5. Détection Sudo & Bannières SSH** | 🟢 **Couvert** | Lecture plafonnée à 4 Kio, arrêt dès une ligne complète. Seule une ligne strictement égale au jeton compte (ANSI, `echo`, MOTD, octet nul ignorés). | — |
| **6. Frontière IPC (webview → Rust)** | 🟢 **Couvert** | CSP stricte, aucun `innerHTML` (test statique `webviewSecurity.test.ts`). Prévisualisations plafonnées à 8 Mio côté Rust (`clamp_preview_len`), lecture S3 en flux borné. Plus aucun secret renvoyé à la webview. | — |
| **7. Mises à jour in-app** | 🟡 **Partiel** | Liens de release limités à `https://github.com/matryt/Orbit/releases/` (`is_trusted_release_url`), rétrogradation et tags malformés jamais proposés, JSON malformé rejeté. | La vérification Minisign est faite par `tauri-plugin-updater` : non testée dans Orbit. |
| **8. chmod / chown récursif SFTP** | 🟢 **Couvert** | Liens symboliques non suivis en local (`O_NOFOLLOW`) ni en distant : le parcours ne descend jamais dans un lien et `recursive_attribute_targets` les exclut (faux fournisseur dans `walk.rs`). | Course résiduelle : un serveur hostile peut remplacer un dossier par un lien entre le parcours et `setstat` (SFTP ne propose pas `lsetstat` en standard). |
| **9. Chaîne de dépendances** | 🟢 **Couvert** | Job CI `dependency-audit` : `cargo audit` et `npm audit --omit=dev --audit-level=high` bloquants. Dependabot. | — |
| **10. Lancement du terminal externe** | 🟢 **Couvert** | Hôte et utilisateur (cible et bastion) validés au lancement, à la connexion et à l'import (`validate_ssh_username`, `-` initial refusé), `--` avant la destination `ssh`, `;` échappé pour Windows Terminal (`escape_wt_args`). | Validation manuelle de `wt.exe` sur un vrai poste Windows. |

---

## 🎯 Spécifications détaillées des tests à implémenter

### 1. Traversée de répertoire & Zip Slip (`walk.rs`, `transfer.rs`, `transferGroups.ts`) — 🟢

> ✅ Fait : séquences relatives, octets nuls, antislashs, liens symboliques, noms Windows (`pathUtils.test.ts`, `transferGroups.test.ts`). Les encodages URL ne s'appliquent pas (aucun décodage). Reste : valider le comportement sur un vrai poste Windows.

* **Objectif** : Empêcher un serveur SFTP ou S3 distant hostile de déposer des fichiers en dehors du répertoire local de destination sélectionné par l'utilisateur.
* **Vecteurs d'attaque à tester** :
  - **Séquences relatives complexes** : `foo/../../../etc/cron.d/malicious`, `bar/....//....//etc`.
  - **Encodages URL & Unicode** : `%2e%2e%2f`, points et barres obliques Unicode homoglyphes, caractères nuls (`path\0.txt`).
  - **Spécificités Windows** : Chemins absolus avec lettres de lecteur injectés sur cible Windows (`C:\Windows\System32\...`), flux de données alternatifs NTFS (`payload.bat:hidden`).
  - **Liens symboliques distants** : S'assurer que le téléchargement d'un dossier distant contenant un symlink pointant vers un fichier arbitraire distant (`/etc/shadow`) ne téléverse pas le fichier cible par inadvertance.

### 2. Isolation du Trousseau OS & Export de Profils (`keyring_service.rs`, `profileExport.ts`)
* **Objectif** : Garantir l'étanchéité des secrets système et empêcher toute exfiltration accidentelle.
* **Vecteurs d'attaque à tester** :
  - **Collision d'identifiants de sous-clés** : Si un profil est nommé `prod:bastion`, s'assurer que ses identifiants dans le trousseau (`prod:bastion` vs `prod` avec sous-clé `:bastion`) n'entrent pas en collision avec le secret bastion d'un autre profil.
  - **Test par Allowlist stricte pour l'export** : Injecter un profil avec des champs inattendus (`api_token`, `private_key`, `secret_answer`) et prouver par test unitaire qu'une sérialisation ne conserve **que** les clés expressément autorisées dans l'allowlist.

### 3. Endpoints S3 & Protection SSRF (`s3Utils.ts`, `s3/client.rs`)
* **Objectif** : Protéger la machine locale et l'environnement cloud contre les requêtes vers des cibles interdites ou des injections d'en-têtes HTTP.
* **Vecteurs d'attaque à tester** :
  - **Détection des adresses locales & de métadonnées** : Rejeter ou afficher un avertissement fort sur les endpoints pointant vers `169.254.169.254`, `fd00::/8`, ou des adresses de boucle locale non déclarées explicitement comme locales.
  - **Injection CRLF (`\r\n`)** : Tester que l'injection de retours chariot dans les préfixes ou métadonnées S3 ne permet pas de falsifier les en-têtes HTTP de la requête AWS SDK.
  - **Noms de clés avec caractères spéciaux** : Clés avec chevrons `<script>`, esperluette `&`, guillemets, pour valider que le rendu UI n'introduit pas de vulnérabilité XSS.

### 4. Résilience & Intégrité du fichier `known_hosts` (`host_key.rs`) — 🟢

> ✅ Fait : `test_validate_ssh_host_*`, `test_update_known_hosts_rejects_injected_host`, `test_update_known_hosts_survives_corrupted_content`.

* **Objectif** : Éviter le crash ou la corruption du trousseau de clés SSH locales lors de la connexion à des serveurs nouveaux ou suspects.
* **Vecteurs d'attaque à tester** :
  - **Fichier `known_hosts` corrompu** : Injecter un fichier contenant des lignes tronquées, du base64 incomplet, des lignes avec 100 000 caractères, des algorithmes non reconnus. Vérifier que la fonction `parse_known_hosts` gère proprement les erreurs sans `panic!`.
  - **Injection dans les noms d'hôtes** : Tenter d'injecter des retours à la ligne `\n` dans le nom d'hôte ou l'adresse IP pour vérifier qu'aucune ligne supplémentaire n'est forgée dans `~/.ssh/known_hosts`.

### 5. Robustesse du parseur Sudo & Bannières SSH (`client.rs`) — 🟢

> ✅ Fait : `test_parse_sudo_probe_ignores_embedded_tokens`, `test_sudo_probe_output_is_bounded`, `test_sudo_probe_output_stops_on_complete_token_line`, `test_sudo_probe_token_after_cap_is_ignored`.

* **Objectif** : Éviter la manipulation de l'état d'élévation root par des sorties SSH non anticipées.
* **Vecteurs d'attaque à tester** :
  - **Séquences d'échappement ANSI & contrôle de terminal** : Injecter des séquences ANSI (couleurs, déplacements de curseur, clear screen `\x1b[2J`) entourant les jetons de sonde.
  - **Deceptive Prompts** : Vérifier que du texte trompeur comme `echo "ORBIT_SUDO:NOPASSWD"` ou `MOTD: ORBIT_SUDO:NOPASSWD is disabled` ne trompe pas la détection si le vrai code de retour ou format n'est pas respecté.
  - **Null bytes (`\0`) et buffers massifs** : Vérifier la résistance du parseur face à des flux de plusieurs mégaoctets avant le prompt.

### 6. Frontière IPC (`commands.rs`, `lib.rs`)
* **Objectif** : Limiter ce qu'une faille XSS dans la webview pourrait obtenir du backend.
* **À faire / tester** :
  - Plafonner `max_bytes` côté Rust dans `storage_read_preview` et `local_read_preview`, avec un test sur une valeur énorme.
  - Restreindre `get_secret` aux IDs de profils existants (et à leurs suffixes `:bastion` / `:proxy`).
  - Test statique : aucun `dangerouslySetInnerHTML` ni `innerHTML` dans `src/`.

### 7. Mises à jour in-app (`updater.rs`, `tauri-plugin-updater`)
* **Objectif** : Garantir qu'aucun binaire non signé ou plus ancien ne peut être installé.
* **Vecteurs à tester** : signature Minisign invalide ou absente, version inférieure à la version courante, `latest.json` malformé (champs manquants, URL non HTTPS, plateforme inconnue).

### 8. chmod / chown récursif côté SFTP (`sftp/client.rs`)
* **Objectif** : S'assurer que la récursion distante ne traverse jamais un lien symbolique vers un dossier hors de la cible.
* **À faire** : un faux serveur SFTP en mémoire (ou des tests d'intégration contre un conteneur `openssh-server`) pour exercer `set_permissions` récursif.

### 9. Chaîne de dépendances (CI)
* **Objectif** : Bloquer une release qui embarque une dépendance avec une vulnérabilité connue.
* **À faire** : job `cargo audit` (ou `cargo-deny`) et `npm audit --audit-level=high` dans `ci.yml`.

---

## ⚠️ Prérequis avant un import de profils ou de `~/.ssh/config` — 🟢 Couvert

L'import ferait entrer des valeurs non saisies par l'utilisateur. Tous les prérequis sont désormais implémentés et testés :
1. ✅ **Export par liste blanche** stricte et test vérifiant l'exclusion des champs injectés inattendus (`profileExport.ts`, `networkProfile.test.ts`).
2. ✅ **Non-collision des clés de trousseau** (`prod:bastion` vs `prod` + `:bastion`) : rejet / régénération des IDs contenant `:` lors de l'import (`profileImport.ts`, `profileImport.test.ts`, `sftp/ssh_config.rs`).
3. ✅ **Validation des endpoints S3** importés contre les requêtes SSRF (rejet de `169.254.169.254`, `metadata.google.internal`, protocoles non-HTTP) (`profileImport.ts`, `profileImport.test.ts`).
4. ✅ **Application de `validate_ssh_host`** aux hôtes cibles et bastions importés dès l'import de `~/.ssh/config` et JSON, avec génération d'avertissements clairs (`sftp/ssh_config.rs`, `profileImport.ts`).
