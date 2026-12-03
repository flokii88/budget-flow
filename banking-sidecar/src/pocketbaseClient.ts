import { z } from 'zod'
import type { BankAccountSummary } from './providers/bankProvider.js'
import type { StoredTransactionRecord, ConsentStatus } from './sync/transactionSync.js'
import type {
  BudgetCategoryLike,
  CategorizationRuleLike,
  FixedExpenseLike,
} from './sync/reconciliation.js'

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

export interface BankAccountRecord {
  readonly id: string
  readonly connection: string
  readonly identification_hash: string
  readonly account_uid: string
  readonly iban_masked: string
  readonly label: string
  readonly currency: string
  readonly sync_enabled: boolean
  readonly import_from: string
  readonly balance?: number
  readonly balance_at?: string
}

export interface BankConnectionRecord {
  readonly id: string
  readonly owner: string
  readonly provider: string
  readonly institution_id: string
  readonly institution_name: string
  readonly session_ref: string
  readonly secret_enc: string
  readonly status: 'active' | 'expiring' | 'expired' | 'error' | 'revoked'
  readonly consent_expires_at: string
  readonly last_sync_at: string
  readonly last_error: string
  readonly accounts: readonly BankAccountRecord[]
}

export interface PocketBaseServiceClient {
  verifyUserToken(token: string): Promise<AuthenticatedUser | null>
  upsertConnectionAndAccounts(input: UpsertConnectionInput): Promise<{ connectionId: string }>
  listConnectionsWithAccounts?(): Promise<BankConnectionRecord[]>
  getConnectionById?(connectionId: string): Promise<BankConnectionRecord | null>
  listExistingTransactions?(): Promise<StoredTransactionRecord[]>
  listCategorizationContext?(): Promise<{
    rules: CategorizationRuleLike[]
    categories: BudgetCategoryLike[]
    fixedExpenses: FixedExpenseLike[]
  }>
  insertTransactionsBatch?(records: readonly StoredTransactionRecord[]): Promise<number>
  updateConnectionSyncMeta?(
    connectionId: string,
    patch: { status?: ConsentStatus | 'error' | 'revoked'; last_sync_at?: string; last_error?: string },
  ): Promise<void>
  updateAccountSettings?(
    accountId: string,
    patch: { sync_enabled?: boolean; import_from?: string },
  ): Promise<void>
  deleteConnectionAndPurge?(
    connectionId: string,
    options: { purgeTransactions: boolean },
  ): Promise<{ deletedTransactions: number }>
  resolveDedupSuggestion?(
    transactionId: string,
    action: 'merge' | 'keep_both',
  ): Promise<void>
  ensureBankingSchema?(): Promise<void>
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

const listIdSchema = z.object({
  items: z.array(z.object({ id: z.string().min(1) })),
})

export interface HttpPocketBaseClientOptions {
  readonly baseUrl: string
  readonly adminEmail: string
  readonly adminPassword: string
  readonly fetchImpl?: typeof fetch
}

const jwtPayloadSchema = z.object({
  exp: z.number().optional(),
})

function isJwtExpiringSoon(token: string, skewSeconds = 60): boolean {
  const parts = token.split('.')
  if (parts.length !== 3) return false
  const payloadSegment = parts[1]
  if (!payloadSegment) return false
  try {
    const decoded: unknown = JSON.parse(Buffer.from(payloadSegment, 'base64url').toString('utf8'))
    const parsed = jwtPayloadSchema.safeParse(decoded)
    if (!parsed.success || parsed.data.exp === undefined) return false
    return Date.now() >= (parsed.data.exp - skewSeconds) * 1000
  } catch {
    return false
  }
}

export class HttpPocketBaseServiceClient implements PocketBaseServiceClient {
  private readonly baseUrl: string
  private readonly adminEmail: string
  private readonly adminPassword: string
  private readonly fetchImpl: typeof fetch
  private adminToken: string | null = null
  private adminTokenGeneration = 0
  private adminTokenPromise: Promise<string> | null = null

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

  private async authenticateAdmin(): Promise<string> {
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
    this.adminTokenGeneration += 1
    return parsed.token
  }

  private async getAdminToken(): Promise<string> {
    if (this.adminToken && !isJwtExpiringSoon(this.adminToken)) {
      return this.adminToken
    }
    if (this.adminTokenPromise) {
      return this.adminTokenPromise
    }
    this.adminTokenPromise = this.authenticateAdmin().finally(() => {
      this.adminTokenPromise = null
    })
    return this.adminTokenPromise
  }

  private async doAdminRequest(path: string, token: string, init: RequestInit): Promise<Response> {
    return this.fetchImpl(`${this.baseUrl}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        ...(init.headers as Record<string, string> | undefined),
      },
    })
  }

  private async adminFetch(path: string, init: RequestInit = {}): Promise<Response> {
    const token = await this.getAdminToken()
    const generation = this.adminTokenGeneration
    let res = await this.doAdminRequest(path, token, init)

    // PocketBase treats expired/invalid tokens as unauthenticated guests, which yields
    // HTTP 403 Forbidden (not 401) on superuser-only collections (listRule/createRule = null).
    if (res.status === 401 || res.status === 403) {
      if (this.adminTokenGeneration === generation) {
        this.adminToken = null
      }
      const freshToken = await this.getAdminToken()
      res = await this.doAdminRequest(path, freshToken, init)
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
      const filter = encodeURIComponent(
        `identification_hash="${acc.identificationHash.replace(/"/g, '')}"`,
      )
      const existingRes = await this.adminFetch(
        `/api/collections/bank_accounts/records?filter=${filter}&perPage=1`,
        { method: 'GET' },
      )

      let existingId: string | null = null
      if (existingRes.ok) {
        const parsedList = listIdSchema.safeParse(await existingRes.json())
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

  async listConnectionsWithAccounts(): Promise<BankConnectionRecord[]> {
    const [connsRes, accsRes] = await Promise.all([
      this.adminFetch('/api/collections/bank_connections/records?perPage=200', { method: 'GET' }),
      this.adminFetch('/api/collections/bank_accounts/records?perPage=500', { method: 'GET' }),
    ])
    if (!connsRes.ok) {
      throw new Error(`Failed to fetch bank_connections (HTTP ${connsRes.status})`)
    }
    if (!accsRes.ok) {
      throw new Error(`Failed to fetch bank_accounts (HTTP ${accsRes.status})`)
    }

    const connsJson = (await connsRes.json()) as { items?: Omit<BankConnectionRecord, 'accounts'>[] }
    const accsJson = (await accsRes.json()) as { items?: BankAccountRecord[] }
    const accounts = accsJson.items ?? []

    return (connsJson.items ?? []).map((c) => ({
      ...c,
      accounts: accounts.filter((a) => a.connection === c.id),
    }))
  }

  async getConnectionById(connectionId: string): Promise<BankConnectionRecord | null> {
    const all = await this.listConnectionsWithAccounts()
    return all.find((c) => c.id === connectionId) ?? null
  }

  async listExistingTransactions(): Promise<StoredTransactionRecord[]> {
    const res = await this.adminFetch('/api/collections/transactions/records?perPage=1000', {
      method: 'GET',
    })
    if (!res.ok) return []
    const json = (await res.json()) as { items?: Record<string, unknown>[] }
    return (json.items ?? []).map((r) => {
      const debit = typeof r.debit === 'number' ? r.debit : 0
      const credit = typeof r.credit === 'number' ? r.credit : 0
      return {
        id: String(r.id ?? ''),
        source: (r.source === 'bank' || r.source === 'manual' ? r.source : 'csv') as
          | 'csv'
          | 'manual'
          | 'bank',
        external_id: String(r.external_id ?? ''),
        bank_account: String(r.bank_account ?? ''),
        date: String(r.date ?? ''),
        booking_date: String(r.booking_date ?? ''),
        mois: String(r.mois ?? ''),
        libelle_simplifie: String(r.libelle_simplifie ?? ''),
        libelle_operation: String(r.libelle_operation ?? ''),
        categorie: String(r.categorie ?? ''),
        type: String(r.type ?? ''),
        debit,
        credit,
        debitCents: Math.round(debit * 100),
        creditCents: Math.round(credit * 100),
        status: (r.status === 'pending' ? 'pending' : 'booked') as 'booked' | 'pending',
        raw_hash: String(r.raw_hash ?? ''),
        dedup_state: (r.dedup_state === 'suggested' || r.dedup_state === 'merged'
          ? r.dedup_state
          : 'none') as 'none' | 'suggested' | 'merged',
      }
    })
  }

  async listCategorizationContext(): Promise<{
    rules: CategorizationRuleLike[]
    categories: BudgetCategoryLike[]
    fixedExpenses: FixedExpenseLike[]
  }> {
    const [rulesRes, catsRes, fixedRes] = await Promise.all([
      this.adminFetch('/api/collections/categorization_rules/records?perPage=500', { method: 'GET' }),
      this.adminFetch('/api/collections/categories/records?perPage=500', { method: 'GET' }),
      this.adminFetch('/api/collections/fixed_expenses/records?perPage=500', { method: 'GET' }),
    ])

    const rules = rulesRes.ok
      ? (((await rulesRes.json()) as { items?: CategorizationRuleLike[] }).items ?? [])
      : []
    const categories = catsRes.ok
      ? (((await catsRes.json()) as { items?: BudgetCategoryLike[] }).items ?? [])
      : []
    const fixedExpenses = fixedRes.ok
      ? (((await fixedRes.json()) as { items?: FixedExpenseLike[] }).items ?? [])
      : []

    return { rules, categories, fixedExpenses }
  }

  async insertTransactionsBatch(records: readonly StoredTransactionRecord[]): Promise<number> {
    let inserted = 0
    for (const tx of records) {
      const res = await this.adminFetch('/api/collections/transactions/records', {
        method: 'POST',
        body: JSON.stringify({
          date: tx.date,
          booking_date: tx.booking_date,
          mois: tx.mois,
          libelle_simplifie: tx.libelle_simplifie,
          libelle_operation: tx.libelle_operation,
          categorie: tx.categorie,
          type: tx.type,
          debit: tx.debit,
          credit: tx.credit,
          source: tx.source,
          external_id: tx.external_id,
          bank_account: tx.bank_account,
          status: tx.status,
          raw_hash: tx.raw_hash,
          dedup_state: tx.dedup_state,
          ...(tx.fixed_expense_id ? { fixed_expense_id: tx.fixed_expense_id } : {}),
        }),
      })
      if (res.ok) inserted += 1
    }
    return inserted
  }

  async updateConnectionSyncMeta(
    connectionId: string,
    patch: { status?: ConsentStatus | 'error' | 'revoked'; last_sync_at?: string; last_error?: string },
  ): Promise<void> {
    await this.adminFetch(`/api/collections/bank_connections/records/${encodeURIComponent(connectionId)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    })
  }

  async updateAccountSettings(
    accountId: string,
    patch: { sync_enabled?: boolean; import_from?: string },
  ): Promise<void> {
    await this.adminFetch(`/api/collections/bank_accounts/records/${encodeURIComponent(accountId)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    })
  }

  async deleteConnectionAndPurge(
    connectionId: string,
    options: { purgeTransactions: boolean },
  ): Promise<{ deletedTransactions: number }> {
    let deletedTransactions = 0
    const conn = await this.getConnectionById(connectionId)

    if (options.purgeTransactions && conn) {
      for (const acc of conn.accounts) {
        const filter = encodeURIComponent(`bank_account="${acc.id}" && source="bank"`)
        const txRes = await this.adminFetch(
          `/api/collections/transactions/records?filter=${filter}&perPage=500`,
          { method: 'GET' },
        )
        if (txRes.ok) {
          const parsed = listIdSchema.safeParse(await txRes.json())
          if (parsed.success) {
            for (const item of parsed.data.items) {
              const del = await this.adminFetch(
                `/api/collections/transactions/records/${encodeURIComponent(item.id)}`,
                { method: 'DELETE' },
              )
              if (del.ok) deletedTransactions += 1
            }
          }
        }
      }
    }

    // Deleting bank_connections cascades to bank_accounts via schema relation
    await this.adminFetch(
      `/api/collections/bank_connections/records/${encodeURIComponent(connectionId)}`,
      { method: 'DELETE' },
    )

    return { deletedTransactions }
  }

  async resolveDedupSuggestion(
    transactionId: string,
    action: 'merge' | 'keep_both',
  ): Promise<void> {
    if (action === 'merge') {
      await this.adminFetch(
        `/api/collections/transactions/records/${encodeURIComponent(transactionId)}`,
        { method: 'DELETE' },
      )
      return
    }
    await this.adminFetch(
      `/api/collections/transactions/records/${encodeURIComponent(transactionId)}`,
      {
        method: 'PATCH',
        body: JSON.stringify({ dedup_state: 'none' }),
      },
    )
  }

  /**
   * Auto-migrates PocketBase collections on sidecar startup via the superuser API
   * (zero manual pb_migrations mounting required). 100% additive and idempotent.
   */
  async ensureBankingSchema(): Promise<void> {
    const usersRes = await this.adminFetch('/api/collections/users', { method: 'GET' })
    if (!usersRes.ok) {
      throw new Error(`Unable to inspect PocketBase users collection (HTTP ${usersRes.status})`)
    }
    const usersCol = recordIdSchema.parse(await usersRes.json())

    // 1. Ensure bank_connections (superuser-only: all API rules null)
    let bankConnectionsId: string
    const bcCheck = await this.adminFetch('/api/collections/bank_connections', { method: 'GET' })
    if (bcCheck.ok) {
      bankConnectionsId = recordIdSchema.parse(await bcCheck.json()).id
    } else if (bcCheck.status === 404) {
      const bcCreate = await this.adminFetch('/api/collections', {
        method: 'POST',
        body: JSON.stringify({
          name: 'bank_connections',
          type: 'base',
          listRule: null,
          viewRule: null,
          createRule: null,
          updateRule: null,
          deleteRule: null,
          fields: [
            { name: 'owner', type: 'relation', collectionId: usersCol.id, maxSelect: 1, required: true },
            { name: 'provider', type: 'select', values: ['enablebanking'], maxSelect: 1, required: true },
            { name: 'institution_id', type: 'text', required: true, max: 255 },
            { name: 'institution_name', type: 'text', required: true, max: 255 },
            { name: 'session_ref', type: 'text', required: true, max: 255 },
            { name: 'secret_enc', type: 'text', required: true, hidden: true, max: 10000 },
            {
              name: 'status',
              type: 'select',
              values: ['active', 'expiring', 'expired', 'error', 'revoked'],
              maxSelect: 1,
              required: true,
            },
            { name: 'consent_expires_at', type: 'date', required: false },
            { name: 'last_sync_at', type: 'date', required: false },
            { name: 'last_error', type: 'text', required: false, max: 2000 },
          ],
          indexes: [
            'CREATE UNIQUE INDEX idx_bank_connections_session_ref ON bank_connections (session_ref)',
          ],
        }),
      })
      if (!bcCreate.ok) {
        throw new Error(`Failed to create bank_connections collection (HTTP ${bcCreate.status})`)
      }
      bankConnectionsId = recordIdSchema.parse(await bcCreate.json()).id
    } else {
      throw new Error(`Failed to inspect bank_connections collection (HTTP ${bcCheck.status})`)
    }

    // 2. Ensure bank_accounts (shared household read D2, sidecar-only writes)
    let bankAccountsId: string
    const baCheck = await this.adminFetch('/api/collections/bank_accounts', { method: 'GET' })
    if (baCheck.ok) {
      bankAccountsId = recordIdSchema.parse(await baCheck.json()).id
    } else if (baCheck.status === 404) {
      const baCreate = await this.adminFetch('/api/collections', {
        method: 'POST',
        body: JSON.stringify({
          name: 'bank_accounts',
          type: 'base',
          listRule: "@request.auth.id != ''",
          viewRule: "@request.auth.id != ''",
          createRule: null,
          updateRule: null,
          deleteRule: null,
          fields: [
            {
              name: 'connection',
              type: 'relation',
              collectionId: bankConnectionsId,
              maxSelect: 1,
              cascadeDelete: true,
              required: true,
            },
            { name: 'identification_hash', type: 'text', required: true, max: 255 },
            { name: 'account_uid', type: 'text', required: true, max: 255 },
            { name: 'iban_masked', type: 'text', required: false, max: 16 },
            { name: 'label', type: 'text', required: true, max: 255 },
            { name: 'currency', type: 'text', required: true, max: 8 },
            { name: 'sync_enabled', type: 'bool', required: false },
            { name: 'import_from', type: 'date', required: false },
            { name: 'balance', type: 'number', required: false },
            { name: 'balance_at', type: 'date', required: false },
          ],
          indexes: [
            'CREATE UNIQUE INDEX idx_bank_accounts_conn_idhash ON bank_accounts (connection, identification_hash)',
          ],
        }),
      })
      if (!baCreate.ok) {
        throw new Error(`Failed to create bank_accounts collection (HTTP ${baCreate.status})`)
      }
      bankAccountsId = recordIdSchema.parse(await baCreate.json()).id
    } else {
      throw new Error(`Failed to inspect bank_accounts collection (HTTP ${baCheck.status})`)
    }

    // 3. Ensure additive banking fields & partial unique index on transactions
    const txRes = await this.adminFetch('/api/collections/transactions', { method: 'GET' })
    if (!txRes.ok) return

    const txCol = (await txRes.json()) as {
      fields?: Array<Record<string, unknown>>
      indexes?: string[]
    }
    const existingFields = txCol.fields ?? []
    const existingNames = new Set(existingFields.map((f) => String(f.name ?? '')))
    const existingIndexes = txCol.indexes ?? []

    const requiredFields: Array<Record<string, unknown>> = [
      { name: 'source', type: 'select', values: ['csv', 'manual', 'bank'], maxSelect: 1, required: false },
      { name: 'external_id', type: 'text', required: false, max: 255 },
      { name: 'bank_account', type: 'relation', collectionId: bankAccountsId, maxSelect: 1, required: false },
      { name: 'booking_date', type: 'text', required: false, max: 32 },
      { name: 'status', type: 'select', values: ['booked', 'pending'], maxSelect: 1, required: false },
      { name: 'raw_hash', type: 'text', required: false, max: 128 },
      { name: 'dedup_state', type: 'select', values: ['none', 'suggested', 'merged'], maxSelect: 1, required: false },
    ]

    const missingFields = requiredFields.filter((f) => !existingNames.has(String(f.name)))
    const idxSql =
      "CREATE UNIQUE INDEX idx_tx_bank_account_external_id ON transactions (bank_account, external_id) WHERE external_id != ''"
    const needsIndex = !existingIndexes.some((idx) => idx.includes('idx_tx_bank_account_external_id'))

    if (missingFields.length > 0 || needsIndex) {
      const patchRes = await this.adminFetch('/api/collections/transactions', {
        method: 'PATCH',
        body: JSON.stringify({
          fields: [...existingFields, ...missingFields],
          indexes: needsIndex ? [...existingIndexes, idxSql] : existingIndexes,
        }),
      })
      if (!patchRes.ok) {
        throw new Error(`Failed to patch transactions schema (HTTP ${patchRes.status})`)
      }
    }
  }
}
