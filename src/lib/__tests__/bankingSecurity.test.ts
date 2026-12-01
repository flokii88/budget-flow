import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { normalizeRawTransaction } from '../transactionNormalizer'

describe('Frontend Security Tests (T5, T8)', () => {
  it('T5: frontend banking sources never reference VITE_* secrets or server-only env vars', () => {
    const filesToCheck = [
      path.resolve(process.cwd(), 'src/lib/banking/api.ts'),
      path.resolve(process.cwd(), 'src/components/banking/BankingSettingsManager.tsx'),
      path.resolve(process.cwd(), 'src/components/banking/ConsentExpiryBanner.tsx'),
    ]

    const forbiddenPatterns = [
      /BANKING_ENCRYPTION_KEY/,
      /POCKETBASE_ADMIN_PASSWORD/,
      /ENABLE_BANKING_PRIVATE_KEY/,
      /VITE_[A-Z0-9_]*(SECRET|PRIVATE_KEY|ENCRYPTION_KEY|PASSWORD|TOKEN)/,
      /BEGIN (RSA )?PRIVATE KEY/,
    ]

    for (const filePath of filesToCheck) {
      const content = fs.readFileSync(filePath, 'utf8')
      for (const pattern of forbiddenPatterns) {
        expect(content, `${path.basename(filePath)} matched ${pattern}`).not.toMatch(pattern)
      }
    }
  })

  it('T8: bank labels containing HTML/JS are preserved as inert text and never rendered via dangerouslySetInnerHTML', () => {
    const xssPayload = '<script>alert("xss")</script><img src=x onerror=alert(1)>'
    const normalized = normalizeRawTransaction({
      rawDate: '2026-11-20',
      libelle_operation: xssPayload,
      amount: '10.00',
      creditDebitIndicator: 'DBIT',
    })

    expect(normalized?.libelle_operation).toBe(xssPayload)

    const bankingComponents = [
      path.resolve(process.cwd(), 'src/components/banking/BankingSettingsManager.tsx'),
      path.resolve(process.cwd(), 'src/components/banking/ConsentExpiryBanner.tsx'),
      path.resolve(process.cwd(), 'src/components/transactions/TransactionTable.tsx'),
    ]

    for (const compPath of bankingComponents) {
      const content = fs.readFileSync(compPath, 'utf8')
      expect(content).not.toContain('dangerouslySetInnerHTML')
    }
  })
})
