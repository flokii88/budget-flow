import { describe, it, expect, vi } from 'vitest'
import fc from 'fast-check'
import {
  parseDecimalToCents,
  normalizeProviderTransactions,
  applySyncBatch,
  computeConsentStatus,
  AccountQuotaTracker,
  ConnectionCircuitBreaker,
  syncAccountTransactions,
  type StoredTransactionRecord,
} from '../sync/transactionSync.js'
import type { BankProvider, ProviderTransaction } from '../providers/bankProvider.js'

function makeBookedTx(overrides: Partial<ProviderTransaction> = {}): ProviderTransaction {
  return {
    entryReference: 'ref-1',
    amount: '12.50',
    currency: 'EUR',
    creditDebitIndicator: 'DBIT',
    status: 'BOOK',
    bookingDate: '2026-11-15',
    remittanceInformation: ['CB BOULANGERIE PARIS'],
    ...overrides,
  }
}

describe('Phase 2: fast-check business invariants (§14.3)', () => {
  const providerTxArb = fc.record({
    entryReference: fc.stringMatching(/^[a-zA-Z0-9_-]{4,16}$/),
    cents: fc.integer({ min: 1, max: 500_000 }),
    creditDebitIndicator: fc.constantFrom<'CRDT' | 'DBIT'>('CRDT', 'DBIT'),
    day: fc.integer({ min: 1, max: 28 }),
    label: fc.stringMatching(/^[A-Z0-9 ]{3,20}$/),
  }).map((r): ProviderTransaction => ({
    entryReference: r.entryReference,
    amount: `${Math.floor(r.cents / 100)}.${String(r.cents % 100).padStart(2, '0')}`,
    currency: 'EUR',
    creditDebitIndicator: r.creditDebitIndicator,
    status: 'BOOK',
    bookingDate: `2026-11-${String(r.day).padStart(2, '0')}`,
    remittanceInformation: [r.label],
  }))

  it('Invariant 1 (Idempotence): syncing 10 times or in reversed order creates 0 duplicates', () => {
    fc.assert(
      fc.property(fc.array(providerTxArb, { minLength: 1, maxLength: 30 }), (txs) => {
        // Ensure unique entryReferences within the same batch
        const dedupedByRef = Array.from(
          new Map(txs.map((t) => [t.entryReference, t])).values(),
        )
        const firstPass = applySyncBatch([], dedupedByRef, 'acc-1')
        let current = firstPass.allRecords

        for (let i = 0; i < 10; i++) {
          const ordered = i % 2 === 0 ? dedupedByRef : [...dedupedByRef].reverse()
          const next = applySyncBatch(current, ordered, 'acc-1')
          expect(next.toInsert).toHaveLength(0)
          expect(next.allRecords).toHaveLength(firstPass.allRecords.length)
          current = next.allRecords
        }
      }),
      { numRuns: 50 },
    )
  })

  it('Invariant 2 (Conservation): sum(credits) - sum(debits) equals sum(signed API amounts) in exact cents', () => {
    fc.assert(
      fc.property(fc.array(providerTxArb, { minLength: 1, maxLength: 40 }), (txs) => {
        const uniqueTxs = Array.from(
          new Map(txs.map((t) => [t.entryReference, t])).values(),
        )
        const result = applySyncBatch([], uniqueTxs, 'acc-1')

        const expectedNetCents = uniqueTxs.reduce((acc, t) => {
          const cents = parseDecimalToCents(t.amount)
          return acc + (t.creditDebitIndicator === 'CRDT' ? cents : -cents)
        }, 0)

        const actualNetCents = result.toInsert.reduce(
          (acc, t) => acc + t.creditCents - t.debitCents,
          0,
        )

        expect(actualNetCents).toBe(expectedNetCents)
      }),
      { numRuns: 50 },
    )
  })

  it('Invariant 3 (Non-destruction): sync never modifies or deletes csv/manual records or user-edited categories', () => {
    fc.assert(
      fc.property(fc.array(providerTxArb, { minLength: 1, maxLength: 20 }), (txs) => {
        const existingCsv: StoredTransactionRecord = {
          id: 'csv-1',
          source: 'csv',
          external_id: '',
          bank_account: '',
          date: '15/11/2026',
          booking_date: '2026-11-15',
          mois: '11/2026',
          libelle_simplifie: 'Mon CSV',
          libelle_operation: 'Mon CSV',
          categorie: 'Ma Categorie Perso',
          type: 'Essentielle',
          debit: 42.5,
          credit: 0,
          debitCents: 4250,
          creditCents: 0,
          status: 'booked',
          raw_hash: '',
          dedup_state: 'none',
        }
        const existingManual: StoredTransactionRecord = {
          ...existingCsv,
          id: 'manual-1',
          source: 'manual',
          categorie: 'Loisirs',
        }

        const result = applySyncBatch([existingCsv, existingManual], txs, 'acc-1')
        expect(result.allRecords.find((r) => r.id === 'csv-1')).toEqual(existingCsv)
        expect(result.allRecords.find((r) => r.id === 'manual-1')).toEqual(existingManual)
      }),
      { numRuns: 30 },
    )
  })
})

describe('Phase 2: sync rules, pagination, quotas, circuit breaker & T11', () => {
  it('excludes pending (PDNG) transactions (D3) and uses fp: fallback when entryReference is missing', () => {
    const txs: ProviderTransaction[] = [
      makeBookedTx({ entryReference: undefined, amount: '10.00' }),
      makeBookedTx({ entryReference: 'pending-1', status: 'PDNG', amount: '99.00' }),
    ]

    const normalized = normalizeProviderTransactions(txs, 'acc-1')
    expect(normalized).toHaveLength(1)
    expect(normalized[0]?.external_id).toMatch(/^fp:[0-9a-f]{64}$/)
    expect(normalized[0]?.debitCents).toBe(1000)
  })

  it('respects import_from date cutoff', () => {
    const txs: ProviderTransaction[] = [
      makeBookedTx({ entryReference: 'old-1', bookingDate: '2026-10-31' }),
      makeBookedTx({ entryReference: 'new-1', bookingDate: '2026-11-01' }),
    ]
    const result = applySyncBatch([], txs, 'acc-1', { importFrom: '2026-11-01' })
    expect(result.toInsert).toHaveLength(1)
    expect(result.toInsert[0]?.external_id).toBe('new-1')
  })

  it('T11: refuses sync when consent is expired without calling provider or retrying', async () => {
    const fetchTransactions = vi.fn()
    const provider = {
      providerId: 'enablebanking',
      fetchTransactions,
    } as unknown as BankProvider

    const outcome = await syncAccountTransactions({
      provider,
      account: {
        id: 'acc-1',
        accountUid: 'uid-1',
        connectionId: 'conn-1',
        consentExpiresAt: '2026-01-01T00:00:00Z',
        importFrom: '2026-11-01',
      },
      existingRecords: [],
      now: new Date('2026-11-20T12:00:00Z'),
    })

    expect(outcome.status).toBe('consent_expired')
    expect(fetchTransactions).not.toHaveBeenCalled()
  })

  it('paginates via continuation_key and leaves existing data untouched on mid-pagination error', async () => {
    const fetchTransactions = vi
      .fn()
      .mockResolvedValueOnce({
        transactions: [makeBookedTx({ entryReference: 'p1' })],
        continuationKey: 'next-page-2',
      })
      .mockResolvedValueOnce({
        transactions: [makeBookedTx({ entryReference: 'p2' })],
        continuationKey: undefined,
      })

    const provider = {
      providerId: 'enablebanking',
      fetchTransactions,
    } as unknown as BankProvider

    const okOutcome = await syncAccountTransactions({
      provider,
      account: {
        id: 'acc-1',
        accountUid: 'uid-1',
        connectionId: 'conn-1',
        consentExpiresAt: '2027-05-01T00:00:00Z',
        importFrom: '2026-11-01',
      },
      existingRecords: [],
      now: new Date('2026-11-20T12:00:00Z'),
    })

    expect(okOutcome.status).toBe('ok')
    if (okOutcome.status === 'ok') {
      expect(okOutcome.toInsert).toHaveLength(2)
    }

    // Mid-pagination failure must NOT return partial writes
    const failingFetch = vi
      .fn()
      .mockResolvedValueOnce({
        transactions: [makeBookedTx({ entryReference: 'p1' })],
        continuationKey: 'page-2',
      })
      .mockRejectedValueOnce(new Error('ASPSP_TIMEOUT'))

    const failOutcome = await syncAccountTransactions({
      provider: { providerId: 'enablebanking', fetchTransactions: failingFetch } as unknown as BankProvider,
      account: {
        id: 'acc-1',
        accountUid: 'uid-1',
        connectionId: 'conn-1',
        consentExpiresAt: '2027-05-01T00:00:00Z',
      },
      existingRecords: [],
      now: new Date('2026-11-20T12:00:00Z'),
      maxRetries: 0,
    })

    expect(failOutcome.status).toBe('error')
  })

  it('computes consent state machine active -> expiring (J-14) -> expired', () => {
    const now = new Date('2026-11-15T00:00:00Z')
    expect(computeConsentStatus('2027-01-01T00:00:00Z', now)).toBe('active')
    expect(computeConsentStatus('2026-11-25T00:00:00Z', now)).toBe('expiring')
    expect(computeConsentStatus('2026-11-10T00:00:00Z', now)).toBe('expired')
  })

  it('tracks daily per-account sync quotas and trips circuit breaker after repeated failures', () => {
    const quota = new AccountQuotaTracker(4)
    const now = new Date('2026-11-15T10:00:00Z')
    expect(quota.getRemaining('acc-1', now)).toBe(4)
    expect(quota.consume('acc-1', now)).toBe(true)
    expect(quota.consume('acc-1', now)).toBe(true)
    expect(quota.consume('acc-1', now)).toBe(true)
    expect(quota.consume('acc-1', now)).toBe(true)
    expect(quota.consume('acc-1', now)).toBe(false)
    expect(quota.getRemaining('acc-1', now)).toBe(0)

    const breaker = new ConnectionCircuitBreaker({ failureThreshold: 2, cooldownMs: 60_000 })
    const t0 = 1_700_000_000_000
    expect(breaker.canAttempt('conn-1', t0)).toBe(true)
    breaker.recordFailure('conn-1', t0)
    expect(breaker.canAttempt('conn-1', t0 + 100)).toBe(true)
    breaker.recordFailure('conn-1', t0 + 200)
    expect(breaker.canAttempt('conn-1', t0 + 300)).toBe(false)
    expect(breaker.canAttempt('conn-1', t0 + 70_000)).toBe(true)
  })
})
