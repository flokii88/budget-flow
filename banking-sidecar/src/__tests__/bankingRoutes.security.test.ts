import { describe, it, expect, vi, afterEach } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { Writable } from 'node:stream'
import type { FastifyInstance } from 'fastify'
import { buildServer } from '../server.js'
import { parseConfig, type EnabledBankingConfig } from '../config.js'
import { OAuthStateStore } from '../oauthStateStore.js'
import type { BankProvider } from '../providers/bankProvider.js'
import type { PocketBaseServiceClient } from '../pocketbaseClient.js'

const TEST_ENCRYPTION_KEY = 'c'.repeat(64)

function makeEnabledConfig(): EnabledBankingConfig {
  const cfg = parseConfig({
    BANKING_ENABLED: 'true',
    LOG_LEVEL: 'silent',
    PUBLIC_BASE_URL: 'https://budget.example.com',
    BANKING_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY,
    POCKETBASE_URL: 'http://pocketbase:8090',
    POCKETBASE_ADMIN_EMAIL: 'service@example.com',
    POCKETBASE_ADMIN_PASSWORD: 'test-only-admin-password',
    ENABLE_BANKING_ENV: 'SANDBOX',
    ENABLE_BANKING_APP_ID: 'app-test-1',
    ENABLE_BANKING_PRIVATE_KEY_PATH: '/run/secrets/test.pem',
  })
  if (!cfg.bankingEnabled) throw new Error('Expected enabled config')
  return cfg
}

function makeMockProvider(): BankProvider {
  return {
    providerId: 'enablebanking',
    listInstitutions: vi.fn().mockResolvedValue([
      {
        id: 'FI:Mock ASPSP',
        name: 'Mock ASPSP',
        country: 'FI',
        maximumConsentValiditySeconds: 15552000,
      },
    ]),
    startAuthorization: vi.fn().mockResolvedValue({
      url: 'https://bank.example/sca',
      authorizationId: 'auth-1',
    }),
    createSession: vi.fn().mockResolvedValue({
      sessionId: 'sess-secret-999',
      institutionName: 'Mock ASPSP',
      country: 'FI',
      consentExpiresAt: '2027-05-01T00:00:00Z',
      accounts: [
        {
          accountUid: 'uid-1',
          identificationHash: 'hash-1',
          ibanMasked: '****0189',
          label: 'Compte Courant',
          currency: 'EUR',
        },
      ],
    }),
    closeSession: vi.fn().mockResolvedValue(undefined),
    fetchTransactions: vi.fn().mockResolvedValue({ transactions: [] }),
    verifyApplicationEnvironment: vi.fn().mockResolvedValue(undefined),
  }
}

function makeMockPbClient(): PocketBaseServiceClient {
  return {
    verifyUserToken: vi.fn().mockImplementation(async (token: string) => {
      if (token === 'valid-pb-user-token') {
        return { id: 'user-1', email: 'alice@example.com' }
      }
      return null
    }),
    upsertConnectionAndAccounts: vi.fn().mockResolvedValue({ connectionId: 'conn-1' }),
    listConnectionsWithAccounts: vi.fn().mockResolvedValue([
      {
        id: 'conn-1',
        owner: 'user-1',
        provider: 'enablebanking',
        institution_id: 'FI:Mock ASPSP',
        institution_name: 'Mock ASPSP',
        session_ref: 'sess-secret-999',
        secret_enc: 'v1:encrypted-secret-blob',
        status: 'active',
        consent_expires_at: '2027-05-01T00:00:00Z',
        last_sync_at: '2026-11-20T10:00:00Z',
        last_error: '',
        accounts: [
          {
            id: 'acc-1',
            connection: 'conn-1',
            identification_hash: 'hash-1',
            account_uid: 'uid-1',
            iban_masked: '****0189',
            label: 'Compte Courant',
            currency: 'EUR',
            sync_enabled: true,
            import_from: '2026-11-01',
          },
        ],
      },
    ]),
    getConnectionById: vi.fn().mockResolvedValue({
      id: 'conn-1',
      owner: 'user-1',
      provider: 'enablebanking',
      institution_id: 'FI:Mock ASPSP',
      institution_name: 'Mock ASPSP',
      session_ref: 'sess-secret-999',
      secret_enc: 'v1:encrypted-secret-blob',
      status: 'active',
      consent_expires_at: '2027-05-01T00:00:00Z',
      last_sync_at: '',
      last_error: '',
      accounts: [],
    }),
    deleteConnectionAndPurge: vi.fn().mockResolvedValue({ deletedTransactions: 3 }),
  }
}

describe('Phase 1 Security Tests (T1, T2, T3, T4, T6, T10)', () => {
  let app: FastifyInstance | null = null

  afterEach(async () => {
    if (app) {
      await app.close()
      app = null
    }
  })

  it('T1: migration locks bank_connections with null API rules and hidden secret_enc', () => {
    const migrationPath = path.resolve(
      process.cwd(),
      '..',
      'pb_migrations',
      '1764624000_add_banking_collections.js',
    )
    const content = fs.readFileSync(migrationPath, 'utf8')
    expect(content).toContain('name: "bank_connections"')
    expect(content).toContain('listRule: null')
    expect(content).toContain('viewRule: null')
    expect(content).toContain('createRule: null')
    expect(content).toContain('updateRule: null')
    expect(content).toContain('deleteRule: null')
    expect(content).toContain('name: "secret_enc"')
    expect(content).toContain('hidden: true')
  })

  it('T2: rejects unauthenticated requests with 401 on all protected routes', async () => {
    app = buildServer(makeEnabledConfig(), {
      provider: makeMockProvider(),
      pbClient: makeMockPbClient(),
    })

    const routes: Array<{
      method: 'GET' | 'POST'
      url: string
      payload?: Record<string, unknown>
    }> = [
      { method: 'GET', url: '/api/banking/status' },
      { method: 'GET', url: '/api/banking/aspsps?country=FR' },
      {
        method: 'POST',
        url: '/api/banking/connect',
        payload: { institutionName: 'Mock ASPSP', country: 'FI' },
      },
    ]

    for (const r of routes) {
      const noHeader = await app.inject({ method: r.method, url: r.url, payload: r.payload })
      expect(noHeader.statusCode).toBe(401)

      const badToken = await app.inject({
        method: r.method,
        url: r.url,
        headers: { authorization: 'Bearer invalid-token' },
        payload: r.payload,
      })
      expect(badToken.statusCode).toBe(401)
    }
  })

  it('T4: ignores client-supplied redirect_uri and enforces server PUBLIC_BASE_URL', async () => {
    const provider = makeMockProvider()
    app = buildServer(makeEnabledConfig(), {
      provider,
      pbClient: makeMockPbClient(),
    })

    const res = await app.inject({
      method: 'POST',
      url: '/api/banking/connect',
      headers: { authorization: 'Bearer valid-pb-user-token' },
      payload: {
        institutionName: 'Mock ASPSP',
        country: 'FI',
        redirect_uri: 'https://evil.attacker.com/steal',
        redirect_url: 'https://evil.attacker.com/steal',
      },
    })

    expect(res.statusCode).toBe(200)
    expect(provider.startAuthorization).toHaveBeenCalledTimes(1)
    const callArg = vi.mocked(provider.startAuthorization).mock.calls[0]?.[0]
    expect(callArg?.redirectUrl).toBe('https://budget.example.com/api/banking/callback')
  })

  it('T3: callback rejects missing, unknown, expired, or replayed OAuth state', async () => {
    const provider = makeMockProvider()
    const pbClient = makeMockPbClient()
    let nowMs = 1_700_000_000_000
    const stateStore = new OAuthStateStore({ ttlMs: 10 * 60 * 1000, now: () => nowMs })

    app = buildServer(makeEnabledConfig(), {
      provider,
      pbClient,
      stateStore,
    })

    // Missing state
    const missing = await app.inject({ method: 'GET', url: '/api/banking/callback?code=abc' })
    expect(missing.statusCode).toBe(400)

    // Unknown state
    const unknown = await app.inject({
      method: 'GET',
      url: '/api/banking/callback?code=abc&state=unknown-state-123',
    })
    expect(unknown.statusCode).toBe(400)

    // Create a valid state via /connect
    const connectRes = await app.inject({
      method: 'POST',
      url: '/api/banking/connect',
      headers: { authorization: 'Bearer valid-pb-user-token' },
      payload: { institutionName: 'Mock ASPSP', country: 'FI' },
    })
    expect(connectRes.statusCode).toBe(200)
    const state = vi.mocked(provider.startAuthorization).mock.calls[0]?.[0]?.state
    expect(state).toBeTruthy()
    expect((state ?? '').length).toBeGreaterThanOrEqual(32)

    // First callback succeeds and stores encrypted secret
    const firstCb = await app.inject({
      method: 'GET',
      url: `/api/banking/callback?code=valid-code&state=${state}`,
    })
    expect(firstCb.statusCode).toBe(302)
    expect(pbClient.upsertConnectionAndAccounts).toHaveBeenCalledTimes(1)
    const saved = vi.mocked(pbClient.upsertConnectionAndAccounts).mock.calls[0]?.[0]
    expect(saved?.secretEnc).not.toContain('sess-secret-999')

    // Replay of same state MUST fail
    const replayCb = await app.inject({
      method: 'GET',
      url: `/api/banking/callback?code=valid-code&state=${state}`,
    })
    expect(replayCb.statusCode).toBe(400)
    expect(provider.createSession).toHaveBeenCalledTimes(1)

    // Expired state MUST fail
    await app.inject({
      method: 'POST',
      url: '/api/banking/connect',
      headers: { authorization: 'Bearer valid-pb-user-token' },
      payload: { institutionName: 'Mock ASPSP', country: 'FI' },
    })
    const expiredState = vi.mocked(provider.startAuthorization).mock.calls[1]?.[0]?.state
    nowMs += 11 * 60 * 1000 // advance 11 minutes (> 10 min TTL)
    const expiredCb = await app.inject({
      method: 'GET',
      url: `/api/banking/callback?code=valid-code&state=${expiredState}`,
    })
    expect(expiredCb.statusCode).toBe(400)
  })

  it('T6: logs never contain user token, encryption key, admin password, or session secret', async () => {
    const logChunks: string[] = []
    const logStream = new Writable({
      write(chunk, _encoding, cb) {
        logChunks.push(String(chunk))
        cb()
      },
    })

    const cfg: EnabledBankingConfig = { ...makeEnabledConfig(), logLevel: 'debug' }
    const provider = makeMockProvider()
    app = buildServer(cfg, {
      provider,
      pbClient: makeMockPbClient(),
      logStream,
    })

    await app.inject({
      method: 'POST',
      url: '/api/banking/connect',
      headers: { authorization: 'Bearer valid-pb-user-token' },
      payload: { institutionName: 'Mock ASPSP', country: 'FI' },
    })
    const state = vi.mocked(provider.startAuthorization).mock.calls[0]?.[0]?.state

    await app.inject({
      method: 'GET',
      url: `/api/banking/callback?code=oauth-secret-code&state=${state}`,
    })

    const allLogs = logChunks.join('\n')
    expect(allLogs.length).toBeGreaterThan(0)
    expect(allLogs).not.toContain('valid-pb-user-token')
    expect(allLogs).not.toContain(TEST_ENCRYPTION_KEY)
    expect(allLogs).not.toContain('test-only-admin-password')
    expect(allLogs).not.toContain('sess-secret-999')
    expect(allLogs).not.toContain('FR7630006000011234567890189')
  })

  it('T10: enforces rate limiting (429) on sensitive banking routes', async () => {
    app = buildServer(makeEnabledConfig(), {
      provider: makeMockProvider(),
      pbClient: makeMockPbClient(),
      rateLimitMax: 2,
    })

    const r1 = await app.inject({
      method: 'POST',
      url: '/api/banking/connect',
      headers: { authorization: 'Bearer valid-pb-user-token' },
      payload: { institutionName: 'Mock ASPSP', country: 'FI' },
    })
    const r2 = await app.inject({
      method: 'POST',
      url: '/api/banking/connect',
      headers: { authorization: 'Bearer valid-pb-user-token' },
      payload: { institutionName: 'Mock ASPSP', country: 'FI' },
    })
    const r3 = await app.inject({
      method: 'POST',
      url: '/api/banking/connect',
      headers: { authorization: 'Bearer valid-pb-user-token' },
      payload: { institutionName: 'Mock ASPSP', country: 'FI' },
    })

    expect(r1.statusCode).toBe(200)
    expect(r2.statusCode).toBe(200)
    expect(r3.statusCode).toBe(429)
  })

  it('T9: disconnect revokes remote session at aggregator AND purges local tokens/connection', async () => {
    const provider = makeMockProvider()
    const pbClient = makeMockPbClient()
    app = buildServer(makeEnabledConfig(), { provider, pbClient })

    // Also verify GET /connections never exposes secret_enc or session_ref
    const listRes = await app.inject({
      method: 'GET',
      url: '/api/banking/connections',
      headers: { authorization: 'Bearer valid-pb-user-token' },
    })
    expect(listRes.statusCode).toBe(200)
    expect(listRes.body).not.toContain('v1:encrypted-secret-blob')
    expect(listRes.body).not.toContain('sess-secret-999')

    const delRes = await app.inject({
      method: 'DELETE',
      url: '/api/banking/connections/conn-1?purgeTransactions=true',
      headers: { authorization: 'Bearer valid-pb-user-token' },
    })
    expect(delRes.statusCode).toBe(200)
    expect(provider.closeSession).toHaveBeenCalledWith('sess-secret-999')
    expect(pbClient.deleteConnectionAndPurge).toHaveBeenCalledWith('conn-1', {
      purgeTransactions: true,
    })
  })
})
