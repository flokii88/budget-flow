import { describe, it, expect } from 'vitest'
import {
  parseDecimalToCents,
  centsToEuros,
  normalizeDate,
  normalizeSignedAmountToDebitCreditCents,
  normalizeRawTransaction,
} from '../transactionNormalizer'
import type { BudgetCategory, CategorizationRule } from '../types'

const SAMPLE_CATEGORIES: BudgetCategory[] = [
  { id: 'cat-1', nom: 'Alimentation', types: ['Essentielle'] },
  { id: 'cat-2', nom: 'Loisirs', types: ['Loisirs'] },
  { id: 'cat-3', nom: 'Revenus', types: ['Revenu'] },
]

const SAMPLE_RULES: CategorizationRule[] = [
  { id: 'r-1', pattern: 'LECLERC', categorie: 'Alimentation', type: 'Essentielle' },
  { id: 'r-2', pattern: 'NETFLIX', categorie: 'Loisirs', type: 'Loisirs' },
]

describe('parseDecimalToCents', () => {
  it('parses standard decimal strings with dot or comma without floating-point drift', () => {
    expect(parseDecimalToCents('1.23')).toBe(123)
    expect(parseDecimalToCents('-12,50')).toBe(-1250)
    expect(parseDecimalToCents('0.1') + parseDecimalToCents('0.2')).toBe(30)
    expect(parseDecimalToCents('19.99')).toBe(1999)
    expect(parseDecimalToCents('1 234,56 €')).toBe(123456)
    expect(parseDecimalToCents('-1 234,56')).toBe(-123456)
    expect(parseDecimalToCents('100')).toBe(10000)
    expect(parseDecimalToCents('+42.5')).toBe(4250)
    expect(parseDecimalToCents('0')).toBe(0)
    expect(parseDecimalToCents('')).toBe(0)
    expect(parseDecimalToCents('   ')).toBe(0)
  })

  it('handles thousands separators with dot and comma (French and English formats)', () => {
    expect(parseDecimalToCents('1.234,56')).toBe(123456)
    expect(parseDecimalToCents('1,234.56')).toBe(123456)
  })

  it('rounds half-up beyond 2 decimal places deterministically', () => {
    expect(parseDecimalToCents('10.125')).toBe(1013)
    expect(parseDecimalToCents('10.124')).toBe(1012)
    expect(parseDecimalToCents('-10.125')).toBe(-1013)
  })
})

describe('centsToEuros', () => {
  it('converts integer cents to euros cleanly', () => {
    expect(centsToEuros(1234)).toBe(12.34)
    expect(centsToEuros(0)).toBe(0)
    expect(centsToEuros(5)).toBe(0.05)
  })
})

describe('normalizeDate', () => {
  it('normalizes ISO YYYY-MM-DD to booking_date, DD/MM/YYYY and MM/YYYY', () => {
    expect(normalizeDate('2026-11-29')).toEqual({
      booking_date: '2026-11-29',
      date: '2026-11-29'.split('-').reverse().join('/'),
      mois: '11/2026',
    })
  })

  it('normalizes ISO datetime string to date-only fields', () => {
    expect(normalizeDate('2026-03-05T14:22:00Z')).toEqual({
      booking_date: '2026-03-05',
      date: '05/03/2026',
      mois: '03/2026',
    })
  })

  it('normalizes French DD/MM/YYYY to booking_date, DD/MM/YYYY and MM/YYYY', () => {
    expect(normalizeDate('05/03/2026')).toEqual({
      booking_date: '2026-03-05',
      date: '05/03/2026',
      mois: '03/2026',
    })
  })

  it('pads single-digit day/month in D/M/YYYY', () => {
    expect(normalizeDate('5/3/2026')).toEqual({
      booking_date: '2026-03-05',
      date: '05/03/2026',
      mois: '03/2026',
    })
  })
})

describe('normalizeSignedAmountToDebitCreditCents', () => {
  it('maps negative cents to debit and positive cents to credit', () => {
    expect(normalizeSignedAmountToDebitCreditCents(-4590)).toEqual({
      debitCents: 4590,
      creditCents: 0,
    })
    expect(normalizeSignedAmountToDebitCreditCents(250000)).toEqual({
      debitCents: 0,
      creditCents: 250000,
    })
    expect(normalizeSignedAmountToDebitCreditCents(0)).toEqual({
      debitCents: 0,
      creditCents: 0,
    })
  })
})

describe('normalizeRawTransaction (CSV & Open Banking non-regression)', () => {
  it('normalizes a CSV row with a single signed amount column and applies autoCategorize', () => {
    const result = normalizeRawTransaction(
      {
        rawDate: '2026-11-15',
        libelle_operation: 'CB E.LECLERC PARIS',
        signedAmount: '-54,20',
      },
      SAMPLE_RULES,
      SAMPLE_CATEGORIES,
    )

    expect(result).not.toBeNull()
    expect(result).toMatchObject({
      date: '15/11/2026',
      booking_date: '2026-11-15',
      mois: '11/2026',
      libelle_operation: 'CB E.LECLERC PARIS',
      libelle_simplifie: 'CB E.LECLERC PARIS',
      categorie: 'Alimentation',
      type: 'Essentielle',
      debitCents: 5420,
      creditCents: 0,
      debit: 54.2,
      credit: 0,
    })
  })

  it('normalizes a CSV row with separate debit and credit columns', () => {
    const result = normalizeRawTransaction(
      {
        rawDate: '01/11/2026',
        libelle_operation: 'VIR SALAIRE ACME',
        libelle_simplifie: 'Salaire',
        debitRaw: '',
        creditRaw: '2 850,00',
      },
      SAMPLE_RULES,
      SAMPLE_CATEGORIES,
    )

    expect(result).not.toBeNull()
    expect(result).toMatchObject({
      date: '01/11/2026',
      booking_date: '2026-11-01',
      mois: '11/2026',
      libelle_simplifie: 'Salaire',
      categorie: 'Revenus',
      type: 'Revenu',
      debitCents: 0,
      creditCents: 285000,
      debit: 0,
      credit: 2850,
    })
  })

  it('respects explicit category from file when provided', () => {
    const result = normalizeRawTransaction(
      {
        rawDate: '10/11/2026',
        libelle_operation: 'CB E.LECLERC',
        signedAmount: '-20.00',
        categoryOverride: 'Loisirs',
      },
      SAMPLE_RULES,
      SAMPLE_CATEGORIES,
    )

    expect(result?.categorie).toBe('Loisirs')
    expect(result?.type).toBe('Loisirs')
  })

  it('normalizes an Enable Banking style transaction with amount + creditDebitIndicator', () => {
    const debitTx = normalizeRawTransaction(
      {
        rawDate: '2026-11-20',
        libelle_operation: 'NETFLIX.COM AMSTERDAM',
        amount: '15.99',
        creditDebitIndicator: 'DBIT',
      },
      SAMPLE_RULES,
      SAMPLE_CATEGORIES,
    )
    expect(debitTx).toMatchObject({
      date: '20/11/2026',
      booking_date: '2026-11-20',
      mois: '11/2026',
      categorie: 'Loisirs',
      type: 'Loisirs',
      debitCents: 1599,
      creditCents: 0,
      debit: 15.99,
      credit: 0,
    })

    const creditTx = normalizeRawTransaction(
      {
        rawDate: '2026-11-21',
        libelle_operation: 'REMBOURSEMENT SECU',
        amount: '25.00',
        creditDebitIndicator: 'CRDT',
      },
      SAMPLE_RULES,
      SAMPLE_CATEGORIES,
    )
    expect(creditTx).toMatchObject({
      categorie: 'Revenus',
      type: 'Revenu',
      debitCents: 0,
      creditCents: 2500,
      debit: 0,
      credit: 25,
    })
  })

  it('returns null when both debit and credit are 0', () => {
    const result = normalizeRawTransaction(
      {
        rawDate: '2026-11-20',
        libelle_operation: 'INFO COMPTE',
        signedAmount: '0.00',
      },
      SAMPLE_RULES,
      SAMPLE_CATEGORIES,
    )
    expect(result).toBeNull()
  })
})
