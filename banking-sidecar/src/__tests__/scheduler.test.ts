import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { SyncScheduler, DEFAULT_SYNC_INTERVAL_MS } from '../sync/scheduler.js'
import { syncAllConnections } from '../sync/syncAll.js'
import { AccountQuotaTracker, ConnectionCircuitBreaker } from '../sync/transactionSync.js'
import type { BankProvider } from '../providers/bankProvider.js'
import type { PocketBaseServiceClient } from '../pocketbaseClient.js'

describe('SyncScheduler (2 automatic syncs/day)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('defaults to 12 hours (2 syncs per day)', () => {
    expect(DEFAULT_SYNC_INTERVAL_MS).toBe(12 * 60 * 60 * 1000)
  })

  it('invokes onTick twice over 24 hours with default interval', async () => {
    const onTick = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
    const scheduler = new SyncScheduler({ onTick })

    scheduler.start()
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000)
    scheduler.stop()

    expect(onTick).toHaveBeenCalledTimes(2)
  })

  it('does not overlap concurrent ticks and reports errors via onError', async () => {
    let resolveFirst: (() => void) | undefined
    const onTick = vi
      .fn<() => Promise<void>>()
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveFirst = resolve
          }),
      )
      .mockRejectedValueOnce(new Error('boom'))
    const onError = vi.fn()

    const scheduler = new SyncScheduler({ intervalMs: 1000, onTick, onError })
    scheduler.start()

    // First tick starts and stays pending
    await vi.advanceTimersByTimeAsync(1000)
    expect(onTick).toHaveBeenCalledTimes(1)

    // Second interval fires while first is still running -> skipped
    await vi.advanceTimersByTimeAsync(1000)
    expect(onTick).toHaveBeenCalledTimes(1)

    // Complete first tick
    resolveFirst?.()
    await Promise.resolve()

    // Next interval fires and rejects -> onError called
    await vi.advanceTimersByTimeAsync(1000)
    expect(onTick).toHaveBeenCalledTimes(2)
    expect(onError).toHaveBeenCalledTimes(1)

    scheduler.stop()
  })
})

describe('syncAllConnections', () => {
  it('syncs enabled accounts across active connections and respects shared quota', async () => {
    const provider: BankProvider = {
      providerId: 'enablebanking',
      listInstitutions: vi.fn().mockResolvedValue([]),
      startAuthorization: vi.fn(),
      createSession: vi.fn(),
      closeSession: vi.fn(),
      verifyApplicationEnvironment: vi.fn().mockResolvedValue(undefined),
      fetchTransactions: vi.fn().mockResolvedValue({
        transactions: [
          {
            entryReference: 'tx-auto-1',
            bookingDate: '2026-12-02',
            amount: '15.50',
            currency: 'EUR',
            creditDebitIndicator: 'DBIT',
            status: 'BOOK',
            remittanceInformation: ['BOULANGERIE'],
            creditorName: 'BOULANGERIE',
          },
        ],
      }),
    }

    const insertTransactionsBatch = vi.fn().mockResolvedValue(1)
    const updateConnectionSyncMeta = vi.fn().mockResolvedValue(undefined)

    const pbClient: PocketBaseServiceClient = {
      verifyUserToken: vi.fn(),
      upsertConnectionAndAccounts: vi.fn(),
      listConnectionsWithAccounts: vi.fn().mockResolvedValue([
        {
          id: 'conn-1',
          owner: 'user-1',
          provider: 'enable_banking',
          institution_name: 'Mock Bank',
          status: 'active',
          consent_expires_at: '2027-03-01T00:00:00.000Z',
          last_sync_at: '',
          last_error: '',
          accounts: [
            {
              id: 'acc-1',
              account_uid: 'uid-1',
              label: 'Compte Courant',
              iban_masked: 'FR76****1234',
              currency: 'EUR',
              sync_enabled: true,
              import_from: '',
            },
          ],
        },
      ]),
      listExistingTransactions: vi.fn().mockResolvedValue([]),
      listCategorizationContext: vi.fn().mockResolvedValue({
        rules: [],
        categories: [],
        fixedExpenses: [],
      }),
      insertTransactionsBatch,
      updateConnectionSyncMeta,
    }

    const quotaTracker = new AccountQuotaTracker(4)
    const circuitBreaker = new ConnectionCircuitBreaker()
    const now = new Date('2026-12-02T12:00:00.000Z')

    const result = await syncAllConnections({
      provider,
      pbClient,
      quotaTracker,
      circuitBreaker,
      now,
    })

    expect(result.inserted).toBe(1)
    expect(result.suggestedDuplicates).toBe(0)
    expect(result.errors).toEqual([])
    expect(quotaTracker.getRemaining('acc-1', now)).toBe(3)
    expect(insertTransactionsBatch).toHaveBeenCalledTimes(1)
    expect(updateConnectionSyncMeta).toHaveBeenCalledWith(
      'conn-1',
      expect.objectContaining({
        status: 'active',
        last_sync_at: now.toISOString(),
        last_error: '',
      }),
    )
  })
})
