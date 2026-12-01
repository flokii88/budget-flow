import { describe, it, expect, vi, beforeAll } from 'vitest'
import { generateKeyPairSync } from 'node:crypto'
import { decodeJwt, decodeProtectedHeader } from 'jose'
import {
  EnableBankingProvider,
  maskIban,
  ProviderContractError,
} from '../providers/enableBanking.js'

let testPrivateKeyPem = ''

beforeAll(() => {
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  })
  testPrivateKeyPem = privateKey
})

function mockJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

describe('maskIban', () => {
  it('retains only the last 4 characters and masks the rest', () => {
    expect(maskIban('FR7630006000011234567890189')).toBe('****0189')
    expect(maskIban('FR76 3000 6000 0112 3456 7890 189')).toBe('****0189')
    expect(maskIban(undefined)).toBe('')
    expect(maskIban('123')).toBe('****')
  })
})

describe('EnableBankingProvider contract', () => {
  it('signs RS256 JWT with kid, iss, aud and TTL <= 10 min on every request', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      mockJsonResponse({
        aspsps: [
          {
            name: 'Mock ASPSP',
            country: 'FI',
            maximum_consent_validity: 15552000,
            psu_types: ['personal'],
            required_psu_headers: [],
          },
        ],
      }),
    )

    const provider = new EnableBankingProvider({
      appId: 'app-kid-42',
      privateKeyPem: testPrivateKeyPem,
      environment: 'SANDBOX',
      fetchImpl: fetchMock,
    })

    const aspsps = await provider.listInstitutions('FI')
    expect(aspsps).toHaveLength(1)
    expect(aspsps[0]).toMatchObject({
      id: 'FI:Mock ASPSP',
      name: 'Mock ASPSP',
      country: 'FI',
      maximumConsentValiditySeconds: 15552000,
    })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('https://api.enablebanking.com/aspsps?country=FI')

    const authHeader = (init.headers as Record<string, string>).Authorization ?? ''
    expect(authHeader).toMatch(/^Bearer /)
    const token = authHeader.replace(/^Bearer /, '')
    const header = decodeProtectedHeader(token)
    const payload = decodeJwt(token)

    expect(header.alg).toBe('RS256')
    expect(header.kid).toBe('app-kid-42')
    expect(payload.iss).toBe('enablebanking.com')
    expect(payload.aud).toBe('api.enablebanking.com')
    expect(typeof payload.iat).toBe('number')
    expect(typeof payload.exp).toBe('number')
    expect((payload.exp as number) - (payload.iat as number)).toBeLessThanOrEqual(600)
  })

  it('starts authorization via POST /auth and validates response', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      mockJsonResponse({
        url: 'https://bank.example/sca?id=999',
        authorization_id: 'auth-999',
      }),
    )

    const provider = new EnableBankingProvider({
      appId: 'app-kid-42',
      privateKeyPem: testPrivateKeyPem,
      environment: 'SANDBOX',
      fetchImpl: fetchMock,
    })

    const res = await provider.startAuthorization({
      institutionName: 'Mock ASPSP',
      country: 'FI',
      state: 'state-abc',
      redirectUrl: 'https://budget.example.com/api/banking/callback',
      validUntil: '2027-05-01T00:00:00Z',
    })

    expect(res).toEqual({
      url: 'https://bank.example/sca?id=999',
      authorizationId: 'auth-999',
    })

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('https://api.enablebanking.com/auth')
    expect(init.method).toBe('POST')
    const sentBody = JSON.parse(init.body as string) as Record<string, unknown>
    expect(sentBody.redirect_url).toBe('https://budget.example.com/api/banking/callback')
    expect(sentBody.state).toBe('state-abc')
    expect(sentBody.psu_type).toBe('personal')
  })

  it('creates session via POST /sessions and masks IBAN to last 4 digits only', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      mockJsonResponse({
        session_id: 'sess-xyz',
        aspsp: { name: 'Mock ASPSP', country: 'FI' },
        access: { valid_until: '2027-05-01T00:00:00Z' },
        accounts: [
          {
            uid: 'uid-session-1',
            identification_hash: 'stable-hash-1',
            account_id: { iban: 'FR7630006000011234567890189' },
            name: 'Compte Courant',
            currency: 'EUR',
          },
        ],
      }),
    )

    const provider = new EnableBankingProvider({
      appId: 'app-kid-42',
      privateKeyPem: testPrivateKeyPem,
      environment: 'SANDBOX',
      fetchImpl: fetchMock,
    })

    const session = await provider.createSession('oauth-code-123')
    expect(session.sessionId).toBe('sess-xyz')
    expect(session.consentExpiresAt).toBe('2027-05-01T00:00:00Z')
    expect(session.accounts).toEqual([
      {
        accountUid: 'uid-session-1',
        identificationHash: 'stable-hash-1',
        ibanMasked: '****0189',
        label: 'Compte Courant',
        currency: 'EUR',
      },
    ])
  })

  it('fails loudly with ProviderContractError when provider response is malformed', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      mockJsonResponse({
        session_id: 'sess-xyz',
        accounts: [
          {
            // Missing required identification_hash and uid
            name: 'Broken Account',
          },
        ],
      }),
    )

    const provider = new EnableBankingProvider({
      appId: 'app-kid-42',
      privateKeyPem: testPrivateKeyPem,
      environment: 'SANDBOX',
      fetchImpl: fetchMock,
    })

    await expect(provider.createSession('bad-code')).rejects.toThrow(ProviderContractError)
  })

  it('refuses mixing SANDBOX and PRODUCTION environments via verifyApplicationEnvironment', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      mockJsonResponse({
        name: 'My Prod App',
        kid: 'app-kid-42',
        environment: 'PRODUCTION',
        redirect_urls: ['https://budget.example.com/api/banking/callback'],
        active: true,
      }),
    )

    const provider = new EnableBankingProvider({
      appId: 'app-kid-42',
      privateKeyPem: testPrivateKeyPem,
      environment: 'SANDBOX',
      fetchImpl: fetchMock,
    })

    await expect(provider.verifyApplicationEnvironment()).rejects.toThrow(
      /environment mismatch/i,
    )
  })

  it('handles nullable optional fields and formats PocketBase date_from as YYYY-MM-DD', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      mockJsonResponse({
        transactions: [
          {
            entry_reference: 'ce-tx-1',
            transaction_amount: { currency: 'EUR', amount: '42.90' },
            credit_debit_indicator: 'DBIT',
            status: 'BOOK',
            booking_date: '2026-11-25',
            value_date: null,
            transaction_date: null,
            remittance_information: ['CB SUPERMARCHE'],
            creditor: null,
            debtor: null,
          },
        ],
        continuation_key: null,
      }),
    )

    const provider = new EnableBankingProvider({
      appId: 'app-kid-42',
      privateKeyPem: testPrivateKeyPem,
      environment: 'PRODUCTION',
      fetchImpl: fetchMock,
    })

    const res = await provider.fetchTransactions({
      accountUid: 'acc-uid-1',
      dateFrom: '2026-11-21 00:00:00.000Z',
    })

    const [calledUrl] = fetchMock.mock.calls[0] as [string]
    expect(calledUrl).toContain('date_from=2026-11-21&transaction_status=BOOK')
    expect(res.continuationKey).toBeUndefined()
    expect(res.transactions).toHaveLength(1)
    expect(res.transactions[0]?.bookingDate).toBe('2026-11-25')
  })
})
