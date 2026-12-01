/// <reference path="../pb_data/types.d.ts" />

/**
 * Phase 2 Open Banking — Évolution additive et rétro-compatible de `transactions` :
 * - Conserve `date` (DD/MM/YYYY) et `mois` (MM/YYYY) inchangés pour compatibilité arrière.
 * - Ajoute `source` (csv|manual|bank), `external_id`, `bank_account`, `booking_date` (ISO),
 *   `status` (booked|pending), `raw_hash`, `dedup_state` (none|suggested|merged).
 * - Index unique partiel sur (bank_account, external_id) lorsque external_id != '' pour l'idempotence.
 */
migrate((app) => {
  const transactions = app.findCollectionByNameOrId("transactions")
  const bankAccounts = app.findCollectionByNameOrId("bank_accounts")

  if (!transactions.fields.getByName("source")) {
    transactions.fields.add(new SelectField({
      id: "tx_source",
      name: "source",
      values: ["csv", "manual", "bank"],
      maxSelect: 1,
      required: false,
    }))
  }

  if (!transactions.fields.getByName("external_id")) {
    transactions.fields.add(new TextField({
      id: "tx_external_id",
      name: "external_id",
      required: false,
      max: 255,
    }))
  }

  if (!transactions.fields.getByName("bank_account")) {
    transactions.fields.add(new RelationField({
      id: "tx_bank_account",
      name: "bank_account",
      collectionId: bankAccounts.id,
      maxSelect: 1,
      required: false,
    }))
  }

  if (!transactions.fields.getByName("booking_date")) {
    transactions.fields.add(new TextField({
      id: "tx_booking_date",
      name: "booking_date",
      required: false,
      max: 32,
    }))
  }

  if (!transactions.fields.getByName("status")) {
    transactions.fields.add(new SelectField({
      id: "tx_status",
      name: "status",
      values: ["booked", "pending"],
      maxSelect: 1,
      required: false,
    }))
  }

  if (!transactions.fields.getByName("raw_hash")) {
    transactions.fields.add(new TextField({
      id: "tx_raw_hash",
      name: "raw_hash",
      required: false,
      max: 128,
    }))
  }

  if (!transactions.fields.getByName("dedup_state")) {
    transactions.fields.add(new SelectField({
      id: "tx_dedup_state",
      name: "dedup_state",
      values: ["none", "suggested", "merged"],
      maxSelect: 1,
      required: false,
    }))
  }

  const idxSql =
    "CREATE UNIQUE INDEX idx_tx_bank_account_external_id ON transactions (bank_account, external_id) WHERE external_id != ''"
  if (!transactions.indexes.includes(idxSql)) {
    transactions.indexes.push(idxSql)
  }

  app.save(transactions)
}, (app) => {
  try {
    const transactions = app.findCollectionByNameOrId("transactions")
    const fieldsToRemove = [
      "source",
      "external_id",
      "bank_account",
      "booking_date",
      "status",
      "raw_hash",
      "dedup_state",
    ]
    for (const f of fieldsToRemove) {
      if (transactions.fields.getByName(f)) {
        transactions.fields.removeByName(f)
      }
    }
    transactions.indexes = transactions.indexes.filter(
      (idx) => !idx.includes("idx_tx_bank_account_external_id"),
    )
    app.save(transactions)
  } catch (_) {}
})
