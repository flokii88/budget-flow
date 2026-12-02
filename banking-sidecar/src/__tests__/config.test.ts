import { describe, it, expect } from 'vitest'
import { parseConfig, ConfigError } from '../config.js'

const VALID_HEX_KEY = 'a'.repeat(64)

const VALID_ENABLED_ENV: Record<string, string> = {
  BANKING_ENABLED: 'true',
  HOST: '127.0.0.1',
  PORT: '3001',
  LOG_LEVEL: 'info',
  PUBLIC_BASE_URL: 'https://budget.example.com',
  BANKING_ENCRYPTION_KEY: VALID_HEX_KEY,
  POCKETBASE_URL: 'http://pocketbase:8090',
  POCKETBASE_ADMIN_EMAIL: 'service@example.com',
  POCKETBASE_ADMIN_PASSWORD: 'super-secret-password',
  ENABLE_BANKING_ENV: 'SANDBOX',
  ENABLE_BANKING_APP_ID: 'app-id-123',
  ENABLE_BANKING_PRIVATE_KEY_PATH: '/run/secrets/enable_banking.pem',
}

describe('parseConfig', () => {
  it('defaults to BANKING_ENABLED=false and starts without secrets', () => {
    const cfg = parseConfig({})
    expect(cfg.bankingEnabled).toBe(false)
    expect(cfg.port).toBe(3001)
    expect(cfg.host).toBe('0.0.0.0')
    expect(cfg.logLevel).toBe('info')
  })

  it('accepts a valid enabled configuration (SANDBOX)', () => {
    const cfg = parseConfig(VALID_ENABLED_ENV)
    expect(cfg.bankingEnabled).toBe(true)
    if (cfg.bankingEnabled) {
      expect(cfg.publicBaseUrl).toBe('https://budget.example.com')
      expect(cfg.enableBankingEnv).toBe('SANDBOX')
      expect(cfg.enableBankingAppId).toBe('app-id-123')
      expect(cfg.syncIntervalHours).toBe(12)
    }
  })

  it('allows overriding BANKING_SYNC_INTERVAL_HOURS within valid bounds', () => {
    const cfg = parseConfig({
      ...VALID_ENABLED_ENV,
      BANKING_SYNC_INTERVAL_HOURS: '6',
    })
    expect(cfg.bankingEnabled).toBe(true)
    if (cfg.bankingEnabled) {
      expect(cfg.syncIntervalHours).toBe(6)
    }

    expect(() =>
      parseConfig({
        ...VALID_ENABLED_ENV,
        BANKING_SYNC_INTERVAL_HOURS: '0',
      }),
    ).toThrow(ConfigError)
  })

  it('T12: refuses to start when BANKING_ENABLED=true and PUBLIC_BASE_URL is not HTTPS', () => {
    expect(() =>
      parseConfig({
        ...VALID_ENABLED_ENV,
        PUBLIC_BASE_URL: 'http://budget.example.com',
      }),
    ).toThrow(ConfigError)
  })

  it('T12: refuses to start when BANKING_ENABLED=true and BANKING_ENCRYPTION_KEY is missing', () => {
    const env = { ...VALID_ENABLED_ENV }
    delete env.BANKING_ENCRYPTION_KEY
    expect(() => parseConfig(env)).toThrow(ConfigError)
  })

  it('T12: refuses to start when BANKING_ENCRYPTION_KEY is not 64 hex chars', () => {
    expect(() =>
      parseConfig({
        ...VALID_ENABLED_ENV,
        BANKING_ENCRYPTION_KEY: 'too-short',
      }),
    ).toThrow(ConfigError)

    expect(() =>
      parseConfig({
        ...VALID_ENABLED_ENV,
        BANKING_ENCRYPTION_KEY: 'z'.repeat(64),
      }),
    ).toThrow(ConfigError)
  })

  it('T12: refuses to start when Enable Banking credentials or env are missing/invalid', () => {
    const missingAppId = { ...VALID_ENABLED_ENV }
    delete missingAppId.ENABLE_BANKING_APP_ID
    expect(() => parseConfig(missingAppId)).toThrow(ConfigError)

    expect(() =>
      parseConfig({
        ...VALID_ENABLED_ENV,
        ENABLE_BANKING_ENV: 'STAGING',
      }),
    ).toThrow(ConfigError)
  })

  it('T12: refuses to start when PocketBase service credentials are missing', () => {
    const missingPb = { ...VALID_ENABLED_ENV }
    delete missingPb.POCKETBASE_ADMIN_PASSWORD
    expect(() => parseConfig(missingPb)).toThrow(ConfigError)
  })

  it('never leaks secret values in ConfigError messages', () => {
    const badEnv = {
      ...VALID_ENABLED_ENV,
      PUBLIC_BASE_URL: 'http://insecure.local',
      BANKING_ENCRYPTION_KEY: VALID_HEX_KEY,
      POCKETBASE_ADMIN_PASSWORD: 'my-ultra-secret-password-999',
    }
    try {
      parseConfig(badEnv)
      expect.unreachable('should have thrown ConfigError')
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError)
      const msg = (err as Error).message
      expect(msg).not.toContain(VALID_HEX_KEY)
      expect(msg).not.toContain('my-ultra-secret-password-999')
    }
  })
})
