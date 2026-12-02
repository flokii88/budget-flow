import type { PocketBaseServiceClient } from '../pocketbaseClient.js'
import type { BankProvider } from '../providers/bankProvider.js'
import {
  type AccountQuotaTracker,
  type ConnectionCircuitBreaker,
  syncAccountTransactions,
} from './transactionSync.js'
import {
  applyCategorizationAndFixedExpenses,
  reconcileWithExistingTransactions,
} from './reconciliation.js'

export interface SyncAllConnectionsDeps {
  readonly provider: BankProvider
  readonly pbClient: PocketBaseServiceClient
  readonly quotaTracker: AccountQuotaTracker
  readonly circuitBreaker: ConnectionCircuitBreaker
  readonly now?: Date
}

export interface SyncAllConnectionsResult {
  readonly inserted: number
  readonly suggestedDuplicates: number
  readonly errors: readonly string[]
}

export async function syncAllConnections(
  deps: SyncAllConnectionsDeps,
): Promise<SyncAllConnectionsResult> {
  const { provider, pbClient, quotaTracker, circuitBreaker } = deps
  const now = deps.now ?? new Date()

  const connections = (await pbClient.listConnectionsWithAccounts?.()) ?? []
  const existingTransactions = (await pbClient.listExistingTransactions?.()) ?? []
  const context = (await pbClient.listCategorizationContext?.()) ?? {
    rules: [],
    categories: [],
    fixedExpenses: [],
  }

  let totalInserted = 0
  let totalSuggestedDuplicates = 0
  const errors: string[] = []

  for (const conn of connections) {
    if (conn.status === 'revoked') continue
    if (!circuitBreaker.canAttempt(conn.id)) {
      errors.push(`${conn.institution_name}: circuit breaker open`)
      continue
    }

    for (const acc of conn.accounts) {
      if (!acc.sync_enabled) continue
      if (!quotaTracker.consume(acc.id, now)) {
        errors.push(`${acc.label}: daily quota exhausted`)
        continue
      }

      const outcome = await syncAccountTransactions({
        provider,
        account: {
          id: acc.id,
          accountUid: acc.account_uid,
          connectionId: conn.id,
          consentExpiresAt: conn.consent_expires_at,
          importFrom: acc.import_from || null,
        },
        existingRecords: existingTransactions,
        now,
      })

      if (outcome.status === 'consent_expired') {
        await pbClient.updateConnectionSyncMeta?.(conn.id, {
          status: 'expired',
          last_error: 'Consent expired — renewal required',
        })
        errors.push(`${conn.institution_name}: consent expired`)
        break
      }

      if (outcome.status === 'error') {
        circuitBreaker.recordFailure(conn.id)
        await pbClient.updateConnectionSyncMeta?.(conn.id, {
          status: 'error',
          last_error: outcome.message,
        })
        errors.push(`${conn.institution_name}: ${outcome.message}`)
        continue
      }

      circuitBreaker.recordSuccess(conn.id)

      const enriched = applyCategorizationAndFixedExpenses(
        outcome.toInsert,
        context.rules,
        context.categories,
        context.fixedExpenses,
      )
      const { records, suggestions } = reconcileWithExistingTransactions(
        enriched,
        existingTransactions,
      )

      const inserted = (await pbClient.insertTransactionsBatch?.(records)) ?? 0
      totalInserted += inserted
      totalSuggestedDuplicates += suggestions.length

      await pbClient.updateConnectionSyncMeta?.(conn.id, {
        status: outcome.consentStatus,
        last_sync_at: now.toISOString(),
        last_error: '',
      })
    }
  }

  return {
    inserted: totalInserted,
    suggestedDuplicates: totalSuggestedDuplicates,
    errors,
  }
}
