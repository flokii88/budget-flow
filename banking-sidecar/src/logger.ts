import type { LoggerOptions } from 'pino'

export const REDACT_PATHS: readonly string[] = [
  'req.headers.authorization',
  'req.headers.cookie',
  '*.authorization',
  '*.token',
  '*.access_token',
  '*.refresh_token',
  '*.secret',
  '*.secret_enc',
  '*.password',
  '*.privateKey',
  '*.private_key',
  '*.iban',
  '*.IBAN',
  '*.bankingEncryptionKey',
  '*.pocketbaseAdminPassword',
]

export function createLoggerOptions(
  level: 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent',
): LoggerOptions {
  return {
    level,
    redact: {
      paths: [...REDACT_PATHS],
      censor: '[REDACTED]',
    },
  }
}
