import { describe, it, expect } from 'vitest'
import {
  computeLabelSimilarity,
  daysBetweenIso,
  reconcileWithExistingTransactions,
  applyCategorizationAndFixedExpenses,
} from '../sync/reconciliation.js'
import type { StoredTransactionRecord } from '../sync/transactionSync.js'

function makeRecord(overrides: Partial<StoredTransactionRecord> = {}): StoredTransactionRecord {
  return {
    id: 'tx-1',
    source: 'csv',
    external_id: '',
    bank_account: '',
    date: '15/11/2026',
    booking_date: '2026-11-15',
    mois: '11/2026',
    libelle_simplifie: 'CB E.LECLERC PARIS',
    libelle_operation: 'CB E.LECLERC PARIS 15/11',
    categorie: 'Alimentation',
    type: 'Essentielle',
    debit: 54.2,
    credit: 0,
    debitCents: 5420,
    creditCents: 0,
    status: 'booked',
    raw_hash: '',
    dedup_state: 'none',
    ...overrides,
  }
}

describe('Phase 3: CSV <-> Bank fuzzy reconciliation', () => {
  it('computes exact UTC day deltas and label similarity', () => {
    expect(daysBetweenIso('2026-11-15', '2026-11-17')).toBe(2)
    expect(daysBetweenIso('2026-11-17', '2026-11-15')).toBe(2)
    expect(computeLabelSimilarity('CB E.LECLERC PARIS', 'LECLERC PARIS 75015')).toBeGreaterThan(0.4)
    expect(computeLabelSimilarity('NETFLIX.COM', 'BOULANGERIE DUPONT')).toBeLessThan(0.2)
  })

  it('flags realistic CSV + bank month duplicates as suggested (never auto-merged)', () => {
    const existingCsv: StoredTransactionRecord[] = [
      makeRecord({
        id: 'csv-leclerc',
        booking_date: '2026-11-14',
        date: '14/11/2026',
        libelle_operation: 'CARTE 14/11 E.LECLERC PARIS',
        debitCents: 5420,
        debit: 54.2,
      }),
      makeRecord({
        id: 'csv-netflix',
        booking_date: '2026-11-05',
        date: '05/11/2026',
        libelle_operation: 'PRLV NETFLIX INTERNATIONAL',
        debitCents: 1599,
        debit: 15.99,
      }),
    ]

    const incomingBank: StoredTransactionRecord[] = [
      // Same purchase booked 2 days later with slightly different label
      makeRecord({
        id: undefined,
        source: 'bank',
        external_id: 'bank-1',
        bank_account: 'acc-1',
        booking_date: '2026-11-16',
        date: '16/11/2026',
        libelle_operation: 'E.LECLERC PARIS',
        libelle_simplifie: 'E.LECLERC PARIS',
        debitCents: 5420,
        debit: 54.2,
      }),
      // Same amount, 5 days apart -> should NOT match (> 3 days)
      makeRecord({
        id: undefined,
        source: 'bank',
        external_id: 'bank-2',
        bank_account: 'acc-1',
        booking_date: '2026-11-10',
        date: '10/11/2026',
        libelle_operation: 'NETFLIX INTERNATIONAL',
        libelle_simplifie: 'NETFLIX INTERNATIONAL',
        debitCents: 1599,
        debit: 15.99,
      }),
      // Different amount -> should NOT match
      makeRecord({
        id: undefined,
        source: 'bank',
        external_id: 'bank-3',
        bank_account: 'acc-1',
        booking_date: '2026-11-15',
        date: '15/11/2026',
        libelle_operation: 'E.LECLERC PARIS',
        libelle_simplifie: 'E.LECLERC PARIS',
        debitCents: 5421,
        debit: 54.21,
      }),
    ]

    const { records, suggestions } = reconcileWithExistingTransactions(incomingBank, existingCsv)
    expect(suggestions).toHaveLength(1)
    expect(suggestions[0]).toMatchObject({
      bankExternalId: 'bank-1',
      existingTransactionId: 'csv-leclerc',
      dateDeltaDays: 2,
    })

    // Must mark as 'suggested', NEVER 'merged' automatically
    expect(records[0]?.dedup_state).toBe('suggested')
    expect(records[1]?.dedup_state).toBe('none')
    expect(records[2]?.dedup_state).toBe('none')
  })

  it('applies categorization_rules and fixed_expenses matching to synced bank transactions', () => {
    const incoming: StoredTransactionRecord[] = [
      makeRecord({
        source: 'bank',
        external_id: 'b-1',
        libelle_operation: 'PRLV SEPA LOYER RESIDENCE',
        libelle_simplifie: 'PRLV SEPA LOYER RESIDENCE',
        categorie: 'Essentielle',
        type: 'Essentielle',
        debitCents: 95000,
        debit: 950,
      }),
    ]

    const enriched = applyCategorizationAndFixedExpenses(
      incoming,
      [{ pattern: 'LOYER', categorie: 'Logement', type: 'Essentielle' }],
      [{ nom: 'Logement', types: ['Essentielle'] }],
      [{ id: 'fe-loyer', libelle: 'Loyer', pattern: 'LOYER', montant: 950, actif: true }],
    )

    expect(enriched[0]?.categorie).toBe('Logement')
    expect(enriched[0]?.libelle_simplifie).toBe('LOYER')
    expect(enriched[0]?.fixed_expense_id).toBe('fe-loyer')
  })
})
