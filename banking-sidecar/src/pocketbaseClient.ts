import { z } from 'zod'
import type { BankAccountSummary } from './providers/bankProvider.js'

export interface AuthenticatedUser {
  readonly id: string
  readonly email: string
}

export interface UpsertConnectionInput {
  readonly ownerId: string
  readonly provider: 'enablebanking'
  readonly institutionId: string
  readonly institutionName: string
  readonly sessionRef: string
  readonly secretEnc: string
  readonly consentExpiresAt: string
  readonly accounts: readonly BankAccountSummary[]
}

export interface PocketBaseServiceClient {
  verifyUserToken(token: string): Promise<AuthenticatedUser | null>
  upsertConnectionAndAccounts(input: UpsertConnectionInput): Promise<{ connectionId: string }>
}

const authRefreshSchema = z.object({
  record: z.object({
    id: z.string().min(1),
    email: z.string().optional().default(''),
  }),
})

const superuserAuthSchema = z.object({
  token: z.string().min(1),
})

const recordIdSchema = z.object({
  id: z.string().min(1),
})

const listRecordsSchema = z.object({
  items: z.array(
    z.object({
      id: z.string().min(1),
    }),
  ),
})

export interface HttpPocketBaseClientOptions {
  readonly baseUrl: string
  readonly adminEmail: string
  readonly adminPassword: string
  readonly fetchImpl?: typeof fetch
}

export class HttpPocketBaseServiceClient implements PocketBaseServiceClient {
  private readonly baseUrl: string
  private readonly adminEmail: string
  private readonly adminPassword: string
  private readonly fetchImpl: typeof fetch
  private adminToken: string | null = null

  constructor(options: HttpPocketBaseClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '')
    this.adminEmail = options.adminEmail
    this.adminPassword = options.adminPassword
    this.fetchImpl = options.fetchImpl ?? fetch
  }

  async verifyUserToken(token: string): Promise<AuthenticatedUser | null> {
    if (!token) return null
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/api/collections/users/auth-refresh`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
        },
      })
      if (!res.ok) return null
      const parsed = authRefreshSchema.safeParse(await res.json())
      if (!parsed.success) return null
      return {
        id: parsed.data.record.id,
        email: parsed.data.record.email,
      }
    } catch {
      return null
    }
  }

  private async getAdminToken(): Promise<string> {
    if (this.adminToken) return this.adminToken
    const res = await this.fetchImpl(
      `${this.baseUrl}/api/collections/_superusers/auth-with-password`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          identity: this.adminEmail,
          password: this.adminPassword,
        }),
      },
    )
    if (!res.ok) {
      throw new Error(`PocketBase superuser authentication failed (HTTP ${res.status})`)
    }
    const parsed = superuserAuthSchema.parse(await res.json())
    this.adminToken = parsed.token
    return parsed.token
  }

  private async adminFetch(path: string, init: RequestInit = {}): Promise<Response> {
    const token = await this.getAdminToken()
    let res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        ...(init.headers as Record<string, string> | undefined),
      },
    })

    if (res.status === 401) {
      // Refresh superuser token once on expiry
      this.adminToken = null
      const freshToken = await this.getAdminToken()
      res = await this.fetchImpl(`${this.baseUrl}${path}`, {
        ...init,
        headers: {
          Authorization: `Bearer ${freshToken}`,
          'Content-Type': 'application/json',
          ...(init.headers as Record<string, string> | undefined),
        },
      })
    }

    return res
  }

  async upsertConnectionAndAccounts(
    input: UpsertConnectionInput,
  ): Promise<{ connectionId: string }> {
    const createConnRes = await this.adminFetch('/api/collections/bank_connections/records', {
      method: 'POST',
      body: JSON.stringify({
        owner: input.ownerId,
        provider: input.provider,
        institution_id: input.institutionId,
        institution_name: input.institutionName,
        session_ref: input.sessionRef,
        secret_enc: input.secretEnc,
        status: 'active',
        consent_expires_at: input.consentExpiresAt || null,
        last_error: '',
      }),
    })

    if (!createConnRes.ok) {
      throw new Error(`Failed to persist bank_connections record (HTTP ${createConnRes.status})`)
    }
    const createdConn = recordIdSchema.parse(await createConnRes.json())
    const connectionId = createdConn.id

    for (const acc of input.accounts) {
      // Match existing account by stable identification_hash across consent renewals (§17.3)
      const filter = encodeURIComponent(
        `identification_hash="${acc.identificationHash.replace(/"/g, '')}"`,
      )
      const existingRes = await this.adminFetch(
        `/api/collections/bank_accounts/records?filter=${filter}&perPage=1`,
        { method: 'GET' },
      )

      let existingId: string | null = null
      if (existingRes.ok) {
        const parsedList = listRecordsSchema.safeParse(await existingRes.json())
        existingId = parsedList.success ? (parsedList.data.items[0]?.id ?? null) : null
      }

      if (existingId) {
        await this.adminFetch(`/api/collections/bank_accounts/records/${existingId}`, {
          method: 'PATCH',
          body: JSON.stringify({
            connection: connectionId,
            account_uid: acc.accountUid,
            iban_masked: acc.ibanMasked,
            label: acc.label,
            currency: acc.currency,
          }),
        })
      } else {
        await this.adminFetch('/api/collections/bank_accounts/records', {
          method: 'POST',
          body: JSON.stringify({
            connection: connectionId,
            identification_hash: acc.identificationHash,
            account_uid: acc.accountUid,
            iban_masked: acc.ibanMasked,
            label: acc.label,
            currency: acc.currency,
            sync_enabled: true,
          }),
        })
      }
    }

    return { connectionId }
  }
}
