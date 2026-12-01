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

export interface BankProvider {
  readonly providerId: 'enablebanking'
  listInstitutions(country?: string): Promise<BankInstitution[]>
  startAuthorization(input: StartAuthorizationInput): Promise<StartAuthorizationResult>
  createSession(code: string): Promise<BankSessionResult>
  closeSession(sessionId: string): Promise<void>
  verifyApplicationEnvironment(): Promise<void>
}
