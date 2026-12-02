import Fastify, { type FastifyInstance } from 'fastify'
import rateLimit from '@fastify/rate-limit'
import type { Writable } from 'node:stream'
import type { SidecarConfig } from './config.js'
import { createLoggerOptions } from './logger.js'
import { OAuthStateStore } from './oauthStateStore.js'
import type { PocketBaseServiceClient } from './pocketbaseClient.js'
import type { BankProvider } from './providers/bankProvider.js'
import { registerBankingRoutes } from './routes/banking.js'
import type { AccountQuotaTracker, ConnectionCircuitBreaker } from './sync/transactionSync.js'

export interface BuildServerDependencies {
  readonly provider?: BankProvider
  readonly pbClient?: PocketBaseServiceClient
  readonly stateStore?: OAuthStateStore
  readonly quotaTracker?: AccountQuotaTracker
  readonly circuitBreaker?: ConnectionCircuitBreaker
  readonly logStream?: Writable
  readonly rateLimitMax?: number
  readonly rateLimitTimeWindowMs?: number
}

export function buildServer(
  config: SidecarConfig,
  deps: BuildServerDependencies = {},
): FastifyInstance {
  const loggerOptions = createLoggerOptions(config.logLevel)
  const app = Fastify({
    logger: deps.logStream ? { ...loggerOptions, stream: deps.logStream } : loggerOptions,
  })

  void app.register(rateLimit, {
    max: deps.rateLimitMax ?? 30,
    timeWindow: deps.rateLimitTimeWindowMs ?? 60_000,
    allowList: (req) => req.url === '/health',
  })

  app.get('/health', async () => {
    const base = {
      status: 'ok' as const,
      bankingEnabled: config.bankingEnabled,
      timestamp: new Date().toISOString(),
    }

    if (config.bankingEnabled) {
      return {
        ...base,
        environment: config.enableBankingEnv,
      }
    }

    return base
  })

  if (config.bankingEnabled && deps.provider && deps.pbClient) {
    const provider = deps.provider
    const pbClient = deps.pbClient
    const stateStore = deps.stateStore ?? new OAuthStateStore()
    void app.register(async (scopedApp) => {
      registerBankingRoutes(scopedApp, {
        config,
        provider,
        pbClient,
        stateStore,
        quotaTracker: deps.quotaTracker,
        circuitBreaker: deps.circuitBreaker,
      })
    })
  }

  return app
}
