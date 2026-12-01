import { createHash } from 'node:crypto'
import type { BankProvider, ProviderTransaction } from '../providers/bankProvider.js'

export interface StoredTransactionRecord {
  readonly id?: string
  readonly source: 'csv' | 'manual' | 'bank'
  readonly external_id: string
  readonly bank_account: string
  readonly date: string
  readonly booking_date: string
  readonly mois: string
  readonly libelle_simplifie: string
  readonly libelle_operation: string
  readonly categorie: string
  readonly type: string
  readonly debit: number
  readonly credit: number
  readonly debitCents: number
  readonly creditCents: number
  readonly status: 'booked' | 'pending'
  readonly raw_hash: string
  readonly dedup_state: 'none' | 'suggested' | 'merged'
  readonly fixed_expense_id?: string
}

export type ConsentStatus = 'active' | 'expiring' | 'expired'

const EXPIRING_WINDOW_MS = 14 * 24 * 60 * 60 * 1000
const DEFAULT_FIRST_IMPORT_DAYS = 90

/**
 * Exact decimal string to integer cents parser (never uses parseFloat).
 */
export function parseDecimalToCents(raw: string): number {
  const trimmed = (raw || '').trim()
  if (!trimmed) return 0
  const stripped = trimmed.replace(/[^0-9.,+-]/g, '')
  if (!stripped) return 0

  let sign = 1
  let body = stripped
  if (body.startsWith('-')) {
    sign = -1
    body = body.slice(1)
  } else if (body.startsWith('+')) {
    body = body.slice(1)
  }
  body = body.replace(/[+-]/g, '')
  if (!body) return 0

  const lastDot = body.lastIndexOf('.')
  const lastComma = body.lastIndexOf(',')
  const sep =
    lastDot !== -1 && lastComma !== -1
      ? Math.max(lastDot, lastComma)
      : Math.max(lastDot, lastComma)

  const intStr = (sep === -1 ? body : body.slice(0, sep)).replace(/[.,]/g, '')
  const fracStr = sep === -1 ? '' : body.slice(sep + 1).replace(/[.,]/g, '')

  const intPart = intStr ? Number.parseInt(intStr, 10) : 0
  if (!Number.isSafeInteger(intPart)) return 0

  let centsPart = Number.parseInt(fracStr.slice(0, 2).padEnd(2, '0'), 10)
  const third = fracStr.charAt(2)
  if (third >= '5' && third <= '9') {
    centsPart += 1
  }

  const total = intPart * 100 + centsPart
  return total === 0 ? 0 : sign * total
}

function formatIsoToLegacyDate(iso: string): { booking_date: string; date: string; mois: string } {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso.trim())
  if (!match) {
    return { booking_date: iso, date: iso, mois: '' }
  }
  const y = match[1] ?? ''
  const m = match[2] ?? ''
  const d = match[3] ?? ''
  return {
    booking_date: `${y}-${m}-${d}`,
    date: `${d}/${m}/${y}`,
    mois: `${m}/${y}`,
  }
}

function buildLabel(tx: ProviderTransaction): string {
  const remittance = tx.remittanceInformation
    .map((s) => s.trim())
    .filter(Boolean)
    .join(' ')
  if (remittance) return remittance
  if (tx.creditDebitIndicator === 'DBIT' && tx.creditorName) return tx.creditorName.trim()
  if (tx.creditDebitIndicator === 'CRDT' && tx.debtorName) return tx.debtorName.trim()
  return 'Opération bancaire'
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

export function computeConsentStatus(
  consentExpiresAt: string | null | undefined,
  now: Date = new Date(),
): ConsentStatus {
  if (!consentExpiresAt) return 'active'
  const expMs = Date.parse(consentExpiresAt)
  if (Number.isNaN(expMs)) return 'active'
  const remaining = expMs - now.getTime()
  if (remaining <= 0) return 'expired'
  if (remaining <= EXPIRING_WINDOW_MS) return 'expiring'
  return 'active'
}

export function normalizeProviderTransactions(
  incoming: readonly ProviderTransaction[],
  bankAccountId: string,
): StoredTransactionRecord[] {
  const dayRankCounters = new Map<string, number>()
  const records: StoredTransactionRecord[] = []

  for (const tx of incoming) {
    // D3: strictly exclude non-booked transactions (pending, hold, cancelled, etc.)
    if (tx.status !== 'BOOK') continue

    const absCents = Math.abs(parseDecimalToCents(tx.amount))
    if (absCents === 0) continue

    const isCredit = tx.creditDebitIndicator === 'CRDT'
    const debitCents = isCredit ? 0 : absCents
    const creditCents = isCredit ? absCents : 0
    const dates = formatIsoToLegacyDate(tx.bookingDate)
    const label = buildLabel(tx)
    const normalizedLabel = label.replace(/\s+/g, ' ').trim().toUpperCase()

    const rankKey = `${dates.booking_date}|${isCredit ? absCents : -absCents}|${normalizedLabel}`
    const dayRank = (dayRankCounters.get(rankKey) ?? 0) + 1
    dayRankCounters.set(rankKey, dayRank)

    // §17.3 #2: external_id = entry_reference, fallback fp:<sha256>
    const externalId = tx.entryReference
      ? tx.entryReference
      : `fp:${sha256Hex(`${dates.booking_date}|${isCredit ? absCents : -absCents}|${normalizedLabel}|${dayRank}`)}`

    const rawHash = sha256Hex(
      `${dates.booking_date}|${debitCents}|${creditCents}|${normalizedLabel}|${tx.currency}`,
    )

    records.push({
      source: 'bank',
      external_id: externalId,
      bank_account: bankAccountId,
      date: dates.date,
      booking_date: dates.booking_date,
      mois: dates.mois,
      libelle_simplifie: label,
      libelle_operation: label,
      categorie: isCredit ? 'Revenus' : 'Essentielle',
      type: isCredit ? 'Revenu' : 'Essentielle',
      debit: debitCents / 100,
      credit: creditCents / 100,
      debitCents,
      creditCents,
      status: 'booked',
      raw_hash: rawHash,
      dedup_state: 'none',
    })
  }

  return records
}

export interface ApplySyncOptions {
  readonly importFrom?: string
}

export interface ApplySyncResult {
  readonly toInsert: readonly StoredTransactionRecord[]
  readonly allRecords: readonly StoredTransactionRecord[]
}

/**
 * Pure idempotent merge of incoming provider transactions against existing stored records.
 * Never modifies or deletes csv/manual records or existing bank records.
 */
export function applySyncBatch(
  existingRecords: readonly StoredTransactionRecord[],
  incoming: readonly ProviderTransaction[],
  bankAccountId: string,
  options: ApplySyncOptions = {},
): ApplySyncResult {
  const existingKeys = new Set<string>()
  for (const r of existingRecords) {
    if (r.bank_account && r.external_id) {
      existingKeys.add(`${r.bank_account}::${r.external_id}`)
    }
  }

  const normalized = normalizeProviderTransactions(incoming, bankAccountId)
  const toInsert: StoredTransactionRecord[] = []
  const seenInBatch = new Set<string>()

  for (const tx of normalized) {
    if (options.importFrom && tx.booking_date && tx.booking_date < options.importFrom) {
      continue
    }
    const key = `${tx.bank_account}::${tx.external_id}`
    if (existingKeys.has(key) || seenInBatch.has(key)) {
      continue
    }
    seenInBatch.add(key)
    toInsert.push(tx)
  }

  return {
    toInsert,
    allRecords: [...existingRecords, ...toInsert],
  }
}

export class AccountQuotaTracker {
  private readonly maxPerDay: number
  private readonly usage = new Map<string, { day: string; count: number }>()

  constructor(maxPerDay = 4) {
    this.maxPerDay = maxPerDay
  }

  private dayKey(now: Date): string {
    return now.toISOString().slice(0, 10)
  }

  getRemaining(accountId: string, now: Date = new Date()): number {
    const today = this.dayKey(now)
    const entry = this.usage.get(accountId)
    if (!entry || entry.day !== today) return this.maxPerDay
    return Math.max(0, this.maxPerDay - entry.count)
  }

  consume(accountId: string, now: Date = new Date()): boolean {
    const today = this.dayKey(now)
    const entry = this.usage.get(accountId)
    const current = entry && entry.day === today ? entry.count : 0
    if (current >= this.maxPerDay) return false
    this.usage.set(accountId, { day: today, count: current + 1 })
    return true
  }
}

export class ConnectionCircuitBreaker {
  private readonly failureThreshold: number
  private readonly cooldownMs: number
  private readonly states = new Map<string, { failures: number; openUntilMs: number }>()

  constructor(options: { failureThreshold?: number; cooldownMs?: number } = {}) {
    this.failureThreshold = options.failureThreshold ?? 3
    this.cooldownMs = options.cooldownMs ?? 15 * 60 * 1000
  }

  canAttempt(connectionId: string, nowMs: number = Date.now()): boolean {
    const state = this.states.get(connectionId)
    if (!state) return true
    if (state.failures < this.failureThreshold) return true
    return nowMs >= state.openUntilMs
  }

  recordSuccess(connectionId: string): void {
    this.states.delete(connectionId)
  }

  recordFailure(connectionId: string, nowMs: number = Date.now()): void {
    const prev = this.states.get(connectionId)
    const failures = (prev?.failures ?? 0) + 1
    const openUntilMs = failures >= this.failureThreshold ? nowMs + this.cooldownMs : 0
    this.states.set(connectionId, { failures, openUntilMs })
  }
}

export interface SyncAccountInput {
  readonly provider: BankProvider
  readonly account: {
    readonly id: string
    readonly accountUid: string
    readonly connectionId: string
    readonly consentExpiresAt?: string | null
    readonly importFrom?: string | null
  }
  readonly existingRecords: readonly StoredTransactionRecord[]
  readonly now?: Date
  readonly maxRetries?: number
  readonly baseRetryDelayMs?: number
}

export type SyncAccountOutcome =
  | { readonly status: 'ok'; readonly toInsert: readonly StoredTransactionRecord[]; readonly consentStatus: ConsentStatus }
  | { readonly status: 'consent_expired' }
  | { readonly status: 'error'; readonly message: string }

async function fetchPageWithRetry(
  provider: BankProvider,
  input: { accountUid: string; dateFrom: string; continuationKey?: string },
  maxRetries: number,
  baseDelayMs: number,
): Promise<{ transactions: readonly ProviderTransaction[]; continuationKey?: string }> {
  let attempt = 0
  while (true) {
    try {
      return await provider.fetchTransactions(input)
    } catch (err) {
      if (attempt >= maxRetries) {
        throw err
      }
      const delay = baseDelayMs * Math.pow(2, attempt)
      if (delay > 0) {
        await new Promise((resolve) => setTimeout(resolve, delay))
      }
      attempt += 1
    }
  }
}

export async function syncAccountTransactions(
  input: SyncAccountInput,
): Promise<SyncAccountOutcome> {
  const now = input.now ?? new Date()
  const consentStatus = computeConsentStatus(input.account.consentExpiresAt, now)

  // T11: Expired consent stops immediately without calling provider or retrying
  if (consentStatus === 'expired') {
    return { status: 'consent_expired' }
  }

  const defaultFrom = new Date(
    now.getTime() - DEFAULT_FIRST_IMPORT_DAYS * 24 * 60 * 60 * 1000,
  )
    .toISOString()
    .slice(0, 10)
  const normalizedImportFrom = input.account.importFrom
    ? input.account.importFrom.slice(0, 10)
    : undefined
  const dateFrom = normalizedImportFrom || defaultFrom

  const allIncoming: ProviderTransaction[] = []
  let continuationKey: string | undefined
  const maxPages = 50
  let pageCount = 0

  try {
    do {
      const page = await fetchPageWithRetry(
        input.provider,
        {
          accountUid: input.account.accountUid,
          dateFrom,
          continuationKey,
        },
        input.maxRetries ?? 2,
        input.baseRetryDelayMs ?? 100,
      )
      allIncoming.push(...page.transactions)
      continuationKey = page.continuationKey
      pageCount += 1
    } while (continuationKey && pageCount < maxPages)
  } catch (err) {
    return {
      status: 'error',
      message: err instanceof Error ? err.message : 'Unknown provider sync error',
    }
  }

  const { toInsert } = applySyncBatch(input.existingRecords, allIncoming, input.account.id, {
    importFrom: normalizedImportFrom,
  })

  return {
    status: 'ok',
    toInsert,
    consentStatus,
  }
}
