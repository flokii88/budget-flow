/// <reference path="../pb_data/types.d.ts" />

/**
 * Phase 1 Open Banking — Collections `bank_connections` et `bank_accounts` :
 * - `bank_connections` : aucune règle API (null = superuser / compte de service uniquement, test T1).
 *   Contient `secret_enc` (chiffré AES-256-GCM, hidden: true) et `consent_expires_at` (calculé depuis valid_until).
 * - `bank_accounts` : lecture partagée par le foyer authentifié (D2), écriture réservée au sidecar (null).
 *   Stocke `identification_hash` (stable entre renouvellements) et `account_uid` (propre à la session, §17.3).
 */
migrate((app) => {
  const users = app.findCollectionByNameOrId("users")

  // 1. Collection bank_connections (superuser / service account ONLY)
  let bankConnections = null
  try {
    bankConnections = app.findCollectionByNameOrId("bank_connections")
  } catch (_) {
    bankConnections = null
  }

  if (!bankConnections) {
    bankConnections = new Collection({
      id: "pbc_bank_connections",
      name: "bank_connections",
      type: "base",
      listRule: null,
      viewRule: null,
      createRule: null,
      updateRule: null,
      deleteRule: null,
      fields: [
        new RelationField({
          id: "bc_owner",
          name: "owner",
          collectionId: users.id,
          maxSelect: 1,
          required: true,
        }),
        new SelectField({
          id: "bc_provider",
          name: "provider",
          values: ["enablebanking"],
          maxSelect: 1,
          required: true,
        }),
        new TextField({
          id: "bc_institution_id",
          name: "institution_id",
          required: true,
          max: 255,
        }),
        new TextField({
          id: "bc_institution_name",
          name: "institution_name",
          required: true,
          max: 255,
        }),
        new TextField({
          id: "bc_session_ref",
          name: "session_ref",
          required: true,
          max: 255,
        }),
        new TextField({
          id: "bc_secret_enc",
          name: "secret_enc",
          required: true,
          hidden: true,
          max: 10000,
        }),
        new SelectField({
          id: "bc_status",
          name: "status",
          values: ["active", "expiring", "expired", "error", "revoked"],
          maxSelect: 1,
          required: true,
        }),
        new DateField({
          id: "bc_consent_expires_at",
          name: "consent_expires_at",
          required: false,
        }),
        new DateField({
          id: "bc_last_sync_at",
          name: "last_sync_at",
          required: false,
        }),
        new TextField({
          id: "bc_last_error",
          name: "last_error",
          required: false,
          max: 2000,
        }),
      ],
      indexes: [
        "CREATE UNIQUE INDEX idx_bank_connections_session_ref ON bank_connections (session_ref)",
      ],
    })
    app.save(bankConnections)
  }

  // 2. Collection bank_accounts (lecture foyer D2, écriture sidecar uniquement)
  let bankAccounts = null
  try {
    bankAccounts = app.findCollectionByNameOrId("bank_accounts")
  } catch (_) {
    bankAccounts = null
  }

  if (!bankAccounts) {
    bankAccounts = new Collection({
      id: "pbc_bank_accounts",
      name: "bank_accounts",
      type: "base",
      listRule: "@request.auth.id != ''",
      viewRule: "@request.auth.id != ''",
      createRule: null,
      updateRule: null,
      deleteRule: null,
      fields: [
        new RelationField({
          id: "ba_connection",
          name: "connection",
          collectionId: bankConnections.id,
          maxSelect: 1,
          cascadeDelete: true,
          required: true,
        }),
        new TextField({
          id: "ba_identification_hash",
          name: "identification_hash",
          required: true,
          max: 255,
        }),
        new TextField({
          id: "ba_account_uid",
          name: "account_uid",
          required: true,
          max: 255,
        }),
        new TextField({
          id: "ba_iban_masked",
          name: "iban_masked",
          required: false,
          max: 16,
        }),
        new TextField({
          id: "ba_label",
          name: "label",
          required: true,
          max: 255,
        }),
        new TextField({
          id: "ba_currency",
          name: "currency",
          required: true,
          max: 8,
        }),
        new BoolField({
          id: "ba_sync_enabled",
          name: "sync_enabled",
          required: false,
        }),
        new DateField({
          id: "ba_import_from",
          name: "import_from",
          required: false,
        }),
        new NumberField({
          id: "ba_balance",
          name: "balance",
          required: false,
        }),
        new DateField({
          id: "ba_balance_at",
          name: "balance_at",
          required: false,
        }),
      ],
      indexes: [
        "CREATE UNIQUE INDEX idx_bank_accounts_conn_idhash ON bank_accounts (connection, identification_hash)",
      ],
    })
    app.save(bankAccounts)
  }
}, (app) => {
  try {
    const bankAccounts = app.findCollectionByNameOrId("bank_accounts")
    app.delete(bankAccounts)
  } catch (_) {}

  try {
    const bankConnections = app.findCollectionByNameOrId("bank_connections")
    app.delete(bankConnections)
  } catch (_) {}
})
