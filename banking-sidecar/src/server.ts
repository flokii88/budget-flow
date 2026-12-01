import Fastify, { type FastifyInstance } from 'fastify'
import type { SidecarConfig } from './config.js'
import { createLoggerOptions } from './logger.js'

export function buildServer(config: SidecarConfig): FastifyInstance {
  const app = Fastify({
    logger: createLoggerOptions(config.logLevel),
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

  return app
}
