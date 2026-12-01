import type { BudgetCategory, CategorizationRule, Transaction } from './types'
import { autoCategorize, dateToMois, resolveTypeForCategory } from './utils'

export interface NormalizedDate {
  /** ISO date-only string YYYY-MM-DD (empty string if input cannot be parsed) */
  booking_date: string
  /** Legacy Budget Flow format DD/MM/YYYY */
  date: string
  /** Legacy Budget Flow month format MM/YYYY */
  mois: string
}

export interface DebitCreditCents {
  debitCents: number
  creditCents: number
}

export type CreditDebitIndicator = 'CRDT' | 'DBIT'

export interface RawTransactionInput {
  rawDate: string
  libelle_operation: string
  libelle_simplifie?: string
  /** Single signed amount string (e.g. "-12,50" or "120.00") */
  signedAmount?: string
  /** Separate debit/credit strings (CSV with 2 columns) */
  debitRaw?: string
  creditRaw?: string
  /** Enable Banking style unsigned decimal string + CRDT/DBIT indicator */
  amount?: string
  creditDebitIndicator?: CreditDebitIndicator
  /** Explicit category provided by source (e.g. CSV category column) */
  categoryOverride?: string | null
}

export interface NormalizedTransaction
  extends Omit<Transaction, 'id' | 'created' | 'updated'> {
  booking_date: string
  debitCents: number
  creditCents: number
}

/**
 * Parses a decimal string into exact integer cents without using parseFloat.
 * Supports French ("1 234,56 €", "-12,50"), English ("1,234.56", "-12.50"),
 * and API decimal strings ("1.23"). Rounds half-up beyond 2 decimal places.
 */
export function parseDecimalToCents(raw: string): number {
  if (!raw) return 0
  const trimmed = raw.trim()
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

  let decimalSeparatorIndex = -1
  if (lastDot !== -1 && lastComma !== -1) {
    decimalSeparatorIndex = Math.max(lastDot, lastComma)
  } else if (lastComma !== -1) {
    decimalSeparatorIndex = lastComma
  } else if (lastDot !== -1) {
    decimalSeparatorIndex = lastDot
  }

  let integerPartStr: string
  let fractionalPartStr: string

  if (decimalSeparatorIndex === -1) {
    integerPartStr = body.replace(/[.,]/g, '')
    fractionalPartStr = ''
  } else {
    integerPartStr = body.slice(0, decimalSeparatorIndex).replace(/[.,]/g, '')
    fractionalPartStr = body.slice(decimalSeparatorIndex + 1).replace(/[.,]/g, '')
  }

  const integerPart = integerPartStr ? Number.parseInt(integerPartStr, 10) : 0
  if (!Number.isSafeInteger(integerPart)) return 0

  const firstTwo = fractionalPartStr.slice(0, 2).padEnd(2, '0')
  let centsPart = Number.parseInt(firstTwo, 10)
  const thirdDigitChar = fractionalPartStr.charAt(2)
  if (thirdDigitChar >= '5' && thirdDigitChar <= '9') {
    centsPart += 1
  }

  const totalCents = integerPart * 100 + centsPart
  return totalCents === 0 ? 0 : sign * totalCents
}

/**
 * Converts integer cents into a euro decimal number for legacy Transaction fields.
 */
export function centsToEuros(cents: number): number {
  if (cents === 0) return 0
  return cents / 100
}

/**
 * Normalizes a raw date string (ISO YYYY-MM-DD, ISO datetime, or DD/MM/YYYY)
 * into booking_date (YYYY-MM-DD), date (DD/MM/YYYY), and mois (MM/YYYY).
 */
export function normalizeDate(rawDate: string): NormalizedDate {
  const trimmed = (rawDate || '').trim()

  const isoMatch = /^(\d{4})-(\d{2})-(\d{2})/.exec(trimmed)
  if (isoMatch) {
    const year = isoMatch[1] ?? ''
    const month = isoMatch[2] ?? ''
    const day = isoMatch[3] ?? ''
    const date = `${day}/${month}/${year}`
    return {
      booking_date: `${year}-${month}-${day}`,
      date,
      mois: `${month}/${year}`,
    }
  }

  const frMatch = /^(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(trimmed)
  if (frMatch) {
    const day = (frMatch[1] ?? '').padStart(2, '0')
    const month = (frMatch[2] ?? '').padStart(2, '0')
    const year = frMatch[3] ?? ''
    const date = `${day}/${month}/${year}`
    return {
      booking_date: `${year}-${month}-${day}`,
      date,
      mois: `${month}/${year}`,
    }
  }

  return {
    booking_date: '',
    date: trimmed,
    mois: dateToMois(trimmed),
  }
}

/**
 * Maps a signed amount in integer cents into unsigned debitCents / creditCents.
 */
export function normalizeSignedAmountToDebitCreditCents(
  signedCents: number,
): DebitCreditCents {
  if (signedCents < 0) {
    return { debitCents: Math.abs(signedCents), creditCents: 0 }
  }
  if (signedCents > 0) {
    return { debitCents: 0, creditCents: signedCents }
  }
  return { debitCents: 0, creditCents: 0 }
}

/**
 * Pure normalization of a raw transaction (CSV or Open Banking) into Budget Flow's
 * Transaction shape, with integer-cent amounts and autoCategorize applied.
 * Returns null if both debit and credit are 0.
 */
export function normalizeRawTransaction(
  input: RawTransactionInput,
  rules: CategorizationRule[] = [],
  categories: BudgetCategory[] = [],
): NormalizedTransaction | null {
  let debitCents = 0
  let creditCents = 0

  if (input.amount !== undefined && input.creditDebitIndicator !== undefined) {
    const absCents = Math.abs(parseDecimalToCents(input.amount))
    if (input.creditDebitIndicator === 'DBIT') {
      debitCents = absCents
    } else {
      creditCents = absCents
    }
  } else if (input.signedAmount !== undefined) {
    const signedCents = parseDecimalToCents(input.signedAmount)
    const split = normalizeSignedAmountToDebitCreditCents(signedCents)
    debitCents = split.debitCents
    creditCents = split.creditCents
  } else {
    debitCents = Math.abs(parseDecimalToCents(input.debitRaw ?? ''))
    creditCents = Math.abs(parseDecimalToCents(input.creditRaw ?? ''))
  }

  if (debitCents === 0 && creditCents === 0) {
    return null
  }

  const normalizedDate = normalizeDate(input.rawDate)
  const libelleOp = input.libelle_operation || ''
  const libelleSimplifie = input.libelle_simplifie || libelleOp

  const isCredit = creditCents > 0
  const auto = autoCategorize(libelleSimplifie || libelleOp, rules, categories)
  const catFromSource = input.categoryOverride || null

  const finalCategory = isCredit
    ? catFromSource || 'Revenus'
    : catFromSource || auto.categorie
  const finalType = isCredit
    ? 'Revenu'
    : resolveTypeForCategory(categories, finalCategory) || auto.type

  return {
    date: normalizedDate.date,
    booking_date: normalizedDate.booking_date,
    mois: normalizedDate.mois,
    libelle_simplifie: libelleSimplifie,
    libelle_operation: libelleOp,
    categorie: finalCategory,
    type: finalType,
    debitCents: isCredit ? 0 : debitCents,
    creditCents: isCredit ? creditCents : 0,
    debit: isCredit ? 0 : centsToEuros(debitCents),
    credit: isCredit ? centsToEuros(creditCents) : 0,
  }
}
