import type { StoredTransactionRecord } from './transactionSync.js'

export interface DuplicateSuggestion {
  readonly bankExternalId: string
  readonly existingTransactionId: string
  readonly dateDeltaDays: number
  readonly similarityScore: number
}

export interface CategorizationRuleLike {
  readonly pattern: string
  readonly categorie: string
  readonly type?: string
}

export interface BudgetCategoryLike {
  readonly nom: string
  readonly types: readonly string[]
}

export interface FixedExpenseLike {
  readonly id: string
  readonly libelle: string
  readonly pattern?: string
  readonly montant: number
  readonly actif: boolean
}

const MAX_DATE_DELTA_DAYS = 3
const MIN_SIMILARITY_SCORE = 0.35

function tokenize(label: string): string[] {
  return label
    .toUpperCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^A-Z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 2)
}

export function computeLabelSimilarity(a: string, b: string): number {
  const tokensA = new Set(tokenize(a))
  const tokensB = new Set(tokenize(b))
  if (tokensA.size === 0 || tokensB.size === 0) return 0

  let intersection = 0
  for (const t of tokensA) {
    if (tokensB.has(t)) intersection += 1
  }
  const union = new Set([...tokensA, ...tokensB]).size
  return union === 0 ? 0 : intersection / union
}

export function daysBetweenIso(isoA: string, isoB: string): number {
  const msA = Date.parse(`${isoA.slice(0, 10)}T00:00:00Z`)
  const msB = Date.parse(`${isoB.slice(0, 10)}T00:00:00Z`)
  if (Number.isNaN(msA) || Number.isNaN(msB)) return Number.POSITIVE_INFINITY
  return Math.round(Math.abs(msA - msB) / (24 * 60 * 60 * 1000))
}

/**
 * Detects fuzzy duplicates between incoming bank transactions and existing CSV/manual transactions.
 * Never auto-merges: flags candidates with dedup_state='suggested' for explicit user validation.
 */
export function reconcileWithExistingTransactions(
  incomingBank: readonly StoredTransactionRecord[],
  existingRecords: readonly StoredTransactionRecord[],
): {
  readonly records: StoredTransactionRecord[]
  readonly suggestions: DuplicateSuggestion[]
} {
  const csvOrManual = existingRecords.filter((r) => r.source !== 'bank')
  const suggestions: DuplicateSuggestion[] = []
  const records: StoredTransactionRecord[] = []

  for (const bankTx of incomingBank) {
    let bestMatch: { existingId: string; delta: number; score: number } | null = null

    for (const existing of csvOrManual) {
      if (!existing.id) continue
      if (existing.debitCents !== bankTx.debitCents || existing.creditCents !== bankTx.creditCents) {
        continue
      }
      const delta = daysBetweenIso(bankTx.booking_date, existing.booking_date)
      if (delta > MAX_DATE_DELTA_DAYS) continue

      const score = computeLabelSimilarity(
        bankTx.libelle_operation || bankTx.libelle_simplifie,
        existing.libelle_operation || existing.libelle_simplifie,
      )
      if (score < MIN_SIMILARITY_SCORE) continue

      if (!bestMatch || score > bestMatch.score) {
        bestMatch = { existingId: existing.id, delta, score }
      }
    }

    if (bestMatch) {
      suggestions.push({
        bankExternalId: bankTx.external_id,
        existingTransactionId: bestMatch.existingId,
        dateDeltaDays: bestMatch.delta,
        similarityScore: bestMatch.score,
      })
      records.push({
        ...bankTx,
        dedup_state: 'suggested',
      })
    } else {
      records.push(bankTx)
    }
  }

  return { records, suggestions }
}

/**
 * Applies Budget Flow categorization_rules and fixed_expenses matching to synced bank transactions.
 */
export function applyCategorizationAndFixedExpenses(
  records: readonly StoredTransactionRecord[],
  rules: readonly CategorizationRuleLike[],
  categories: readonly BudgetCategoryLike[],
  fixedExpenses: readonly FixedExpenseLike[],
  fixedToleranceEuros = 0,
): StoredTransactionRecord[] {
  const activeFixed = fixedExpenses.filter((fe) => fe.actif)
  const toleranceCents = Math.round(Math.max(0, fixedToleranceEuros) * 100)

  return records.map((tx) => {
    const upper = (tx.libelle_operation || tx.libelle_simplifie || '').toUpperCase()
    let categorie = tx.categorie
    let libelleSimplifie = tx.libelle_simplifie
    let type = tx.type

    if (tx.creditCents === 0) {
      for (const rule of rules) {
        if (rule.pattern && upper.includes(rule.pattern.toUpperCase())) {
          categorie = rule.categorie
          libelleSimplifie = rule.pattern
          const catMatch = categories.find(
            (c) => c.nom.toLowerCase() === rule.categorie.trim().toLowerCase(),
          )
          type = rule.type || catMatch?.types[0] || 'Essentielle'
          break
        }
      }
    }

    let fixedExpenseId = tx.fixed_expense_id
    if (!fixedExpenseId && tx.debitCents > 0) {
      for (const fe of activeFixed) {
        const keyword = (fe.pattern || fe.libelle || '').trim().toUpperCase()
        if (!keyword || !upper.includes(keyword)) continue
        const targetCents = Math.round(fe.montant * 100)
        if (Math.abs(tx.debitCents - targetCents) <= toleranceCents) {
          fixedExpenseId = fe.id
          break
        }
      }
    }

    return {
      ...tx,
      categorie,
      libelle_simplifie: libelleSimplifie,
      type,
      ...(fixedExpenseId ? { fixed_expense_id: fixedExpenseId } : {}),
    }
  })
}
