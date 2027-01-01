# Directives du Projet Orbit

Ce fichier définit les règles et contraintes que les agents d'assistance doivent toujours respecter sur ce projet.

## Qualité et Validation du Code avant tout Commit / Push

Avant d'effectuer tout `git commit` ou `git push`, les étapes suivantes sont **obligatoires** :

1. **Formatage Rust (Impératif)** :
   - Toujours exécuter `cargo fmt --manifest-path src-tauri/Cargo.toml` et vérifier avec `cargo fmt --manifest-path src-tauri/Cargo.toml -- --check`.
   - La CI échoue immédiatement si le formatage Rust n'est pas appliqué.

2. **Linters & Tests Rust** :
   - Exécuter `cargo clippy --manifest-path src-tauri/Cargo.toml` (zéro warning toléré).
   - Exécuter `cargo test --manifest-path src-tauri/Cargo.toml`.

3. **Validation Frontend** :
   - Exécuter `npm run build` (validation TypeScript `tsc` et compilation Vite).
   - Exécuter `npm test` (suite de tests unitaires node:test).

## Traductions (FR / EN)

L'interface existe en français et en anglais. Aucun texte affiché ne doit être écrit en dur :

1. **Frontend** : tout texte passe par `t(...)` / `i18n.t(...)` et une clé ajoutée dans `src/i18n/locales/fr` **et** `src/i18n/locales/en`.
2. **Backend Rust** : les erreurs et avertissements s'écrivent `coded("groupe.nom", "English technical text").with("param", valeur)`, avec la clé `groupe.nom` traduite dans les deux `errors.json`. `internal("…")` est réservé aux pannes que l'utilisateur n'est pas censé rencontrer. Une erreur sans code ne compile pas.
3. **Garde-fous** : `npm test` échoue sur un texte en dur, un code sans traduction ou des catalogues différents. La liste `ALLOWED` de `src/i18n/hardcodedText.test.ts` ne sert qu'aux noms propres, termes techniques et exemples de saisie.
