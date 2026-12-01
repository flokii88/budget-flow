# AGENTS.md — Règles du dépôt Budget Flow

Ce fichier définit les règles non négociables pour toute session de développement (humaine ou assistée par IA) sur le dépôt **Budget Flow**, en particulier pour la fonctionnalité **Open Banking**.

## 1. Contexte technique

- **Front-end** : React 18 + Vite + TypeScript + Zustand + React Query, servi par Nginx dans Docker.
- **Base de données** : PocketBase (≥ 0.23, collection `_superusers`).
- **Service bancaire** : `banking-sidecar/` (Node.js 20+, TypeScript strict, Fastify, Zod, Pino), derrière Nginx sous `/api/banking/*`, communiquant avec PocketBase via un compte de service.
- **Compatibilité** : l'import CSV existant reste le chemin de référence et ne doit **jamais** être régressé.

## 2. Décisions actées (ne pas remettre en cause)

Voir le détail et la traçabilité dans `docs/banking/DECISIONS.md` :

1. **D1 — Agrégateur agréé AISP uniquement** : redirection SCA chez la banque via un agrégateur agréé. Budget Flow ne voit et ne stocke **jamais** d'identifiants bancaires. Accès **lecture seule** (aucun virement / PIS).
2. **D2 — Comptes partagés par le foyer** : comptes bancaires et transactions visibles par tout le foyer. `bank_connections.owner` identifie uniquement le titulaire du consentement. Les tokens ne sont jamais exposés via l'API.
3. **D3 — Opérations `booked` uniquement** : les opérations en attente (`pending`) sont exclues du MVP.
4. **D4 — Option A (self-hosted, clés du foyer)** : chaque foyer enregistre sa propre application chez l'agrégateur (Enable Banking) derrière une interface `BankProvider`. Aucune clé partagée, aucune télémétrie, aucun service hébergé par le projet.
5. **D5 — Sidecar Node.js/TypeScript** : la logique serveur bancaire vit dans `banking-sidecar/` (et non dans `pb_hooks`), avec logique pure partagée et testée.
6. **Feature flag** : `BANKING_ENABLED=false` par défaut. Si activé (`true`), le sidecar **refuse de démarrer** sans HTTPS, sans clé de chiffrement valide ou sans configuration agrégateur valide.

## 3. Règles de sécurité non négociables

- **Secrets** : aucun secret dans Git, dans le bundle front (`dist/`), dans l'image Docker ou dans les logs. **Aucune variable `VITE_*` ne doit contenir un secret.**
- **Chiffrement au repos** : AES-256-GCM via `node:crypto` (jamais de crypto maison), IV aléatoire unique par chiffrement, tag d'authentification vérifié, clé fournie par l'environnement (hors volume `pb_data`).
- **OAuth / SCA** : paramètre `state` cryptographiquement aléatoire (≥ 128 bits), usage unique, expiration ≤ 10 min, lié à l'utilisateur ; `redirect_uri` issu uniquement de la configuration serveur.
- **PocketBase** : `bank_connections` sans aucune règle d'accès API (superuser / compte de service uniquement).
- **Authentification sidecar** : chaque route vérifie le jeton de session PocketBase (401 sinon) ; limitation de débit sur les routes sensibles.
- **Validation** : toute entrée externe (HTTP entrant, réponse agrégateur, variables d'environnement) est validée par `zod`. Les libellés bancaires sont des données non fiables (jamais interprétés comme HTML / jamais `dangerouslySetInnerHTML`).
- **Montants** : manipulés en **centimes entiers** (analyse de chaîne décimale, jamais `parseFloat`).
- **Logs** : `pino` avec redaction systématique (tokens, IBAN complets, clés privées, mots de passe, montants détaillés). Jamais de `console.log` de données bancaires.
- **TypeScript** : `strict: true`, `noUncheckedIndexedAccess: true` (sidecar et nouveaux modules), interdiction de `any`.
- **Dépendances** : aucune nouvelle dépendance non justifiée (vérifier l'existence réelle du paquet, sa maintenance et sa nécessité ; préférer la bibliothèque standard).

## 4. Méthode de travail

- **Une phase à la fois** : ne traiter que la phase demandée, sans refactoring ni modification hors périmètre.
- **TDD** : écrire d'abord les tests, constater leur échec, implémenter, puis exécuter réellement `npm test`, `npm run lint` et `npm run typecheck`. Ne jamais affirmer qu'un test passe sans sortie réelle.
- **API externes** : ne jamais deviner un endpoint ou un champ d'Enable Banking ou de PocketBase. S'appuyer uniquement sur la documentation vérifiée.
- **Migrations PocketBase** : uniquement additives et rétro-compatibles. Conserver le champ `date` (`DD/MM/YYYY`) existant et ajouter `booking_date` (ISO `YYYY-MM-DD`).
- **Branche dédiée** : travailler sur `feature/open-banking` (jamais de push direct sur `main`).
- **Tests de sécurité obligatoires** : maintenir verts les tests T1–T13 définis dans l'analyse technique et mettre à jour `docs/banking/DECISIONS.md` à chaque phase.
