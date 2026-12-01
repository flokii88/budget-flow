import { parseConfig, ConfigError } from './config.js'
import { buildServer } from './server.js'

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

  const app = buildServer(config)

  try {
    await app.listen({ host: config.host, port: config.port })
  } catch (err) {
    app.log.error(err, 'Failed to start banking-sidecar')
    process.exit(1)
  }
}

void main()
