import { describe, it, expect, afterEach } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { buildServer } from '../server.js'
import { parseConfig } from '../config.js'

describe('GET /health', () => {
  let app: FastifyInstance | null = null

  afterEach(async () => {
    if (app) {
      await app.close()
      app = null
    }
  })

  it('returns 200 ok with bankingEnabled=false when disabled', async () => {
    const config = parseConfig({ BANKING_ENABLED: 'false', LOG_LEVEL: 'silent' })
    app = buildServer(config)

    const res = await app.inject({
      method: 'GET',
      url: '/health',
    })

    expect(res.statusCode).toBe(200)
    const body = res.json() as { status: string; bankingEnabled: boolean; timestamp: string }
    expect(body.status).toBe('ok')
    expect(body.bankingEnabled).toBe(false)
    expect(typeof body.timestamp).toBe('string')
  })

  it('returns 200 ok with bankingEnabled=true when enabled and valid', async () => {
    const config = parseConfig({
      BANKING_ENABLED: 'true',
      LOG_LEVEL: 'silent',
      PUBLIC_BASE_URL: 'https://budget.example.com',
      BANKING_ENCRYPTION_KEY: 'b'.repeat(64),
      POCKETBASE_URL: 'http://pocketbase:8090',
      POCKETBASE_ADMIN_EMAIL: 'service@example.com',
      POCKETBASE_ADMIN_PASSWORD: 'test-only-password',
      ENABLE_BANKING_ENV: 'SANDBOX',
      ENABLE_BANKING_APP_ID: 'app-id-123',
      ENABLE_BANKING_PRIVATE_KEY_PATH: '/run/secrets/key.pem',
    })
    app = buildServer(config)

    const res = await app.inject({
      method: 'GET',
      url: '/health',
    })

    expect(res.statusCode).toBe(200)
    const body = res.json() as { status: string; bankingEnabled: boolean; environment?: string }
    expect(body.status).toBe('ok')
    expect(body.bankingEnabled).toBe(true)
    expect(body.environment).toBe('SANDBOX')
    // Must never expose secrets
    const raw = res.body
    expect(raw).not.toContain('b'.repeat(64))
    expect(raw).not.toContain('test-only-password')
  })
})
