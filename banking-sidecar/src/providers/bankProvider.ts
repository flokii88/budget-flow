export interface BankInstitution {
  readonly id: string
  readonly name: string
  readonly country: string
  readonly maximumConsentValiditySeconds: number
}

export interface StartAuthorizationInput {
  readonly institutionName: string
  readonly country: string
  readonly state: string
  readonly redirectUrl: string
  readonly validUntil: string
}

export interface StartAuthorizationResult {
  readonly url: string
  readonly authorizationId: string
}

export interface BankAccountSummary {
  readonly accountUid: string
  readonly identificationHash: string
  readonly ibanMasked: string
  readonly label: string
  readonly currency: string
}

export interface BankSessionResult {
  readonly sessionId: string
  readonly institutionName: string
  readonly country: string
  readonly consentExpiresAt: string
  readonly accounts: readonly BankAccountSummary[]
}

export interface ProviderTransaction {
  readonly entryReference?: string
  readonly amount: string
  readonly currency: string
  readonly creditDebitIndicator: 'CRDT' | 'DBIT'
  readonly status: string
  readonly bookingDate: string
  readonly remittanceInformation: readonly string[]
  readonly creditorName?: string
  readonly debtorName?: string
}

export interface FetchTransactionsInput {
  readonly accountUid: string
  readonly dateFrom: string
  readonly dateTo?: string
  readonly continuationKey?: string
}

export interface FetchTransactionsResult {
  readonly transactions: readonly ProviderTransaction[]
  readonly continuationKey?: string
}

export interface BankProvider {
  readonly providerId: 'enablebanking'
  listInstitutions(country?: string): Promise<BankInstitution[]>
  startAuthorization(input: StartAuthorizationInput): Promise<StartAuthorizationResult>
  createSession(code: string): Promise<BankSessionResult>
  closeSession(sessionId: string): Promise<void>
  fetchTransactions(input: FetchTransactionsInput): Promise<FetchTransactionsResult>
  verifyApplicationEnvironment(): Promise<void>
}
