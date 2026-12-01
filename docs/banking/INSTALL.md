# Guide d'installation & d'exploitation — Open Banking (Budget Flow)

La synchronisation bancaire est une fonctionnalité **optionnelle** et **désactivée par défaut** (`BANKING_ENABLED=false`). L'import CSV reste toujours disponible comme chemin de référence.

---

## 1. Prérequis

- Une instance **Budget Flow** exposée en **HTTPS** (obligatoire ; le sidecar refuse de démarrer en HTTP).
- **PocketBase ≥ 0.23** : **aucune migration manuelle requise** — au démarrage (`BANKING_ENABLED=true`), `banking-sidecar` crée automatiquement les collections `bank_connections` (règles `null`) et `bank_accounts`, et ajoute les champs bancaires sur `transactions` de façon additive et idempotente via l'API superuser.
- Un compte développeur gratuit sur le Control Panel **Enable Banking** (https://enablebanking.com/cp/).
- **Isolation multi-foyers (T13)** : chaque foyer doit disposer de sa **propre instance** dédiée (base `pb_data` + `banking-sidecar` + clé de chiffrement propres). Budget Flow ne fournit pas de mode multi-tenant mutualisé.

---

## 2. Création de l'application Enable Banking (Option A — clés du foyer)

### Environnement `SANDBOX` (tests sans vraies données)
1. Connectez-vous sur https://enablebanking.com/cp/.
2. Créez une application `SANDBOX`, générez ou importez un certificat RSA 4096 bits, et renseignez votre URL de retour : `https://<votre-domaine>/api/banking/callback`.
3. Enregistrez la clé privée `.pem` **en dehors** du dépôt Git et **en dehors** de `pb_data` (ex. `/etc/budget-flow/secrets/enable_banking.pem`, permissions `chmod 600`).

### Environnement `PRODUCTION` (vrais comptes bancaires)
1. Une application `SANDBOX` ne peut pas passer en `PRODUCTION` : créez une **seconde application** en environnement `PRODUCTION`.
2. Renseignez : `description`, `gdpr_email`, `privacy_url` (ex. `https://<votre-domaine>/legal/privacy`), `terms_url` (ex. `https://<votre-domaine>/legal/terms`), et `redirect_urls` en **HTTPS**.
   - Des modèles sont fournis dans `docs/banking/templates/privacy.md` et `terms.md`.
3. **Whiteliste vos propres comptes bancaires** dans le Control Panel Enable Banking (mode production restreint, sans contrat B2B).

---

## 3. Configuration des secrets & démarrage Docker

1. Générez une clé de chiffrement AES-256-GCM (64 caractères hexadécimaux = 256 bits) :
   ```bash
   openssl rand -hex 32
   ```
2. Copiez `banking-sidecar/.env.example` vers `.env.banking` (ce fichier est ignoré par Git) et complétez :
   - `BANKING_ENABLED=true`
   - `PUBLIC_BASE_URL=https://<votre-domaine>`
   - `BANKING_ENCRYPTION_KEY=<clé 64 hex>`
   - `POCKETBASE_URL`, `POCKETBASE_ADMIN_EMAIL`, `POCKETBASE_ADMIN_PASSWORD`
   - `ENABLE_BANKING_ENV=SANDBOX` ou `PRODUCTION`
   - `ENABLE_BANKING_APP_ID=<kid>`
   - `ENABLE_BANKING_PRIVATE_KEY_PATH=/run/secrets/enable_banking_private.pem`
3. Vérifiez votre configuration avec le script **doctor** :
   ```bash
   docker compose -f docker-compose.banking.yml run --rm banking-sidecar npm run doctor
   ```
4. Démarrez la stack :
   ```bash
   GHCR_REPO=<owner>/<repo> \
   ENABLE_BANKING_PRIVATE_KEY_HOST_PATH=/etc/budget-flow/secrets/enable_banking.pem \
     docker compose -f docker-compose.banking.yml up -d
   ```

---

## 4. Limites connues & conformité

- **Rôle de l'agrégateur** : Budget Flow n'est ni un établissement financier ni un prestataire de services de paiement (AISP). L'accès lecture seule est opéré par Enable Banking (Enable Banking Oy, Finlande).
- **Expiration du consentement** : selon les banques (DSP2), le consentement expire au bout de **90 à 180 jours** (`maximum_consent_validity`). Une bannière s'affiche dans l'application 14 jours avant expiration.
- **Quotas** : les banques limitent généralement à ~4 accès/jour/compte hors présence de l'utilisateur.
- **Opérations en attente (`pending`)** : exclues du MVP ; seules les opérations comptabilisées (`BOOK`) sont synchronisées (délai bancaire habituel de 1 à 3 jours).
- **RGPD** : en auto-hébergement, vous êtes responsable de votre instance. Le bouton « Déconnecter » révoque la session chez Enable Banking (si la banque le permet) et propose la purge complète des opérations `source=bank`.

---

## 5. Procédure de rotation de la clé de chiffrement (`BANKING_ENCRYPTION_KEY`)

1. Sauvegardez `pb_data` (chiffré) et arrêtez `banking-sidecar`.
2. Générez une nouvelle clé : `openssl rand -hex 32`.
3. Déchiffrez/rechiffrez les champs `secret_enc` de `bank_connections` (ou, plus simplement et sans risque, déconnectez les banques avant rotation puis reconnectez-les après redémarrage avec la nouvelle clé — les comptes existants sont rattachés automatiquement via `identification_hash` sans doublon).
4. Remplacez `BANKING_ENCRYPTION_KEY` dans `.env.banking` et redémarrez `banking-sidecar`.
