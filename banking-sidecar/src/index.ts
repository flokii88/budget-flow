import fs from 'node:fs'
import { parseConfig, ConfigError } from './config.js'
import { buildServer } from './server.js'
import { EnableBankingProvider } from './providers/enableBanking.js'
import { HttpPocketBaseServiceClient } from './pocketbaseClient.js'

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

  const app = buildServer(config, { provider, pbClient })

  if (config.bankingEnabled && pbClient) {
    try {
      await pbClient.ensureBankingSchema()
      app.log.info('PocketBase banking schema verified / auto-migrated')
    } catch (err) {
      app.log.error(err, 'Failed to ensure PocketBase banking schema on startup')
      process.exit(1)
    }
  }

  try {
    await app.listen({ host: config.host, port: config.port })
  } catch (err) {
    app.log.error(err, 'Failed to start banking-sidecar')
    process.exit(1)
  }
}

void main()
