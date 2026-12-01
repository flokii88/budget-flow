import pb from '@/lib/pocketbase'

export interface BankingStatus {
  enabled: boolean
  provider?: string
  environment?: 'SANDBOX' | 'PRODUCTION'
}

export interface BankInstitutionItem {
  id: string
  name: string
  country: string
  maximumConsentValiditySeconds: number
}

export interface BankAccountItem {
  id: string
  label: string
  iban_masked: string
  currency: string
  sync_enabled: boolean
  import_from: string
  quotaRemaining: number
}

export interface BankConnectionItem {
  id: string
  owner: string
  provider: string
  institution_name: string
  status: 'active' | 'expiring' | 'expired' | 'error' | 'revoked'
  consent_expires_at: string
  last_sync_at: string
  last_error: string
  accounts: BankAccountItem[]
}

export interface BankingSyncResponse {
  inserted: number
  suggestedDuplicates: number
  errors: string[]
}

function getAuthHeaders(): Record<string, string> {
  const token = pb.authStore.token || ''
  return token
    ? {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      }
    : { 'Content-Type': 'application/json' }
}

async function requestBanking<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: {
      ...getAuthHeaders(),
      ...(init.headers as Record<string, string> | undefined),
    },
  })

  if (!res.ok) {
    let msg = `HTTP ${res.status}`
    try {
      const errBody = (await res.json()) as { error?: string }
      if (errBody.error) msg = errBody.error
    } catch {
      // ignore non-JSON error body
    }
    throw new Error(msg)
  }

  return (await res.json()) as T
}

export async function getBankingStatus(): Promise<BankingStatus> {
  try {
    return await requestBanking<BankingStatus>('/api/banking/status', { method: 'GET' })
  } catch {
    return { enabled: false }
  }
}

export async function listBankInstitutions(country: string): Promise<BankInstitutionItem[]> {
  const data = await requestBanking<{ institutions: BankInstitutionItem[] }>(
    `/api/banking/aspsps?country=${encodeURIComponent(country)}`,
    { method: 'GET' },
  )
  return data.institutions
}

export async function listBankConnections(): Promise<BankConnectionItem[]> {
  const data = await requestBanking<{ connections: BankConnectionItem[] }>(
    '/api/banking/connections',
    { method: 'GET' },
  )
  return data.connections
}

export async function startBankConnection(input: {
  institutionName: string
  country: string
  maxConsentValiditySeconds?: number
}): Promise<{ authorizationUrl: string }> {
  return requestBanking<{ authorizationUrl: string }>('/api/banking/connect', {
    method: 'POST',
    body: JSON.stringify(input),
  })
}

export async function triggerBankSync(): Promise<BankingSyncResponse> {
  return requestBanking<BankingSyncResponse>('/api/banking/sync', {
    method: 'POST',
    body: JSON.stringify({}),
  })
}

export async function updateBankAccount(
  accountId: string,
  patch: { sync_enabled?: boolean; import_from?: string },
): Promise<void> {
  await requestBanking(`/api/banking/accounts/${encodeURIComponent(accountId)}`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
  })
}

export async function disconnectBankConnection(
  connectionId: string,
  purgeTransactions: boolean,
): Promise<{ disconnected: boolean; remoteRevoked: boolean; deletedTransactions: number }> {
  return requestBanking(
    `/api/banking/connections/${encodeURIComponent(connectionId)}?purgeTransactions=${purgeTransactions ? 'true' : 'false'}`,
    { method: 'DELETE' },
  )
}

export async function resolveDedupSuggestion(
  transactionId: string,
  action: 'merge' | 'keep_both',
): Promise<void> {
  await requestBanking(`/api/banking/dedup/${encodeURIComponent(transactionId)}/resolve`, {
    method: 'POST',
    body: JSON.stringify({ action }),
  })
}
