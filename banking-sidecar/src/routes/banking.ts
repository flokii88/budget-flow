import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import type { EnabledBankingConfig } from '../config.js'
import { encryptSecret } from '../crypto.js'
import type { OAuthStateStore } from '../oauthStateStore.js'
import type { PocketBaseServiceClient, AuthenticatedUser } from '../pocketbaseClient.js'
import type { BankProvider } from '../providers/bankProvider.js'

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

export interface RegisterBankingRoutesDeps {
  readonly config: EnabledBankingConfig
  readonly provider: BankProvider
  readonly pbClient: PocketBaseServiceClient
  readonly stateStore: OAuthStateStore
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

  app.post('/api/banking/connect', async (req, reply) => {
    const user = await requireAuthenticatedUser(req, reply, pbClient)
    if (!user) return

    // Explicitly validate only allowed fields — any client redirect_uri / redirect_url is ignored (T4)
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
      {
        userId: user.id,
        institution: institutionName,
        country: normalizedCountry,
      },
      'Banking authorization initiated',
    )

    return {
      authorizationUrl: auth.url,
    }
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
      req.log.warn({ userId: stateEntry.userId, error: error ?? 'missing_code' }, 'Banking SCA denied or incomplete')
      return reply.redirect(`${config.publicBaseUrl}/settings?tab=banking&status=error`)
    }

    const session = await provider.createSession(code)

    // Encrypt sensitive session reference payload with AES-256-GCM before persisting (T7)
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
}
