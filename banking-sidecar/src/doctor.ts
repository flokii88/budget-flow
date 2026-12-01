import fs from 'node:fs'
import { parseConfig, ConfigError } from './config.js'
import { EnableBankingProvider } from './providers/enableBanking.js'

async function runDoctor(): Promise<void> {
  process.stdout.write('Budget Flow banking-sidecar — Configuration Doctor\n')
  process.stdout.write('--------------------------------------------------\n')

  let config
  try {
    config = parseConfig(process.env)
    process.stdout.write('[OK] Environment variables validated by Zod\n')
  } catch (err) {
    if (err instanceof ConfigError) {
      process.stderr.write(`[FAIL] ${err.message}\n`)
      process.exit(1)
    }
    throw err
  }

  if (!config.bankingEnabled) {
    process.stdout.write('[INFO] BANKING_ENABLED=false — Open Banking is disabled.\n')
    return
  }

  process.stdout.write(`[OK] HTTPS enforced on PUBLIC_BASE_URL (${config.publicBaseUrl})\n`)
  process.stdout.write('[OK] BANKING_ENCRYPTION_KEY format valid (256-bit hex)\n')

  let privateKeyPem: string
  try {
    privateKeyPem = fs.readFileSync(config.enableBankingPrivateKeyPath, 'utf8')
    if (!privateKeyPem.includes('PRIVATE KEY')) {
      throw new Error('File does not look like a PEM private key')
    }
    process.stdout.write('[OK] Enable Banking RSA private key readable\n')
  } catch (err) {
    process.stderr.write(
      `[FAIL] Cannot read private key at ${config.enableBankingPrivateKeyPath}: ${
        err instanceof Error ? err.message : 'unknown error'
      }\n`,
    )
    process.exit(1)
  }

  try {
    const provider = new EnableBankingProvider({
      appId: config.enableBankingAppId,
      privateKeyPem,
      environment: config.enableBankingEnv,
    })
    await provider.verifyApplicationEnvironment()
    process.stdout.write(
      `[OK] Enable Banking /application verified (env=${config.enableBankingEnv})\n`,
    )
  } catch (err) {
    process.stderr.write(
      `[FAIL] Enable Banking API check failed: ${
        err instanceof Error ? err.message : 'unknown error'
      }\n`,
    )
    process.exit(1)
  }

  process.stdout.write('All checks passed.\n')
}

void runDoctor()
