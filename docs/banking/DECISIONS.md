# Journal des décisions — Synchronisation Open Banking

Ce document recense les décisions d'architecture, de sécurité et de produit actées pour l'intégration Open Banking dans **Budget Flow**. Il fait foi entre les phases de développement.

---

## Décisions produit & réglementaires

### D1 — Accès via agrégateur agréé AISP (redirection SCA)
- **Statut** : Actée (29/11/2026)
- **Décision** : L'utilisateur se connecte à sa banque uniquement via redirection SCA opérée par un agrégateur agréé AISP. Budget Flow ne voit et ne stocke jamais d'identifiants bancaires. L'accès est strictement en **lecture seule** (AIS, aucune initiation de paiement / PIS).
- **Provider initial** : **Enable Banking** (agréé FIN-FSA, passeporté EEE, compatible usage personnel auto-hébergé en mode production restreint), isolé derrière une interface `BankProvider` afin de permettre d'autres providers (ex. Powens) ultérieurement.

### D2 — Comptes bancaires partagés par le foyer
- **Statut** : Actée (29/11/2026)
- **Décision** : Cohérent avec le modèle actuel sans propriétaire sur les transactions, la lecture des comptes bancaires et de leurs opérations est ouverte à tous les membres du foyer.
- **Conséquence** : `bank_connections.owner` enregistre uniquement le titulaire du consentement (qui doit le renouveler). Les secrets/tokens restent strictement inaccessibles à tous les utilisateurs via l'API. La déconnexion d'une banque exige une confirmation explicite car elle affecte tout le foyer.

### D3 — Exclusion des opérations en attente (`pending`) dans le MVP
- **Statut** : Actée (29/11/2026)
- **Décision** : Seules les opérations comptabilisées (`BOOK` / `booked`) sont synchronisées dans le MVP.
- **Conséquence** : Suppression de l'ambiguïté de remplacement `pending → booked`. Le champ `status` est néanmoins prévu au schéma pour une évolution ultérieure.

### D4 — Modèle auto-hébergé avec clés propres au foyer (Option A)
- **Statut** : Actée (29/11/2026)
- **Décision** : Chaque foyer enregistre sa propre application chez l'agrégateur et fournit ses clés par variables d'environnement / fichiers secrets sur son serveur.
- **Règles non négociables éditeur** :
  - **Aucune clé partagée** par le projet.
  - **Aucune télémétrie** (en particulier aucune donnée bancaire).
  - **Aucun service hébergé** par le projet.
  - Formulation factuelle uniquement : ne jamais présenter le logiciel comme « certifié », « garanti » ou « conforme DSP2 ».

---

## Décisions d'architecture

### D5 — Service sidecar Node.js 20 / TypeScript (`banking-sidecar/`)
- **Statut** : Actée (29/11/2026)
- **Décision** : Implémenter le backend Open Banking dans un service dédié `banking-sidecar/` (Node.js 20+, TypeScript strict, Fastify, Zod, Pino) derrière Nginx (`/api/banking/*`), plutôt que dans PocketBase JSVM (`pb_hooks`).
- **Justification** : Typage strict, écosystème éprouvé (`zod`, `jose`, `pino`, `fastify`), tests unitaires et d'intégration fiables (Vitest), réduction des risques d'erreurs d'API JSVM PocketBase (≥ 0.23).
- **Communication** : Le front n'appelle jamais l'agrégateur directement. Il appelle `/api/banking/*` avec son jeton de session PocketBase (vérifié à chaque requête). Le sidecar accède à PocketBase via un compte de service dédié.

### D6 — Feature flag désactivé par défaut et fail-fast au démarrage
- **Statut** : Actée (01/12/2026 — Phase 0)
- **Décision** : `BANKING_ENABLED=false` par défaut. Lorsque `BANKING_ENABLED=true`, le sidecar valide l'intégralité de sa configuration avec `zod` au démarrage et **refuse de démarrer** si :
  - `PUBLIC_BASE_URL` n'utilise pas `https://`,
  - `BANKING_ENCRYPTION_KEY` est absente ou invalide (doit être une clé hexadécimale de 64 caractères = 256 bits),
  - la configuration PocketBase (URL + identifiants de service) est incomplète,
  - la configuration Enable Banking (`ENABLE_BANKING_APP_ID`, `ENABLE_BANKING_PRIVATE_KEY_PATH`, `ENABLE_BANKING_ENV`) est incomplète ou invalide.

### D7 — Module pur partagé de normalisation des transactions
- **Statut** : Actée (01/12/2026 — Phase 0)
- **Décision** : Extraction de la normalisation d'une transaction brute dans `src/lib/transactionNormalizer.ts` (module pur, sans I/O) :
  - Conversion des montants par analyse de chaîne décimale en **centimes entiers** (jamais `parseFloat`), garantissant l'exactitude arithmétique.
  - Normalisation des dates vers `booking_date` (ISO `YYYY-MM-DD`), `date` (`DD/MM/YYYY`, compatibilité arrière) et `mois` (`MM/YYYY`).
  - Branchement direct sur `autoCategorize` et `resolveTypeForCategory`.
  - Réutilisé par `CSVImporter.tsx` pour garantir une source unique de vérité et zéro régression sur l'import CSV.

---

## Ajustements issus de la spécification vérifiée Enable Banking (§17)

- **Domaine API** : utiliser uniquement `https://api.enablebanking.com` (`api.tilisy.com` est déprécié).
- **Identifiants de compte (`bank_accounts`)** : stocker `identification_hash` (clé stable entre sessions, unique par connexion) et `account_uid` (propre à la session, mis à jour lors d'un renouvellement de consentement).
- **Idempotence des transactions (`transactions`)** : `external_id = entry_reference` avec index unique partiel sur `(bank_account, external_id)`. Si `entry_reference` est absent, repli documenté sur une empreinte préfixée `fp:`.
- **Expiration du consentement** : `bank_connections.consent_expires_at` calculé depuis `access.valid_until` renvoyé par l'API (borné par `maximum_consent_validity` de la banque via `GET /aspsps`), et non depuis une durée fixe.
- **Séparation des environnements** : variable `ENABLE_BANKING_ENV=SANDBOX|PRODUCTION` pour empêcher tout mélange de clés.

---

## Suivi des phases

| Phase | Statut | Notes |
|---|---|---|
| Phase 0 — Fondations | Terminée (01/12/2026) | Branche `feature/open-banking`, Vitest/ESLint/gitleaks/CI, `banking-sidecar/` (`/health` + validation env), module pur `transactionNormalizer`, `AGENTS.md`, `DECISIONS.md`. |
| Phase 1 — Socle serveur & sécurité | Terminée (01/12/2026) | Migrations PB (`bank_connections` règles `null` + `bank_accounts`), AES-256-GCM (`node:crypto`), `BankProvider` + Enable Banking (`jose` RS256 + Zod), routes `status`/`aspsps`/`connect`/`callback`, rate-limit, Nginx durci, tests T1–T4, T6, T7, T10, T12 verts. |
| Phase 2 — Synchro idempotente | Terminée (01/12/2026) | Migration additive `transactions` (index unique partiel), polling/quotas/pagination/retry/circuit breaker, invariants `fast-check`, test T11. |
| Phase 3 — Doublons CSV ↔ banque | Terminée (01/12/2026) | Rapprochement flou (`|Δdate| ≤ 3 j`, centimes exacts, similarité libellé → `dedup_state=suggested`), règles auto + dépenses fixes. |
| Phase 4 — UI & cycle de vie | Terminée (01/12/2026) | Onglet Paramètres → Comptes bancaires (FR/EN), bannière J-14, badge `Banque`, confirmation foyer partagé + purge, validation doublons, tests T5, T8, T9. |
| Phase 5 — Durcissement & doc | Terminée (01/12/2026) | `SECURITY.md`, disclaimers README FR/EN, templates légaux `/legal/privacy` & `/legal/terms`, `INSTALL.md`, `doctor`, `LICENSE` dans l'image Docker. |

---

## Matrice d'audit sécurité T1–T13

| # | Exigence | Preuve / Fichier |
|---|---|---|
| T1 | `bank_connections` inaccessible via API utilisateur (`null`) | `banking-sidecar/src/__tests__/bankingRoutes.security.test.ts` + `pb_migrations/1764624000_add_banking_collections.js` |
| T2 | Routes sidecar protégées → `401` sans jeton PB valide | `banking-sidecar/src/__tests__/bankingRoutes.security.test.ts` |
| T3 | `callback` rejette `state` absent/inconnu/expiré/rejoué | `banking-sidecar/src/__tests__/bankingRoutes.security.test.ts` |
| T4 | `redirect_uri` client ignoré (config serveur uniquement) | `banking-sidecar/src/__tests__/bankingRoutes.security.test.ts` |
| T5 | Aucun secret serveur ni `VITE_*` secret dans le front | `src/lib/__tests__/bankingSecurity.test.ts` |
| T6 | Aucun token/IBAN/clé/secret dans les logs Pino | `banking-sidecar/src/__tests__/bankingRoutes.security.test.ts` |
| T7 | `secret_enc` AES-256-GCM (IV unique, tag vérifié, clé erronée) | `banking-sidecar/src/__tests__/crypto.test.ts` |
| T8 | Libellés HTML/JS traités comme texte inerte (0 `dangerouslySetInnerHTML`) | `src/lib/__tests__/bankingSecurity.test.ts` |
| T9 | Déconnexion = révocation distante + purge locale | `banking-sidecar/src/__tests__/bankingRoutes.security.test.ts` |
| T10 | Rate limiting → `429` au-delà du seuil | `banking-sidecar/src/__tests__/bankingRoutes.security.test.ts` |
| T11 | Consentement expiré → arrêt sans boucle de retry | `banking-sidecar/src/__tests__/transactionSync.test.ts` |
| T12 | Refus de démarrer sans HTTPS / clé 256 bits / config valide | `banking-sidecar/src/__tests__/config.test.ts` |
| T13 | Isolation multi-foyers par instance dédiée | Documentée dans `docs/banking/INSTALL.md` (§1) |
