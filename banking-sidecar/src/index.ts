import fs from 'node:fs'
import { parseConfig, ConfigError } from './config.js'
import { buildServer } from './server.js'
import { EnableBankingProvider } from './providers/enableBanking.js'
import { HttpPocketBaseServiceClient } from './pocketbaseClient.js'
import { AccountQuotaTracker, ConnectionCircuitBreaker } from './sync/transactionSync.js'
import { SyncScheduler } from './sync/scheduler.js'
import { syncAllConnections } from './sync/syncAll.js'

async function main(): Promise<void> {
  let config
  try {
    config = parseConfig(process.env)
  } catch (err) {
    if (err instanceof ConfigError) {
      process.stderr.write(`${err.message}\n`)
      process.exit(1)
    }
    throw err
  }

  let provider: EnableBankingProvider | undefined
  let pbClient: HttpPocketBaseServiceClient | undefined

  if (config.bankingEnabled) {
    let privateKeyPem: string
    try {
      privateKeyPem = fs.readFileSync(config.enableBankingPrivateKeyPath, 'utf8')
    } catch {
      process.stderr.write(
        `Unable to read Enable Banking private key at ${config.enableBankingPrivateKeyPath}\n`,
      )
      process.exit(1)
    }

    provider = new EnableBankingProvider({
      appId: config.enableBankingAppId,
      privateKeyPem,
      environment: config.enableBankingEnv,
    })

    pbClient = new HttpPocketBaseServiceClient({
      baseUrl: config.pocketbaseUrl,
      adminEmail: config.pocketbaseAdminEmail,
      adminPassword: config.pocketbaseAdminPassword,
    })
  }

  const quotaTracker = new AccountQuotaTracker(4)
  const circuitBreaker = new ConnectionCircuitBreaker()

  const app = buildServer(config, { provider, pbClient, quotaTracker, circuitBreaker })

  if (config.bankingEnabled && pbClient) {
    try {
      await pbClient.ensureBankingSchema()
      app.log.info('PocketBase banking schema verified / auto-migrated')
    } catch (err) {
      app.log.error(err, 'Failed to ensure PocketBase banking schema on startup')
      process.exit(1)
    }
  }

  let scheduler: SyncScheduler | undefined
  if (config.bankingEnabled && provider && pbClient) {
    const activeProvider = provider
    const activePbClient = pbClient
    const intervalMs = config.syncIntervalHours * 60 * 60 * 1000
    scheduler = new SyncScheduler({
      intervalMs,
      onTick: async () => {
        const result = await syncAllConnections({
          provider: activeProvider,
          pbClient: activePbClient,
          quotaTracker,
          circuitBreaker,
        })
        app.log.info(
          {
            inserted: result.inserted,
            suggestedDuplicates: result.suggestedDuplicates,
            errorsCount: result.errors.length,
          },
          'Scheduled banking sync completed',
        )
      },
      onError: (err) => {
        app.log.error(err, 'Scheduled banking sync failed')
      },
    })
    app.addHook('onClose', async () => {
      scheduler?.stop()
    })
  }

  try {
    await app.listen({ host: config.host, port: config.port })
    if (scheduler && config.bankingEnabled) {
      scheduler.start()
      app.log.info(
        { intervalHours: config.syncIntervalHours },
        'Banking automatic sync scheduler started',
      )
    }
  } catch (err) {
    scheduler?.stop()
    app.log.error(err, 'Failed to start banking-sidecar')
    process.exit(1)
  }
}

void main()
