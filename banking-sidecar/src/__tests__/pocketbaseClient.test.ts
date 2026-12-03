import { describe, it, expect, vi } from 'vitest'
import { HttpPocketBaseServiceClient } from '../pocketbaseClient.js'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function makeJwt(expSeconds: number): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url')
  const payload = Buffer.from(JSON.stringify({ id: 'su_1', type: 'auth', exp: expSeconds })).toString(
    'base64url',
  )
  return `${header}.${payload}.signature`
}

describe('HttpPocketBaseServiceClient superuser token lifecycle', () => {
  it('re-authenticates on HTTP 403 (PocketBase expired superuser token) during upsertConnectionAndAccounts', async () => {
    let authCalls = 0

    const fetchMock = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/api/collections/_superusers/auth-with-password')) {
        authCalls += 1
        return jsonResponse({ token: authCalls === 1 ? 'expired-token' : 'fresh-token' })
      }

      const authHeader = (init?.headers as Record<string, string> | undefined)?.Authorization
      if (authHeader === 'Bearer expired-token') {
        // PocketBase returns 403 Forbidden (not 401) for expired tokens on superuser-only collections
        return jsonResponse({ status: 403, message: 'Only superusers can perform this action.' }, 403)
      }

      if (url.endsWith('/api/collections/bank_connections/records') && init?.method === 'POST') {
        return jsonResponse({ id: 'conn_new' }, 200)
      }
      if (url.includes('/api/collections/bank_accounts/records?filter=')) {
        return jsonResponse({ items: [] }, 200)
      }
      if (url.endsWith('/api/collections/bank_accounts/records') && init?.method === 'POST') {
        return jsonResponse({ id: 'acc_new' }, 200)
      }
      return jsonResponse({}, 404)
    })

    const client = new HttpPocketBaseServiceClient({
      baseUrl: 'http://pb:8090',
      adminEmail: 'admin@example.com',
      adminPassword: 'secret',
      fetchImpl: fetchMock,
    })

    const result = await client.upsertConnectionAndAccounts({
      ownerId: 'user_1',
      provider: 'enablebanking',
      institutionId: 'FR:BoursoBank',
      institutionName: 'BoursoBank',
      sessionRef: 'sess_123',
      secretEnc: 'v1:enc',
      consentExpiresAt: '2026-12-31T00:00:00Z',
      accounts: [
        {
          accountUid: 'uid_1',
          identificationHash: 'hash_1',
          ibanMasked: 'FR76****1234',
          label: 'Compte Courant',
          currency: 'EUR',
        },
      ],
    })

    expect(result).toEqual({ connectionId: 'conn_new' })
    expect(authCalls).toBe(2)
  })

  it('re-authenticates on HTTP 403 and deduplicates concurrent refresh during listConnectionsWithAccounts', async () => {
    let authCalls = 0

    const fetchMock = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/api/collections/_superusers/auth-with-password')) {
        authCalls += 1
        return jsonResponse({ token: authCalls === 1 ? 'expired-token' : 'fresh-token' })
      }

      const authHeader = (init?.headers as Record<string, string> | undefined)?.Authorization
      if (authHeader === 'Bearer expired-token') {
        return jsonResponse({ status: 403, message: 'Only superusers can perform this action.' }, 403)
      }

      if (url.includes('/api/collections/bank_connections/records')) {
        return jsonResponse({
          items: [
            {
              id: 'conn_1',
              owner: 'user_1',
              provider: 'enablebanking',
              institution_id: 'FR:BoursoBank',
              institution_name: 'BoursoBank',
              session_ref: 'sess_1',
              secret_enc: 'v1:enc',
              status: 'active',
              consent_expires_at: '2026-12-31T00:00:00Z',
              last_sync_at: '',
              last_error: '',
            },
          ],
        })
      }
      if (url.includes('/api/collections/bank_accounts/records')) {
        return jsonResponse({
          items: [
            {
              id: 'acc_1',
              connection: 'conn_1',
              identification_hash: 'hash_1',
              account_uid: 'uid_1',
              iban_masked: 'FR76****1234',
              label: 'Compte Courant',
              currency: 'EUR',
              sync_enabled: true,
              import_from: '',
            },
          ],
        })
      }
      return jsonResponse({}, 404)
    })

    const client = new HttpPocketBaseServiceClient({
      baseUrl: 'http://pb:8090',
      adminEmail: 'admin@example.com',
      adminPassword: 'secret',
      fetchImpl: fetchMock,
    })

    const connections = await client.listConnectionsWithAccounts()
    expect(connections).toHaveLength(1)
    expect(connections[0]?.id).toBe('conn_1')
    expect(connections[0]?.accounts).toHaveLength(1)
    // 1 initial auth + 1 deduplicated refresh (not 2!)
    expect(authCalls).toBe(2)
  })

  it('proactively refreshes an expired JWT before sending requests', async () => {
    let authCalls = 0
    const expiredJwt = makeJwt(Math.floor(Date.now() / 1000) - 10)
    const validJwt = makeJwt(Math.floor(Date.now() / 1000) + 3600)
    const seenAuthHeaders: string[] = []

    const fetchMock = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/api/collections/_superusers/auth-with-password')) {
        authCalls += 1
        return jsonResponse({ token: authCalls === 1 ? expiredJwt : validJwt })
      }

      const authHeader = (init?.headers as Record<string, string> | undefined)?.Authorization ?? ''
      seenAuthHeaders.push(authHeader)

      if (url.includes('/api/collections/bank_connections/records')) {
        return jsonResponse({ items: [] })
      }
      if (url.includes('/api/collections/bank_accounts/records')) {
        return jsonResponse({ items: [] })
      }
      return jsonResponse({}, 404)
    })

    const client = new HttpPocketBaseServiceClient({
      baseUrl: 'http://pb:8090',
      adminEmail: 'admin@example.com',
      adminPassword: 'secret',
      fetchImpl: fetchMock,
    })

    // First call gets expiredJwt from auth endpoint (deduplicated to 1 auth call)
    await client.listConnectionsWithAccounts()
    expect(authCalls).toBe(1)
    // Second call should detect expiredJwt proactively and re-authenticate before fetching
    await client.listConnectionsWithAccounts()

    expect(authCalls).toBe(2)
    expect(seenAuthHeaders.slice(-2)).toEqual([`Bearer ${validJwt}`, `Bearer ${validJwt}`])
  })

  it('throws instead of silently returning [] when listConnectionsWithAccounts fails even after retry', async () => {
    const fetchMock = vi.fn().mockImplementation(async (url: string) => {
      if (url.endsWith('/api/collections/_superusers/auth-with-password')) {
        return jsonResponse({ token: 'some-token' })
      }
      return jsonResponse({ status: 403, message: 'Forbidden' }, 403)
    })

    const client = new HttpPocketBaseServiceClient({
      baseUrl: 'http://pb:8090',
      adminEmail: 'admin@example.com',
      adminPassword: 'secret',
      fetchImpl: fetchMock,
    })

    await expect(client.listConnectionsWithAccounts()).rejects.toThrow(
      /Failed to fetch bank_connections \(HTTP 403\)/,
    )
  })
})
