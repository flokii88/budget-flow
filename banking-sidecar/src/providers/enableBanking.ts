import { importPKCS8, SignJWT } from 'jose'
import { z } from 'zod'
import type {
  BankInstitution,
  BankProvider,
  BankSessionResult,
  FetchTransactionsInput,
  FetchTransactionsResult,
  StartAuthorizationInput,
  StartAuthorizationResult,
} from './bankProvider.js'

const ENABLE_BANKING_BASE_URL = 'https://api.enablebanking.com'
const JWT_TTL_SECONDS = 600 // 10 minutes (<= 86400s max)

export class ProviderContractError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'ProviderContractError'
  }
}

export class ProviderHttpError extends Error {
  public readonly statusCode: number

  constructor(statusCode: number, message: string) {
    super(message)
    this.name = 'ProviderHttpError'
    this.statusCode = statusCode
  }
}

const aspspItemSchema = z.object({
  name: z.string().min(1),
  country: z.string().min(2).max(2),
  maximum_consent_validity: z.number().int().positive().optional(),
})

const aspspsResponseSchema = z.object({
  aspsps: z.array(aspspItemSchema),
})

const authResponseSchema = z.object({
  url: z.string().url(),
  authorization_id: z.string().min(1),
})

const accountResourceSchema = z.object({
  uid: z.string().min(1),
  identification_hash: z.string().min(1),
  account_id: z
    .object({
      iban: z.string().nullish(),
    })
    .nullish(),
  name: z.string().nullish(),
  currency: z.string().min(3).max(8).nullish(),
})

const sessionResponseSchema = z.object({
  session_id: z.string().min(1),
  aspsp: z
    .object({
      name: z.string().min(1),
      country: z.string().min(2).max(2),
    })
    .optional(),
  access: z
    .object({
      valid_until: z.string().min(1),
    })
    .optional(),
  accounts: z.array(accountResourceSchema),
})

const applicationResponseSchema = z.object({
  name: z.string().min(1),
  kid: z.string().min(1),
  environment: z.enum(['SANDBOX', 'PRODUCTION']),
  redirect_urls: z.array(z.string()),
  active: z.boolean(),
})

const transactionItemSchema = z.object({
  entry_reference: z.string().min(1).nullish(),
  transaction_amount: z.object({
    currency: z.string().min(3).max(8),
    amount: z.string().min(1),
  }),
  credit_debit_indicator: z.enum(['CRDT', 'DBIT']),
  status: z.string().min(1).nullish(),
  booking_date: z.string().nullish(),
  value_date: z.string().nullish(),
  transaction_date: z.string().nullish(),
  remittance_information: z.array(z.string()).nullish(),
  creditor: z.object({ name: z.string().nullish() }).nullish(),
  debtor: z.object({ name: z.string().nullish() }).nullish(),
})

const transactionsResponseSchema = z.object({
  transactions: z.array(transactionItemSchema),
  continuation_key: z.string().min(1).nullish(),
})

/**
 * Masks an IBAN so only the last 4 characters are kept. Never stores full IBAN.
 */
export function maskIban(iban?: string | null): string {
  if (!iban) return ''
  const compact = iban.replace(/\s+/g, '')
  if (compact.length < 4) return '****'
  return `****${compact.slice(-4)}`
}

export interface EnableBankingProviderOptions {
  readonly appId: string
  readonly privateKeyPem: string
  readonly environment: 'SANDBOX' | 'PRODUCTION'
  readonly fetchImpl?: typeof fetch
}

export class EnableBankingProvider implements BankProvider {
  public readonly providerId = 'enablebanking' as const
  private readonly appId: string
  private readonly privateKeyPem: string
  private readonly environment: 'SANDBOX' | 'PRODUCTION'
  private readonly fetchImpl: typeof fetch

  constructor(options: EnableBankingProviderOptions) {
    this.appId = options.appId
    this.privateKeyPem = options.privateKeyPem
    this.environment = options.environment
    this.fetchImpl = options.fetchImpl ?? fetch
  }

  private async signApplicationJwt(): Promise<string> {
    const key = await importPKCS8(this.privateKeyPem, 'RS256')
    const now = Math.floor(Date.now() / 1000)
    return new SignJWT({})
      .setProtectedHeader({ typ: 'JWT', alg: 'RS256', kid: this.appId })
      .setIssuer('enablebanking.com')
      .setAudience('api.enablebanking.com')
      .setIssuedAt(now)
      .setExpirationTime(now + JWT_TTL_SECONDS)
      .sign(key)
  }

  private async requestJson<T>(
    path: string,
    schema: z.ZodSchema<T>,
    init: RequestInit = {},
  ): Promise<T> {
    const jwt = await this.signApplicationJwt()
    const res = await this.fetchImpl(`${ENABLE_BANKING_BASE_URL}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${jwt}`,
        'Content-Type': 'application/json',
        ...(init.headers as Record<string, string> | undefined),
      },
    })

    if (!res.ok) {
      throw new ProviderHttpError(
        res.status,
        `Enable Banking API request failed with status ${res.status}`,
      )
    }

    let rawJson: unknown
    try {
      rawJson = await res.json()
    } catch (err) {
      throw new ProviderContractError('Enable Banking returned non-JSON response', { cause: err })
    }

    const parsed = schema.safeParse(rawJson)
    if (!parsed.success) {
      throw new ProviderContractError(
        `Enable Banking contract violation on ${path}: ${parsed.error.issues
          .map((i) => `${i.path.join('.')}: ${i.message}`)
          .join('; ')}`,
      )
    }

    return parsed.data
  }

  async listInstitutions(country?: string): Promise<BankInstitution[]> {
    const qs = country ? `?country=${encodeURIComponent(country.toUpperCase())}` : ''
    const data = await this.requestJson(`/aspsps${qs}`, aspspsResponseSchema, { method: 'GET' })
    return data.aspsps.map((item) => ({
      id: `${item.country}:${item.name}`,
      name: item.name,
      country: item.country,
      maximumConsentValiditySeconds: item.maximum_consent_validity ?? 90 * 86400,
    }))
  }

  async startAuthorization(input: StartAuthorizationInput): Promise<StartAuthorizationResult> {
    const data = await this.requestJson('/auth', authResponseSchema, {
      method: 'POST',
      body: JSON.stringify({
        access: {
          valid_until: input.validUntil,
          balances: true,
          transactions: true,
        },
        aspsp: {
          name: input.institutionName,
          country: input.country,
        },
        state: input.state,
        redirect_url: input.redirectUrl,
        psu_type: 'personal',
      }),
    })

    return {
      url: data.url,
      authorizationId: data.authorization_id,
    }
  }

  async createSession(code: string): Promise<BankSessionResult> {
    const data = await this.requestJson('/sessions', sessionResponseSchema, {
      method: 'POST',
      body: JSON.stringify({ code }),
    })

    return {
      sessionId: data.session_id,
      institutionName: data.aspsp?.name ?? '',
      country: data.aspsp?.country ?? '',
      consentExpiresAt: data.access?.valid_until ?? '',
      accounts: data.accounts.map((acc) => ({
        accountUid: acc.uid,
        identificationHash: acc.identification_hash,
        ibanMasked: maskIban(acc.account_id?.iban),
        label: acc.name || 'Compte bancaire',
        currency: acc.currency || 'EUR',
      })),
    }
  }

  async closeSession(sessionId: string): Promise<void> {
    const jwt = await this.signApplicationJwt()
    const res = await this.fetchImpl(
      `${ENABLE_BANKING_BASE_URL}/sessions/${encodeURIComponent(sessionId)}`,
      {
        method: 'DELETE',
        headers: {
          Authorization: `Bearer ${jwt}`,
        },
      },
    )
    if (!res.ok && res.status !== 404) {
      throw new ProviderHttpError(
        res.status,
        `Failed to close Enable Banking session (HTTP ${res.status})`,
      )
    }
  }

  async fetchTransactions(input: FetchTransactionsInput): Promise<FetchTransactionsResult> {
    const params = new URLSearchParams({
      date_from: input.dateFrom.slice(0, 10),
      transaction_status: 'BOOK',
    })
    if (input.dateTo) {
      params.set('date_to', input.dateTo.slice(0, 10))
    }
    if (input.continuationKey) {
      params.set('continuation_key', input.continuationKey)
    }

    const data = await this.requestJson(
      `/accounts/${encodeURIComponent(input.accountUid)}/transactions?${params.toString()}`,
      transactionsResponseSchema,
      { method: 'GET' },
    )

    return {
      transactions: data.transactions.map((tx) => ({
        entryReference: tx.entry_reference ?? undefined,
        amount: tx.transaction_amount.amount,
        currency: tx.transaction_amount.currency,
        creditDebitIndicator: tx.credit_debit_indicator,
        status: tx.status ?? 'BOOK',
        bookingDate: tx.booking_date || tx.transaction_date || tx.value_date || '',
        remittanceInformation: tx.remittance_information ?? [],
        creditorName: tx.creditor?.name ?? undefined,
        debtorName: tx.debtor?.name ?? undefined,
      })),
      continuationKey: data.continuation_key ?? undefined,
    }
  }

  async verifyApplicationEnvironment(): Promise<void> {
    const app = await this.requestJson('/application', applicationResponseSchema, {
      method: 'GET',
    })
    if (app.environment !== this.environment) {
      throw new ProviderContractError(
        `Enable Banking environment mismatch: configured ${this.environment}, application is ${app.environment}`,
      )
    }
  }
}
