import { z } from 'zod'

const HEX_256_BIT_REGEX = /^[0-9a-fA-F]{64}$/

const baseEnvSchema = z.object({
  BANKING_ENABLED: z.enum(['true', 'false']).default('false'),
  HOST: z.string().min(1).default('0.0.0.0'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3001),
  LOG_LEVEL: z
    .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
    .default('info'),
})

const enabledEnvSchema = baseEnvSchema.extend({
  BANKING_ENABLED: z.literal('true'),
  PUBLIC_BASE_URL: z
    .string()
    .url()
    .refine((val) => val.startsWith('https://'), {
      message: 'PUBLIC_BASE_URL must use HTTPS when BANKING_ENABLED=true',
    }),
  BANKING_ENCRYPTION_KEY: z
    .string()
    .regex(
      HEX_256_BIT_REGEX,
      'BANKING_ENCRYPTION_KEY must be a 64-character hex string (256 bits)',
    ),
  POCKETBASE_URL: z.string().url(),
  POCKETBASE_ADMIN_EMAIL: z.string().email(),
  POCKETBASE_ADMIN_PASSWORD: z.string().min(1),
  ENABLE_BANKING_ENV: z.enum(['SANDBOX', 'PRODUCTION']),
  ENABLE_BANKING_APP_ID: z.string().min(1),
  ENABLE_BANKING_PRIVATE_KEY_PATH: z.string().min(1),
  BANKING_SYNC_INTERVAL_HOURS: z.coerce.number().int().min(1).max(168).default(12),
})

export interface DisabledBankingConfig {
  readonly bankingEnabled: false
  readonly host: string
  readonly port: number
  readonly logLevel: 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent'
}

export interface EnabledBankingConfig {
  readonly bankingEnabled: true
  readonly host: string
  readonly port: number
  readonly logLevel: 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent'
  readonly publicBaseUrl: string
  readonly bankingEncryptionKey: string
  readonly pocketbaseUrl: string
  readonly pocketbaseAdminEmail: string
  readonly pocketbaseAdminPassword: string
  readonly enableBankingEnv: 'SANDBOX' | 'PRODUCTION'
  readonly enableBankingAppId: string
  readonly enableBankingPrivateKeyPath: string
  readonly syncIntervalHours: number
}

export type SidecarConfig = DisabledBankingConfig | EnabledBankingConfig

export class ConfigError extends Error {
  public readonly issues: readonly string[]

  constructor(issues: readonly string[]) {
    super(`Invalid banking-sidecar configuration:\n- ${issues.join('\n- ')}`)
    this.name = 'ConfigError'
    this.issues = issues
  }
}

function formatZodIssues(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const field = issue.path.length > 0 ? issue.path.join('.') : 'env'
    return `${field}: ${issue.message}`
  })
}

export function parseConfig(env: Record<string, string | undefined>): SidecarConfig {
  const baseResult = baseEnvSchema.safeParse(env)
  if (!baseResult.success) {
    throw new ConfigError(formatZodIssues(baseResult.error))
  }

  if (baseResult.data.BANKING_ENABLED === 'false') {
    return {
      bankingEnabled: false,
      host: baseResult.data.HOST,
      port: baseResult.data.PORT,
      logLevel: baseResult.data.LOG_LEVEL,
    }
  }

  const enabledResult = enabledEnvSchema.safeParse(env)
  if (!enabledResult.success) {
    throw new ConfigError(formatZodIssues(enabledResult.error))
  }

  const data = enabledResult.data
  return {
    bankingEnabled: true,
    host: data.HOST,
    port: data.PORT,
    logLevel: data.LOG_LEVEL,
    publicBaseUrl: data.PUBLIC_BASE_URL.replace(/\/+$/, ''),
    bankingEncryptionKey: data.BANKING_ENCRYPTION_KEY,
    pocketbaseUrl: data.POCKETBASE_URL.replace(/\/+$/, ''),
    pocketbaseAdminEmail: data.POCKETBASE_ADMIN_EMAIL,
    pocketbaseAdminPassword: data.POCKETBASE_ADMIN_PASSWORD,
    enableBankingEnv: data.ENABLE_BANKING_ENV,
    enableBankingAppId: data.ENABLE_BANKING_APP_ID,
    enableBankingPrivateKeyPath: data.ENABLE_BANKING_PRIVATE_KEY_PATH,
    syncIntervalHours: data.BANKING_SYNC_INTERVAL_HOURS,
  }
}
