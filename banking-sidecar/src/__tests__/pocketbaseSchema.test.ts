import { describe, it, expect, vi } from 'vitest'
import { HttpPocketBaseServiceClient } from '../pocketbaseClient.js'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

describe('HttpPocketBaseServiceClient.ensureBankingSchema (auto-migration)', () => {
  it('creates bank_connections (locked null rules), bank_accounts, and patches transactions additively', async () => {
    const calls: Array<{ method: string; url: string; body?: unknown }> = []

    const fetchMock = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET'
      const body = init?.body ? JSON.parse(String(init.body)) : undefined
      calls.push({ method, url, body })

      if (url.endsWith('/api/collections/_superusers/auth-with-password')) {
        return jsonResponse({ token: 'admin-jwt' })
      }
      if (url.endsWith('/api/collections/users') && method === 'GET') {
        return jsonResponse({ id: 'col_users_id', name: 'users', fields: [] })
      }
      if (url.endsWith('/api/collections/bank_connections') && method === 'GET') {
        return jsonResponse({ message: 'Not found' }, 404)
      }
      if (url.endsWith('/api/collections') && method === 'POST' && body?.name === 'bank_connections') {
        return jsonResponse({ id: 'col_bc_id', name: 'bank_connections' }, 200)
      }
      if (url.endsWith('/api/collections/bank_accounts') && method === 'GET') {
        return jsonResponse({ message: 'Not found' }, 404)
      }
      if (url.endsWith('/api/collections') && method === 'POST' && body?.name === 'bank_accounts') {
        return jsonResponse({ id: 'col_ba_id', name: 'bank_accounts' }, 200)
      }
      if (url.endsWith('/api/collections/transactions') && method === 'GET') {
        return jsonResponse({
          id: 'col_tx_id',
          name: 'transactions',
          fields: [{ name: 'date', type: 'text' }, { name: 'debit', type: 'number' }],
          indexes: [],
        })
      }
      if (url.endsWith('/api/collections/transactions') && method === 'PATCH') {
        return jsonResponse({ id: 'col_tx_id', name: 'transactions' }, 200)
      }
      return jsonResponse({}, 404)
    })

    const client = new HttpPocketBaseServiceClient({
      baseUrl: 'http://pb:8090',
      adminEmail: 'admin@example.com',
      adminPassword: 'secret',
      fetchImpl: fetchMock,
    })

    await client.ensureBankingSchema()

    const createBc = calls.find(
      (c) => c.method === 'POST' && c.url.endsWith('/api/collections') && (c.body as { name?: string })?.name === 'bank_connections',
    )
    expect(createBc).toBeDefined()
    const bcBody = createBc?.body as Record<string, unknown>
    expect(bcBody.listRule).toBeNull()
    expect(bcBody.viewRule).toBeNull()
    expect(bcBody.createRule).toBeNull()
    expect(bcBody.updateRule).toBeNull()
    expect(bcBody.deleteRule).toBeNull()

    const createBa = calls.find(
      (c) => c.method === 'POST' && c.url.endsWith('/api/collections') && (c.body as { name?: string })?.name === 'bank_accounts',
    )
    expect(createBa).toBeDefined()

    const patchTx = calls.find(
      (c) => c.method === 'PATCH' && c.url.endsWith('/api/collections/transactions'),
    )
    expect(patchTx).toBeDefined()
    const txFields = ((patchTx?.body as { fields?: Array<{ name: string }> })?.fields ?? []).map(
      (f) => f.name,
    )
    // Existing fields preserved + new banking fields added
    expect(txFields).toContain('date')
    expect(txFields).toContain('debit')
    expect(txFields).toContain('source')
    expect(txFields).toContain('external_id')
    expect(txFields).toContain('bank_account')
    expect(txFields).toContain('booking_date')
    expect(txFields).toContain('dedup_state')
  })

  it('is 100% idempotent when collections and fields already exist', async () => {
    const writeCalls: string[] = []

    const fetchMock = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET'
      if (method === 'POST' && !url.includes('auth-with-password')) {
        writeCalls.push(`${method} ${url}`)
      }
      if (method === 'PATCH') {
        writeCalls.push(`${method} ${url}`)
      }

      if (url.endsWith('/api/collections/_superusers/auth-with-password')) {
        return jsonResponse({ token: 'admin-jwt' })
      }
      if (url.endsWith('/api/collections/users')) {
        return jsonResponse({ id: 'col_users_id', name: 'users', fields: [] })
      }
      if (url.endsWith('/api/collections/bank_connections')) {
        return jsonResponse({ id: 'col_bc_id', name: 'bank_connections', fields: [] })
      }
      if (url.endsWith('/api/collections/bank_accounts')) {
        return jsonResponse({ id: 'col_ba_id', name: 'bank_accounts', fields: [] })
      }
      if (url.endsWith('/api/collections/transactions')) {
        return jsonResponse({
          id: 'col_tx_id',
          name: 'transactions',
          fields: [
            { name: 'date' },
            { name: 'source' },
            { name: 'external_id' },
            { name: 'bank_account' },
            { name: 'booking_date' },
            { name: 'status' },
            { name: 'raw_hash' },
            { name: 'dedup_state' },
          ],
          indexes: [
            "CREATE UNIQUE INDEX idx_tx_bank_account_external_id ON transactions (bank_account, external_id) WHERE external_id != ''",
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

    await client.ensureBankingSchema()
    expect(writeCalls).toHaveLength(0)
  })
})
