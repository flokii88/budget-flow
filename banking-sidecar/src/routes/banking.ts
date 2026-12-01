import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import type { EnabledBankingConfig } from '../config.js'
import { encryptSecret } from '../crypto.js'
import type { OAuthStateStore } from '../oauthStateStore.js'
import type { PocketBaseServiceClient, AuthenticatedUser } from '../pocketbaseClient.js'
import type { BankProvider } from '../providers/bankProvider.js'
import {
  AccountQuotaTracker,
  ConnectionCircuitBreaker,
  computeConsentStatus,
  syncAccountTransactions,
} from '../sync/transactionSync.js'
import {
  applyCategorizationAndFixedExpenses,
  reconcileWithExistingTransactions,
} from '../sync/reconciliation.js'

const aspspsQuerySchema = z.object({
  country: z
    .string()
    .regex(/^[A-Za-z]{2}$/)
    .optional(),
})

const connectBodySchema = z.object({
  institutionName: z.string().min(1).max(200),
  country: z.string().regex(/^[A-Za-z]{2}$/),
  maxConsentValiditySeconds: z.number().int().positive().max(180 * 86400).optional(),
})

const callbackQuerySchema = z.object({
  code: z.string().min(1).optional(),
  state: z.string().min(1).optional(),
  error: z.string().optional(),
  error_description: z.string().optional(),
})

const updateAccountBodySchema = z.object({
  sync_enabled: z.boolean().optional(),
  import_from: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .or(z.literal(''))
    .optional(),
})

const disconnectQuerySchema = z.object({
  purgeTransactions: z.enum(['true', 'false']).optional(),
})

const dedupResolveBodySchema = z.object({
  action: z.enum(['merge', 'keep_both']),
})

export interface RegisterBankingRoutesDeps {
  readonly config: EnabledBankingConfig
  readonly provider: BankProvider
  readonly pbClient: PocketBaseServiceClient
  readonly stateStore: OAuthStateStore
  readonly quotaTracker?: AccountQuotaTracker
  readonly circuitBreaker?: ConnectionCircuitBreaker
}

function extractBearerToken(req: FastifyRequest): string | null {
  const auth = req.headers.authorization
  if (!auth) return null
  const match = /^Bearer\s+(.+)$/i.exec(auth.trim())
  return match?.[1] ?? null
}

async function requireAuthenticatedUser(
  req: FastifyRequest,
  reply: FastifyReply,
  pbClient: PocketBaseServiceClient,
): Promise<AuthenticatedUser | null> {
  const token = extractBearerToken(req)
  if (!token) {
    await reply.code(401).send({ error: 'Authentication required' })
    return null
  }
  const user = await pbClient.verifyUserToken(token)
  if (!user) {
    await reply.code(401).send({ error: 'Invalid or expired session token' })
    return null
  }
  return user
}

export function registerBankingRoutes(
  app: FastifyInstance,
  deps: RegisterBankingRoutesDeps,
): void {
  const { config, provider, pbClient, stateStore } = deps
  const quotaTracker = deps.quotaTracker ?? new AccountQuotaTracker(4)
  const circuitBreaker = deps.circuitBreaker ?? new ConnectionCircuitBreaker()
  const serverRedirectUrl = `${config.publicBaseUrl}/api/banking/callback`

  app.get('/api/banking/status', async (req, reply) => {
    const user = await requireAuthenticatedUser(req, reply, pbClient)
    if (!user) return
    return {
      enabled: true,
      provider: provider.providerId,
      environment: config.enableBankingEnv,
    }
  })

  app.get('/api/banking/aspsps', async (req, reply) => {
    const user = await requireAuthenticatedUser(req, reply, pbClient)
    if (!user) return

    const parsed = aspspsQuerySchema.safeParse(req.query)
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Invalid country parameter' })
    }

    const institutions = await provider.listInstitutions(parsed.data.country)
    return { institutions }
  })

  app.get('/api/banking/connections', async (req, reply) => {
    const user = await requireAuthenticatedUser(req, reply, pbClient)
    if (!user) return

    const rawConnections = (await pbClient.listConnectionsWithAccounts?.()) ?? []
    const now = new Date()

    // Never expose secret_enc or session_ref to the frontend
    const connections = rawConnections.map((c) => ({
      id: c.id,
      owner: c.owner,
      provider: c.provider,
      institution_name: c.institution_name,
      status:
        c.status === 'revoked' || c.status === 'error'
          ? c.status
          : computeConsentStatus(c.consent_expires_at, now),
      consent_expires_at: c.consent_expires_at,
      last_sync_at: c.last_sync_at,
      last_error: c.last_error,
      accounts: c.accounts.map((a) => ({
        id: a.id,
        label: a.label,
        iban_masked: a.iban_masked,
        currency: a.currency,
        sync_enabled: a.sync_enabled,
        import_from: a.import_from,
        quotaRemaining: quotaTracker.getRemaining(a.id, now),
      })),
    }))

    return { connections }
  })

  app.post('/api/banking/connect', async (req, reply) => {
    const user = await requireAuthenticatedUser(req, reply, pbClient)
    if (!user) return

    // Any client-supplied redirect_uri / redirect_url is strictly ignored (T4)
    const parsed = connectBodySchema.safeParse(req.body)
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Invalid connect request payload' })
    }

    const { institutionName, country, maxConsentValiditySeconds } = parsed.data
    const normalizedCountry = country.toUpperCase()
    const validitySeconds = maxConsentValiditySeconds ?? 90 * 86400
    const validUntil = new Date(Date.now() + validitySeconds * 1000).toISOString()

    const state = stateStore.create({
      userId: user.id,
      institutionName,
      country: normalizedCountry,
    })

    const auth = await provider.startAuthorization({
      institutionName,
      country: normalizedCountry,
      state,
      redirectUrl: serverRedirectUrl,
      validUntil,
    })

    req.log.info(
      { userId: user.id, institution: institutionName, country: normalizedCountry },
      'Banking authorization initiated',
    )

    return { authorizationUrl: auth.url }
  })

  app.get('/api/banking/callback', async (req, reply) => {
    const parsed = callbackQuerySchema.safeParse(req.query)
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Malformed callback parameters' })
    }

    const { code, state, error } = parsed.data
    if (!state) {
      return reply.code(400).send({ error: 'Missing OAuth state parameter' })
    }

    // Consume state immediately (single-use + expiry check, T3)
    const stateEntry = stateStore.consume(state)
    if (!stateEntry) {
      return reply.code(400).send({ error: 'Invalid, expired, or already used OAuth state' })
    }

    if (error || !code) {
      req.log.warn(
        { userId: stateEntry.userId, error: error ?? 'missing_code' },
        'Banking SCA denied or incomplete',
      )
      return reply.redirect(`${config.publicBaseUrl}/settings?tab=banking&status=error`)
    }

    const session = await provider.createSession(code)

    const secretPayload = JSON.stringify({
      sessionId: session.sessionId,
      createdAt: new Date().toISOString(),
    })
    const secretEnc = encryptSecret(secretPayload, config.bankingEncryptionKey)

    await pbClient.upsertConnectionAndAccounts({
      ownerId: stateEntry.userId,
      provider: provider.providerId,
      institutionId: `${stateEntry.country}:${stateEntry.institutionName}`,
      institutionName: session.institutionName || stateEntry.institutionName,
      sessionRef: session.sessionId,
      secretEnc,
      consentExpiresAt: session.consentExpiresAt,
      accounts: session.accounts,
    })

    req.log.info(
      {
        userId: stateEntry.userId,
        institution: stateEntry.institutionName,
        accountsCount: session.accounts.length,
      },
      'Banking connection established',
    )

    return reply.redirect(`${config.publicBaseUrl}/settings?tab=banking&status=connected`)
  })

  app.post('/api/banking/sync', async (req, reply) => {
    const user = await requireAuthenticatedUser(req, reply, pbClient)
    if (!user) return

    const connections = (await pbClient.listConnectionsWithAccounts?.()) ?? []
    const existingTransactions = (await pbClient.listExistingTransactions?.()) ?? []
    const context = (await pbClient.listCategorizationContext?.()) ?? {
      rules: [],
      categories: [],
      fixedExpenses: [],
    }

    const now = new Date()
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

    req.log.info(
      { userId: user.id, inserted: totalInserted, suggestedDuplicates: totalSuggestedDuplicates },
      'Banking sync completed',
    )

    return {
      inserted: totalInserted,
      suggestedDuplicates: totalSuggestedDuplicates,
      errors,
    }
  })

  app.patch<{ Params: { id: string } }>('/api/banking/accounts/:id', async (req, reply) => {
    const user = await requireAuthenticatedUser(req, reply, pbClient)
    if (!user) return

    const parsed = updateAccountBodySchema.safeParse(req.body)
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Invalid account settings payload' })
    }

    await pbClient.updateAccountSettings?.(req.params.id, parsed.data)
    return { updated: true }
  })

  app.delete<{ Params: { id: string } }>('/api/banking/connections/:id', async (req, reply) => {
    const user = await requireAuthenticatedUser(req, reply, pbClient)
    if (!user) return

    const queryParsed = disconnectQuerySchema.safeParse(req.query)
    const purgeTransactions = queryParsed.success && queryParsed.data.purgeTransactions === 'true'

    const conn = await pbClient.getConnectionById?.(req.params.id)
    if (!conn) {
      return reply.code(404).send({ error: 'Connection not found' })
    }

    // T9: Revoke remote session at aggregator AND purge local tokens/connection
    let remoteRevoked = true
    try {
      await provider.closeSession(conn.session_ref)
    } catch {
      remoteRevoked = false
    }

    const purgeResult = (await pbClient.deleteConnectionAndPurge?.(conn.id, {
      purgeTransactions,
    })) ?? { deletedTransactions: 0 }

    req.log.info(
      {
        userId: user.id,
        connectionId: conn.id,
        remoteRevoked,
        purgeTransactions,
        deletedTransactions: purgeResult.deletedTransactions,
      },
      'Banking connection disconnected and purged',
    )

    return {
      disconnected: true,
      remoteRevoked,
      deletedTransactions: purgeResult.deletedTransactions,
    }
  })

  app.post<{ Params: { id: string } }>('/api/banking/dedup/:id/resolve', async (req, reply) => {
    const user = await requireAuthenticatedUser(req, reply, pbClient)
    if (!user) return

    const parsed = dedupResolveBodySchema.safeParse(req.body)
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Invalid dedup resolution action' })
    }

    await pbClient.resolveDedupSuggestion?.(req.params.id, parsed.data.action)
    return { resolved: true }
  })
}
