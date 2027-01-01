# Orbit 0.7.0 face à FileZilla, sftp et rclone (Linux)

Mesuré le 31 décembre 2026 sur `develop` (`ae8e5e2`). Tableaux complets, avec minimum et maximum :
[results/tables.md](results/tables.md). Pour rejouer : [README.md](README.md).

## L'essentiel

*Constat d'origine, sur Orbit 0.7.0. Pour la version corrigée, voir « Orbit corrigé face à FileZilla ».*

1. **SFTP avec latence : Orbit perd nettement.** À 100 ms, il envoie à 3,2 Mio/s, contre 16 à 17 pour
   les autres, et reçoit à 9,5 Mio/s, contre 17 à 37. Ce sont des réglages : un prototype rejoint les
   autres à l'envoi (16,3) et les dépasse à la réception (58 à 91).
2. **Beaucoup de petits fichiers en réseau local : l'interface est le frein.** Le code Rust envoie
   3 600 fichiers/s, la vraie application 92. FileZilla en fait 1 425. *Corrigé depuis : voir la section 3.*
3. **S3 : l'envoi des parties une par une coûte cher.** Avec 8 parties en parallèle, le prototype est
   2,4 fois plus rapide à 0 ms, 3,4 fois à 30 ms et 3,9 fois à 100 ms.
4. **Orbit est plus lourd que FileZilla** : 358 Mio au repos contre 43, et 1,2 s pour s'afficher
   contre 0,15 s.
5. **Points forts** : le téléchargement S3 (aucun client testé n'a fait mieux) et la sobriété du code
   Rust. Les 866 transferts mesurés, tous clients confondus, étaient intacts.

## Ce qui est comparé

| Client | Version | Transferts simultanés | Chiffrement SSH négocié |
|---|---|---|---|
| Orbit, providers seuls | 0.7.0, russh 0.66.1, russh-sftp 4.0.0 | 3 fichiers, 1 connexion | chacha20-poly1305 |
| Orbit, vraie interface | idem, WebKitGTK 2.52.6 | 3 fichiers, 1 connexion | idem |
| FileZilla | 3.66.5 (paquet Ubuntu 24.04) | réglé sur 3 (défaut : 2), 1 connexion chacun | aes256-gcm |
| sftp | OpenSSH 9.6p1 | 1 fichier à la fois, non réglable | chacha20-poly1305 |
| rclone | 1.76.1 (binaire officiel) | `--transfers 3` | aes128-gcm |

Pour un gros fichier, rclone apparaît deux fois : **rclone-1**, un seul flux comme Orbit, et **rclone**,
avec ses réglages par défaut (plusieurs flux par fichier). FileZilla gratuit ne gère pas S3.

**Deux types de résultats pour Orbit, à ne pas confondre.** « Providers » : un programme appelle le code
Rust d'Orbit, sans interface. « Interface » : la vraie application, pilotée à la souris.

## 1. Débit SFTP

Médiane de 5 exécutions, connexion comprise. Orbit = providers. En gras : le meilleur.

**Un gros fichier (Mio/s)** : 1 Gio à 0 ms, 256 Mio à 30 et 100 ms

| Latence | Sens | Orbit | FileZilla | sftp | rclone-1 | rclone |
|---|---|---|---|---|---|---|
| 0 ms | envoi | 516 | 586 | 616 | 953 | **955** |
| 0 ms | réception | 422 | 594 | 603 | 626 | **783** |
| 30 ms | envoi | 10,3 | 53,1 | **53,7** | 52,0 | 52,5 |
| 30 ms | réception | 30,3 | 86,4 | 53,0 | 52,7 | **105,7** |
| 100 ms | envoi | 3,2 | 16,5 | **16,9** | 16,4 | 16,5 |
| 100 ms | réception | 9,5 | 28,5 | 16,7 | 16,6 | **37,0** |

**Fichiers de 10 Ko (fichiers/s)** : 5 000 à 0 ms, 300 à 30 ms, 100 à 100 ms

| Latence | Sens | Orbit | FileZilla | sftp | rclone |
|---|---|---|---|---|---|
| 0 ms | envoi | **3 582** | 1 425 | 2 577 | 2 499 |
| 0 ms | réception | 2 030 | 1 015 | 2 013 | **4 032** |
| 30 ms | envoi | 10,5 | **23,1** | 10,7 | 10,3 |
| 30 ms | réception | 14,8 | 15,7 | 8,0 | **18,4** |
| 100 ms | envoi | 5,4 | **6,4** | 3,1 | 2,9 |
| 100 ms | réception | **5,8** | 4,4 | 2,4 | 5,1 |

La dispersion est faible : le plus souvent moins de 5 % autour de la médiane. L'exception est la
réception de 1 Gio par Orbit à 0 ms (366 à 470 Mio/s).

## 2. Débit S3

SeaweedFS 4.59, HTTP sans TLS. Mio/s, médiane de 5. Orbit = providers.

| Latence | Sens | Orbit | rclone-1 | rclone |
|---|---|---|---|---|
| 0 ms | envoi | 172 | 118 | **221** |
| 0 ms | réception | **1 588** | 622 | 538 |
| 30 ms | envoi | 93 | 73 | **155** |
| 30 ms | réception | **973** | 438 | 388 |
| 100 ms | envoi | 48 | 42 | **85** |
| 100 ms | réception | **578** | 301 | 260 |

rclone vérifie en plus la somme MD5 des fichiers : une partie de l'écart vient de là. Les très hauts débits
en réception viennent aussi du relais, qui ne simule pas la montée en régime de TCP.

## 3. La vraie interface

3 exécutions par cas, FileZilla mesuré lui aussi dans sa vraie interface.

| Transfert | Orbit providers | **Orbit interface** | FileZilla |
|---|---|---|---|
| SFTP, 1 Gio, 0 ms, envoi | 516 Mio/s | **273** (*) | 586 |
| SFTP, 1 Gio, 0 ms, réception | 422 Mio/s | **133** (*) | 594 |
| SFTP, 256 Mio, 100 ms, envoi | 3,2 Mio/s | **3,2** | 16,5 |
| SFTP, 256 Mio, 100 ms, réception | 9,5 Mio/s | **9,9** | 28,5 |
| SFTP, 5 000 × 10 Ko, 0 ms, envoi | 3 582 fichiers/s | **92** | 1 425 |
| SFTP, 5 000 × 10 Ko, 0 ms, réception | 2 030 fichiers/s | **89** | 1 015 |
| S3, 1 Gio, 0 ms, envoi | 172 Mio/s | **146** | - |
| S3, 1 Gio, 0 ms, réception | 1 588 Mio/s | **1 216** | - |
| S3, 256 Mio, 100 ms, envoi | 48 Mio/s | **46** | - |
| S3, 256 Mio, 100 ms, réception | 578 Mio/s | **785** | - |

Le chronomètre de l'interface démarre au clic, connexion déjà ouverte : d'où quelques valeurs
légèrement supérieures à celles des providers, surtout sur les transferts de moins d'une seconde. Pour
FileZilla, il démarre à « Traiter la file », connexion comprise, et la file est prête d'avance (sans le
parcours du dossier).

**(*) Ces deux chiffres viennent surtout de la machine de test**, qui n'a pas de carte graphique :
l'affichage est calculé par le processeur. En gelant le processus d'affichage pendant le transfert, on
retrouve 1,81 s à l'envoi (au lieu de 3,75) et 2,27 s à la réception (au lieu de 7,76). À revérifier sur un
PC normal ; l'effet peut exister en machine virtuelle ou en bureau à distance.

**Les petits fichiers, eux, sont une vraie limite d'Orbit.** Fenêtre réduite, donc sans rien à dessiner,
1 000 fichiers prennent encore 7,2 s (contre 8,4 s) et le fil JavaScript reste occupé à 100 %. Il dépense
environ 7 ms par fichier. Le débit varie peu avec le nombre de fichiers : 120 fichiers/s pour 300, 126 pour
1 000, 92 pour 5 000. Cause probable, lue dans le code mais pas profilée : `runTransfer` modifie le store plusieurs
fois par fichier, et `App`, `Header`, `Sidebar`, `ExplorerView` et `TransferDrawer` appellent
`useOrbitStore()` sans sélecteur, donc se redessinent à chaque fois.
Ce plafond ne se voit qu'en réseau rapide : à 30 ms, la latence limite déjà à 10 à 15 fichiers/s.

**Mise à jour : corrigé depuis.** Même scénario (5 000 × 10 Ko, 0 ms, vraie interface), sur une autre machine
de 4 cœurs sans carte graphique, médiane de 3 exécutions (une seule avant correction) :

| Sens | Avant | Après | CPU avant | CPU après |
|---|---|---|---|---|
| envoi | 84 fichiers/s | **1 180** | 159 s | 9 s |
| réception | 81 fichiers/s | **1 066** | 177 s | 10 s |

Le profil de WebKit confirme la cause : 90 % du fil JavaScript partait dans des rendus React. Une seconde
cause était cachée derrière : deux animations permanentes (pulsation du compteur, glissement des barres)
faisaient redessiner la fenêtre sans arrêt et limitaient à 650 fichiers/s. Ce qui limite maintenant est
l'aller-retour entre l'interface et le code Rust, fait pour chaque fichier.

## 4. CPU et mémoire pendant les transferts

Sur 1 Gio à 0 ms ; les autres cas sont en annexe. PSS de tous les processus du client.

| Transfert | | Orbit providers | Orbit interface | FileZilla | sftp | rclone |
|---|---|---|---|---|---|---|
| SFTP envoi | CPU (s) | 2,1 | 8,5 (*) | 1,7 | 1,6 | 1,3 |
| | RAM (Mio) | 7 | 516 | 76 | 5 | 89 |
| SFTP réception | CPU (s) | 2,1 | 17,3 (*) | 1,7 | 2,0 | 2,3 |
| | RAM (Mio) | 15 | 539 | 80 | 6 | 132 |
| S3 envoi | CPU (s) | 1,4 | 11,5 (*) | - | - | 4,3 |
| | RAM (Mio) | 50 | 543 | - | - | 82 |
| 5 000 fichiers, envoi | CPU (s) | 1,3 | 160 (*) | 6,0 | 1,0 | 2,0 |
| | RAM (Mio) | 13 | 657 | 79 | 4 | 75 |

(*) Gonflé par l'affichage sans carte graphique. Sur 1 000 petits fichiers, 60 % du CPU de WebKit
disparaît fenêtre réduite. La RAM est aussi concernée, dans une proportion non mesurée.

## 5. Démarrage, repos, taille

5 démarrages, sans connexion enregistrée.

| | Orbit | FileZilla |
|---|---|---|
| Fenêtre visible, à chaud | 0,62 s | 0,12 s |
| Interface affichée, à chaud | 1,19 s | 0,15 s |
| Interface affichée, à froid (cache disque vidé) | 2,05 s | 0,26 s |
| RAM au repos (PSS), à chaud | 358 Mio (Orbit 91, WebKitWebProcess 251, WebKitNetworkProcess 18) | 43 Mio |
| CPU au repos | 0 % | 0 % |
| Taille propre | 24,7 Mio (binaire) | 17,5 Mio (4 paquets) |
| Dépendances en plus de GTK 3 | 387 Mio (WebKitGTK 122, LLVM 137, Mesa 42…) | 42 Mio, dont FileZilla |

La plupart des bureaux Linux ont déjà LLVM et Mesa, et souvent WebKitGTK. Le paquet `.deb` n'a pas été
construit : 24,7 Mio est la taille du binaire.

## Les pistes, vérifiées

### SFTP : les réglages par défaut brident bien le débit

| Réglage (prototype) | Envoi 30 ms | Envoi 100 ms | Réc. 30 ms | Réc. 100 ms |
|---|---|---|---|---|
| Orbit aujourd'hui | 10,3 | 3,2 | 30,7 | 9,5 |
| Mêmes limites, tampon de 256 Kio | 14,2 | 4,3 | 31,2 | 9,6 |
| 64 requêtes | 52,8 | 16,2 | 31,5 | 9,6 |
| 64 requêtes, fenêtre SSH de 16 Mio | 51,9 | 16,3 | 180 | 58,4 |
| 128 requêtes, fenêtre SSH de 32 Mio | 56,3 | 17,4 | 263 | 91,4 |

- **Envoi** : russh-sftp limite à 16 écritures de 32 Kio, soit 512 Kio en route. Le commentaire de
  `UPLOAD_RESUME_MARGIN` (`src-tauri/src/sftp/client.rs`) parle de 256 Kio par requête : c'est vrai des lectures,
  pas des écritures.
- **Tampon mal ajusté** : un paquet contient un peu moins de 32 Kio de données. Le tampon de 64 Kio
  d'Orbit part donc en trois requêtes, dont une de quelques dizaines d'octets, et un tiers des 16 places est gâché.
- **Réception** : le frein est la fenêtre du canal SSH (2 Mio par défaut dans russh). Plus de requêtes
  sans l'agrandir ne change rien.
- À l'envoi, personne ne dépasse 17 Mio/s à 100 ms : c'est la fenêtre du serveur OpenSSH.

### S3 : envoyer les parties en parallèle

| Parties de 8 Mio en vol | 0 ms | 30 ms | 100 ms | RAM à 100 ms |
|---|---|---|---|---|
| Orbit aujourd'hui | 180 | 94 | 49 | 38 Mio |
| 2 | 334 | 177 | 87 | 37 Mio |
| 4 | 439 | 272 | 143 | 85 Mio |
| 8 | 438 | 322 | 191 | 117 Mio |
| 16 | 443 | 331 | 211 | 133 Mio |

Au-delà de 8, le gain est faible. En téléchargement, découper en morceaux ne gagne qu'à 0 ms et **ralentit**
ici à 30 et 100 ms : à ne pas faire sans mesure sur un vrai S3, où chaque connexion peut être limitée.

### Petits fichiers avec latence (mesuré en plus)

Un envoi coûte 5 allers-retours : vérifier la destination, ouvrir, écrire, fermer, renommer. Passer de 3 à 8
transferts simultanés donne ×3,0 à 30 ms et ×2,5 à 100 ms (providers, 100 fichiers).
Sur une connexion partagée, le coût monte à 8 à 10 allers-retours à 30 ms : l'effet disparaît quand les
données sont acquittées aussitôt, ce qui désigne les acquittements TCP différés. FileZilla y échappe
avec une connexion par transfert, d'où son avance à 30 ms.

## Améliorations, par gain estimé

| # | Amélioration | Gain mesuré sur prototype | Effort |
|---|---|---|---|
| 1 | SFTP : `new_with_config` avec 64 requêtes ou plus, `window_size` de 16 Mio ou plus | à 100 ms : **×5** envoi, **×6 à ×9** réception | faible. Adapter `UPLOAD_RESUME_MARGIN` si plus de 8 Mio peuvent être en route |
| 2 | Interface : regrouper les mises à jour du store, s'abonner par sélecteurs | **fait** : d'environ 85 à plus de 1 000 fichiers/s (section 3) | moyen |
| 3 | S3 : 4 à 8 parties en parallèle | **×2,4 à ×3,9** | moyen : la reprise suppose des parties envoyées dans l'ordre |
| 4 | Petits fichiers : 8 transferts simultanés, réglable ; éventuellement plusieurs connexions SSH | **fait** (8 transferts, une connexion) : ×1,6 à ×2,6 à 30 ms dans l'interface | faible à moyen. Attention à la RAM S3 avec le point 3 |
| 5 | SFTP : préférer AES-GCM à ChaCha20 | sans latence : **×1,6** envoi, **×1,5** réception (prototype) | faible, mais à réserver aux processeurs avec AES matériel |
| 6 | SFTP : tampon de 256 Kio au lieu de 64 | sans latence : **×1,5** en réception | très faible |
| 7 | Affichage : moins de flou (`backdrop-blur`) et d'animations continues pendant un transfert | utile surtout sans carte graphique | faible |
| 8 | Démarrage et RAM au repos | non estimé ; l'essentiel vient de WebKit | élevé |

Je commencerais par 1 et 6, faits ensemble : quelques lignes, et le plus gros écart avec les autres disparaît.

## Après le premier correctif : réglages SFTP

Les chiffres du reste du rapport datent d'avant ce correctif. Il porte les écritures en vol à 64,
la fenêtre SSH à 16 Mio, le tampon à 256 Kio et le délai de réponse à 30 s. Seul Orbit a été
remesuré, sur la même machine ; les autres clients gardent leurs chiffres.

| Médianes (moteur seul, 5 répétitions) | Avant | Après |
|---|---|---|
| Gros fichier, 0 ms, envoi / réception (Mio/s) | 516 / 422 | 592 / 612 |
| Gros fichier, 30 ms, envoi / réception (Mio/s) | 10,3 / 30,3 | 50,6 / 95,9 |
| Gros fichier, 100 ms, envoi / réception (Mio/s) | 3,2 / 9,5 | 15,8 / 31,6 |
| 5 000 petits fichiers, 0 ms, envoi / réception (fichiers/s) | 3 582 / 2 030 | 3 631 / 3 034 |
| **Vraie interface**, 100 ms, envoi / réception (Mio/s, 3 répétitions) | 3,2 / 9,9 | 16,5 / 35,4 |

- **Lectures laissées à 16** : le prototype va plus vite avec 32 ou 64, mais chaque lecture demandée
  en plus fait attendre le reste de la session sur une connexion lente.
- **Connexion lente (essai unique)** : avant, trois téléchargements simultanés échouaient à 8 et
  4,8 Mbit/s, le délai de 10 s étant dépassé. Ils aboutissent avec 30 s.
- **Contrepartie** : navigation et transferts partageaient une session. Pendant trois envois, lister un
  dossier prenait plus longtemps (essai unique, 1 à 5 listages par cas) : 8,5 → 25 s à 8 Mbit/s et
  5 → 12 s à 20 Mbit/s, entre 16 et 64 écritures en vol. Voir la section suivante.

Mesures : `results/sftp-tuned.jsonl` et `results/sftp-tuned-gui.jsonl`. Les essais sur connexion
lente ont été faits avec des scripts jetables, non conservés ici.

## Après le deuxième correctif : navigation séparée des transferts

Les transferts passent par un second canal SFTP de la même connexion SSH, ouvert au premier transfert.
Si le serveur le refuse (`MaxSessions 1`), ils reprennent le canal de la navigation, comme avant.

**Ouvrir un dossier pendant trois transferts** (secondes, médiane ; 30 ms de latence) :

| Connexion, sens des transferts | Une session (avant) | **Deux canaux (Orbit)** | Deux connexions SSH | Deux canaux, moins de données en route (prototype) |
|---|---|---|---|---|
| 8 Mbit/s, envoi | 20,7 | **8,6** | 0,7 | 1,5 |
| 8 Mbit/s, réception | 41,9 | **12,8** | 0,7 | 2,6 |
| 20 Mbit/s, envoi | 9,4 | **3,5** | 0,35 | 0,6 |
| 20 Mbit/s, réception | 20,4 | **5,2** | 0,35 | 1,1 |

Le lien reste occupé à plus de 90 % dans tous les cas. Deux exécutions par cas, une seule pour le prototype ;
de 2 à 100 listages par case, les cas les plus lents en ayant le moins.

- **Le second canal ne suffit pas à rendre la navigation fluide.** Les deux canaux partagent une connexion
  TCP : une demande attend derrière ce qui est déjà parti pour les transferts, jusqu'à 2 Mio à l'envoi (la
  fenêtre d'OpenSSH), soit 2 s à 8 Mbit/s. Or ouvrir un dossier demande quatre allers-retours successifs.
- **Une deuxième connexion SSH** règle le problème, mais elle refait l'authentification :
  confirmation de l'agent ou notification MFA une seconde fois (Orbit ne gère pas les codes MFA à saisir), limites de connexions du serveur, et
  derrière un bastion il faut aussi une deuxième connexion au bastion. La clé d'hôte, elle, peut être
  comparée à celle de la première connexion, sans nouvelle question.
- **Piste sans nouvelle authentification** : adapter les données en route à la vitesse du lien. Le
  prototype les limitait à des valeurs fixes, trop basses pour un serveur éloigné. Voir la section suivante.

**Débit**, avant et après, sur la même machine (plus lente que celle du reste du rapport), médianes de 5 :

| | Envoi avant | Envoi après | Réception avant | Réception après |
|---|---|---|---|---|
| Gros fichier, 0 ms (Mio/s) | 402 | 396 | 424 | 420 |
| Gros fichier, 30 ms (Mio/s) | 48,8 | 47,2 | 90,5 | 83,8 |
| Gros fichier, 100 ms (Mio/s) | 15,6 | 15,2 | 30,3 | 28,7 |
| 5 000 petits fichiers, 0 ms (fichiers/s) | 2 509 | 2 533 | 2 133 | 2 096 |
| 300 petits fichiers, 30 ms (fichiers/s) | 9,9 | 9,9 | 13,5 | 12,7 |
| 100 petits fichiers, 100 ms (fichiers/s) | 5,4 | 5,3 | 5,8 | 5,7 |

L'écart avec latence est surtout l'ouverture du canal, payée une fois par connexion : 0,2 s à 30 ms et 0,4 à 0,5 s à
100 ms sur un gros fichier, quel que soit le sens. Il pèse ici parce que chaque mesure ne dure que quelques secondes.
Exception : la réception de 300 petits fichiers à 30 ms perd 1,4 s, dans la dispersion des mesures (11,6 à 14,2 fichiers/s avant).

Le relais (`slow_relay.rs`) partage le lien entre les connexions avec une file de 128 Kio. Une box qui met
bien plus de données en attente ralentirait aussi une deuxième connexion. Mesures : `results/browse.jsonl` et
`results/sftp-channel.jsonl`.

## Après le troisième correctif : données en route adaptées au lien

Un régulateur (`src-tauri/src/sftp/pacing.rs`) chronomètre les réponses du serveur aux lectures et aux écritures
des transferts. Quand elles s'allongent, une file se forme : il retient les demandes suivantes pour viser
environ 100 ms d'attente. Toutes les 30 s, il laisse le lien se vider un instant pour mesurer de nouveau
son temps de réponse à vide, au cas où le réseau aurait changé.

**Ouvrir un dossier pendant trois transferts** (secondes, médiane [min - max] de 2 exécutions, 30 ms) :

| Connexion, sens des transferts | Une session (à l'origine) | Deux canaux | **Deux canaux et régulateur (Orbit)** | Lien occupé, sans → avec régulateur |
|---|---|---|---|---|
| 8 Mbit/s, envoi | 20,7 | 8,7 | **0,7** [0,6 - 0,8] | 93 → 94 % |
| 8 Mbit/s, réception | 41,9 | 12,8 | **1,2** [0,3 - 1,8] | 93 → 89 % |
| 20 Mbit/s, envoi | 9,4 | 3,5 | **0,6** [0,4 - 0,6] | 92 → 92 % |
| 20 Mbit/s, réception | 20,4 | 5,2 | **0,8** [0,6 - 1,2] | 92 → 92 % |

C'est proche d'une deuxième connexion SSH (0,35 à 0,7 s), sans ses inconvénients.

**Débit**, sans et avec régulateur, exécutions alternées, médianes de 5 :

| | Envoi sans | Envoi avec | Réception sans | Réception avec |
|---|---|---|---|---|
| Gros fichier, 0 ms (Mio/s) | 407 | 420 | 429 | 449 |
| Gros fichier, 30 ms (Mio/s) | 47,9 | 47,4 | 86,9 | 84,3 |
| Gros fichier, 100 ms (Mio/s) | 15,3 | 15,2 | 29,1 | 28,1 |
| 5 000 petits fichiers, 0 ms (fichiers/s) | 2 579 | 2 577 | 2 136 | 2 038 |
| 300 petits fichiers, 30 ms (fichiers/s) | 9,9 | 9,9 | 12,2 | 11,8 |
| 100 petits fichiers, 100 ms (fichiers/s) | 5,3 | 5,3 | 5,7 | 5,6 |

- La perte de 3 % en réception d'un gros fichier vient au moins en partie de la montée en régime, qui part
  de 512 Kio en route. Elle pèse moins sur un transfert plus long.
- **Si le serveur n'accepte qu'un canal** (`MaxSessions 1`), le régulateur ne sert pas : l'attente est celle
  de la colonne « Une session ».
- Le relais ne simule ni pertes ni variations de latence (Wi-Fi, 4G) : à vérifier sur une vraie connexion.
  Le changement de débit et de latence en cours de transfert n'est testé qu'en simulation (tests unitaires).

Mesures : `results/browse.jsonl` (`paced` et `channel-rerun`) et `results/sftp-paced.jsonl`.

## Après le quatrième correctif : 8 transferts simultanés

Orbit passe de 3 à 8 transferts à la fois, toujours sur une seule connexion SSH et un seul canal SFTP. Le
nombre se règle de 1 à 10. Mesuré sur la machine de la mise à jour de la section 3, SHA-256 vérifié.

**Vraie interface**, exécutions alternées, médianes de 3 (fichiers de 10 Ko, fichiers/s) :

| | Envoi, 3 | Envoi, 8 | Réception, 3 | Réception, 8 |
|---|---|---|---|---|
| 5 000 fichiers, 0 ms | 916 | **1 250** | 789 | **1 298** |
| 300 fichiers, 30 ms | 10,9 | **28,6** | 14,5 | **23,2** |

La version à 3 transferts est plus lente ici que dans la section 3 (1 180 et 1 066) : la machine varie d'un
moment à l'autre, donc seules les colonnes d'un même tableau se comparent.

**Moteur seul** :

| | Envoi, 3 | Envoi, 8 | Réception, 3 | Réception, 8 |
|---|---|---|---|---|
| SFTP, 100 petits fichiers, 100 ms (fichiers/s) | 5,7 | 12,8 | 6,1 | 9,0 |
| SFTP, 8 × 128 Mio, 0 ms (Mio/s) | 534 | 547 | 591 | 573 |
| SFTP, 8 × 32 Mio, 30 ms (Mio/s) | 53 | 56 | 125 | 144 |
| SFTP, 8 × 16 Mio, 100 ms (Mio/s) | 15 | 16 | 28 | 35 |
| S3, 300 petits fichiers, 30 ms (fichiers/s) | 89 | 224 | 90 | 223 |
| S3, 8 × 64 Mio, 30 ms (Mio/s) | 218 | 314 | 1 013 | 1 161 |

Médianes de 3 pour les petits fichiers à 100 ms et les gros à 0 ms, moyennes de 2 pour le reste.

- **Connexions lentes** (2 à 20 Mbit/s, 30 ms, 8 fichiers, un essai par cas) : aucun échec de transfert à 8, lien
  occupé à 89 % ou plus, et un dossier s'ouvre aussi vite qu'à 3 (0,6 à 1,9 s, médianes).
- **Mémoire** : 8 gros envois S3 prennent environ 220 Mio au lieu de 120, chacun gardant ses parties de 8 Mio.
  En SFTP, l'application ne prend pas plus de mémoire sur les petits fichiers.
- **Pas testé à 8** : Kubernetes, qui lance un `kubectl` par transfert, et les serveurs qui limitent le débit
  ou les demandes par compte.

## Après le cinquième correctif : petits paquets envoyés sans attendre

Orbit demandait `nodelay` à russh, mais russh ne l'applique que dans `connect`, pas dans `connect_stream`,
qu'Orbit utilise. Le système retenait donc les petits paquets (algorithme de Nagle) jusqu'à l'acquittement du
précédent, que le serveur peut différer de 40 ms. C'est l'effet constaté plus haut dans « Petits fichiers avec
latence ». Orbit règle maintenant l'option lui-même sur la connexion.

Avant et après, exécutions alternées, médianes de 3 (9 pour l'interface à 0 ms), fichiers/s, SHA-256 vérifié :

| | Envoi avant | Envoi après | Réception avant | Réception après |
|---|---|---|---|---|
| Vraie interface, 5 000 fichiers, 0 ms | 1 883 | 1 947 | 1 631 | 1 737 |
| Vraie interface, 300 fichiers, 30 ms | 28,9 | **47,4** | 24,7 | **42,2** |
| Moteur seul, 300 fichiers, 30 ms, 3 transferts | 10,3 | **19,3** | 13,8 | **23,4** |
| Moteur seul, 300 fichiers, 30 ms, 8 transferts | 30,0 | **50,1** | 25,7 | **37,7** |
| Moteur seul, 100 fichiers, 100 ms, 8 transferts | 13,1 | 14,2 | 8,9 | 9,5 |

La machine était plus rapide que pour la section précédente : ne comparer que les colonnes d'un même tableau.
Sur une connexion lente (4,8 et 20 Mbit/s, un essai par cas), le débit et l'ouverture des dossiers ne changent pas.

## Après le sixième correctif : parties S3 gardées une seule fois

Orbit lisait chaque partie de 8 Mio dans un tampon réutilisé, puis en donnait une copie au SDK S3. Il lui donne
maintenant le tampon lui-même et en crée un autre pour la partie suivante. Envoi de 8 × 64 Mio, moteur seul,
pic de mémoire (RSS), médiane [min - max] de 5 exécutions alternées :

| Envois simultanés, latence | Avant (Mio) | Après (Mio) |
|---|---|---|
| 1, 0 ms | 60 [59 - 62] | **44** [43 - 44] |
| 3, 0 ms | 130 [122 - 140] | **106** [90 - 114] |
| 8, 0 ms | 211 [202 - 219] | **170** [154 - 194] |
| 8, 30 ms | 219 [210 - 242] | **162** [139 - 184] |

Le débit ne change pas : 119 et 117 Mio/s pour un envoi à la fois (15 exécutions chacun), 305 et 305 pour 8 à
0 ms, 267 et 258 pour 8 à 30 ms (5 exécutions).

## Orbit corrigé face à FileZilla

Les deux applications dans leur vraie interface, à tour de rôle sur la même machine (4 cœurs, sans carte
graphique), le 1er janvier 2027. Médianes de 3 exécutions, 72 transferts, SHA-256 vérifié. Orbit avec les
correctifs SFTP ci-dessus (`4b66ba3`) et son réglage par défaut ; FileZilla 3.66.5, dont le défaut est de 2 transferts.

**Petits fichiers de 10 Ko (fichiers/s)**

| | Orbit (8) | FileZilla réglé sur 8 | FileZilla réglé sur 3 |
|---|---|---|---|
| 5 000, 0 ms, envoi | **1 367** | 1 259 | 821 |
| 5 000, 0 ms, réception | **1 188** | 927 | 649 |
| 300, 30 ms, envoi | 46,6 | **52,9** | 22,6 |
| 300, 30 ms, réception | **41,2** | 38,0 | 15,2 |

**Un gros fichier (Mio/s)**

| | Orbit | FileZilla |
|---|---|---|
| 1 Gio, 0 ms, envoi | 401 | 404 |
| 1 Gio, 0 ms, réception | 450 | 434 |
| 256 Mio, 30 ms, envoi | 51,0 | 52,4 |
| 256 Mio, 30 ms, réception | **104,6** | 82,9 |
| 256 Mio, 100 ms, envoi | 16,0 | 16,3 |
| 256 Mio, 100 ms, réception | **33,2** | 28,2 |

- Le temps de FileZilla comprend l'ouverture de ses connexions, celui d'Orbit non : il est déjà connecté pour
  afficher les dossiers. Les écarts de moins de 10 % ne départagent personne.
- **Mémoire au plus haut** : 517 à 563 Mio pour Orbit, 81 à 103 pour FileZilla (médianes).
- **Pourquoi FileZilla envoie mieux les petits fichiers à 30 ms** : il fait 4 allers-retours par fichier, Orbit 5.
  Le journal du serveur (un envoi de 300 fichiers par application) montre `realpath`, `open`, `write`, `close` pour
  FileZilla, et `stat`, `open`, `write`, `close`, `rename` pour Orbit. Un fichier occupe sa place 131 ms contre 163,
  soit 4,4 et 5,4 fois 30 ms.
- Ces étapes ne sont pas du gaspillage : Orbit écrit dans un fichier temporaire puis le renomme, et garde les
  permissions du fichier remplacé. FileZilla ouvre la destination avec `TRUNCATE` : un envoi coupé laisse un
  fichier incomplet à la place de l'ancien.
- **Corrigé depuis** : `stat` et `open` du fichier temporaire ne dépendent pas l'un de l'autre. Orbit les envoie
  maintenant ensemble, soit 4 allers-retours, avec les mêmes protections. Voir ci-dessous.

**Après ce correctif**, envoi de petits fichiers (fichiers/s) :

| | Orbit avant | Orbit après | FileZilla réglé sur 8 |
|---|---|---|---|
| Vraie interface, 300 fichiers, 30 ms | 46,5 | **57,3** | 53,2 |
| Vraie interface, 5 000 fichiers, 0 ms | 1 378 | 1 368 | 1 271 |
| Moteur seul, 300 fichiers, 30 ms | 49,2 | **61,1** | |
| Moteur seul, 100 fichiers, 100 ms | 14,1 | **17,3** | |

Exécutions alternées, médianes de 4 pour l'interface et de 3 pour le moteur. Ces mesures ne sont pas dans
`versus.jsonl`.

Données : `results/versus.jsonl`. Pour rejouer : `versus.py` (voir [README.md](README.md)).

## Ce qu'on peut dire en public

À jour après les six correctifs. « Par rapport à avant » désigne Orbit 0.7.0.

**Honnête aujourd'hui**, en citant la méthode :
- « Vers un serveur éloigné, les gros fichiers partent environ 5 fois plus vite qu'avant et arrivent environ
  3 fois plus vite » : à 100 ms de latence, 3,2 → 15 Mio/s en envoi et 9,5 → 28 en réception.
- « On peut parcourir ses dossiers pendant les transferts, même sur une connexion lente » : 9 à 42 s → environ
  1 s pendant trois transferts. Préciser : lien simulé de 8 à 20 Mbit/s, moteur seul, et serveur qui accepte
  deux canaux.
- « Aussi rapide que FileZilla en SFTP dans nos tests sous Linux » : voir la section précédente. Préciser la version
  (3.66.5, pas la dernière) et la latence simulée.
- « Le contenu des fichiers a été vérifié par somme de contrôle après chaque transfert mesuré. »
- « Le moteur SFTP d'Orbit, écrit en Rust, utilise moins de 20 Mio de mémoire » (17,2 au maximum), ou « moins de
  60 Mio » avec S3 : providers seuls, à ne jamais présenter comme la mémoire de l'application.
- « Téléchargement S3 rapide : au moins au niveau de rclone dans nos tests », en précisant serveur local et
  sans TLS.
- « Le binaire fait environ 25 Mo », en précisant qu'il s'appuie sur WebKitGTK.

**À éviter**
- « Plus rapide que FileZilla », sans précision : vrai pour recevoir un gros fichier d'un serveur éloigné, faux pour
  l'envoi d'un gros fichier (à égalité). Pour les petits fichiers, l'avance est faible à 8 transferts chacun.
- « Plus rapide que rclone » en SFTP : à 100 ms, il reçoit un gros fichier à 37 Mio/s avec ses réglages par défaut.
- « Navigation plus fluide que FileZilla » pendant les transferts : pas comparée. FileZilla ouvre une
  connexion par transfert, donc il n'a probablement pas ce problème.
- « Léger » ou « peu gourmand » : environ 8 fois la RAM de FileZilla au repos.
- « Des milliers de fichiers par seconde » : vrai du code Rust, pas de l'application (un peu plus de 1 000).
- Tout chiffre S3 absolu, ou toute comparaison avec Cyberduck et WinSCP, pas encore testés.

**Phrase prête à l'emploi** : « Transferts SFTP de gros fichiers environ 5 fois plus rapides en envoi et 3 fois en
réception vers les serveurs éloignés, et des dossiers qui s'ouvrent en environ une seconde pendant les
transferts, même sur une connexion lente. » En note : « Par rapport à Orbit 0.7.0. Débit à 100 ms de latence ;
navigation pendant trois transferts, sur un lien simulé de 8 à 20 Mbit/s. »

## Méthode

- Machine : VM à 4 cœurs Intel Xeon, 16 Go, noyau 6.18, Ubuntu 24.04. Clients et serveurs ensemble,
  fichiers en mémoire (tmpfs) pour ne pas mesurer le disque.
- 5 répétitions (3 dans l'interface et pour les prototypes SFTP à 100 ms), clients dans un ordre
  aléatoire à chaque répétition.
- **Tailles réduites avec latence**, sinon la campagne durait des heures : 256 Mio au lieu de 1 Gio, 300 puis 100
  petits fichiers au lieu de 5 000. Contrôle : 1 000 fichiers à 30 ms donnent 10,1 fichiers/s, contre 10,5 pour 300.
- **Latence** : `tc netem` est absent du noyau. Un relais TCP retarde les données de la moitié de
  l'aller-retour dans chaque sens. Vérifié : 30,4 et 100,5 ms mesurés, avec plus de 2 600 Mio/s de passage.
- Intégrité : SHA-256 comparé à l'original après chaque transfert de la campagne.
- CPU et RAM : somme de tous les processus du client, PSS lu dans `smaps_rollup` toutes les 50 à 200 ms.
- Les scénarios SFTP avec latence ont tourné en parallèle, car ils utilisent peu le processeur. Contrôle : une
  série refaite seule à 30 ms diffère de −2,5 à +5,7 %.

## Limites

- Le relais ne simule ni pertes, ni démarrage lent de TCP, ni bande passante limitée. Sur une vraie connexion
  à 20 Mbit/s, tous les clients seraient à égalité : les écarts SFTP comptent quand le lien
  dépasse environ 25 Mbit/s à 100 ms ou 85 Mbit/s à 30 ms.
- Pas de carte graphique, ce qui pénalise l'interface d'Orbit bien plus que FileZilla.
- FileZilla vient d'Ubuntu, ce n'est pas sa dernière version. Son site n'était pas joignable.
- S3 local sans TLS : un vrai S3 donnera d'autres valeurs absolues.
- La RAM des scénarios avec latence est un peu sous-estimée : des copies du même programme tournaient en
  même temps et partageaient leur mémoire. Se fier aux valeurs à 0 ms.
- Un démarrage d'Orbit sur 20 a été refait : la capture d'écran servant de chronomètre avait échoué.
- Les prototypes n'ont ni pause, ni reprise, ni fichier temporaire : le gain final peut être un peu plus faible.
