import { randomBytes } from 'node:crypto'

export interface OAuthStateEntry {
  readonly userId: string
  readonly institutionName: string
  readonly country: string
  readonly expiresAtMs: number
}

export interface OAuthStateStoreOptions {
  /** Max 10 minutes (600_000 ms) per security rules */
  readonly ttlMs?: number
  readonly now?: () => number
}

const MAX_TTL_MS = 10 * 60 * 1000

export class OAuthStateStore {
  private readonly entries = new Map<string, OAuthStateEntry>()
  private readonly ttlMs: number
  private readonly now: () => number

  constructor(options: OAuthStateStoreOptions = {}) {
    const requestedTtl = options.ttlMs ?? MAX_TTL_MS
    this.ttlMs = Math.min(Math.max(requestedTtl, 1000), MAX_TTL_MS)
    this.now = options.now ?? (() => Date.now())
  }

  create(input: { userId: string; institutionName: string; country: string }): string {
    this.pruneExpired()
    const state = randomBytes(32).toString('hex') // 256 bits >= 128 bits
    this.entries.set(state, {
      userId: input.userId,
      institutionName: input.institutionName,
      country: input.country,
      expiresAtMs: this.now() + this.ttlMs,
    })
    return state
  }

  /**
   * Single-use atomic consume: returns the entry if valid and unexpired, then deletes it.
   */
  consume(state: string): OAuthStateEntry | null {
    if (!state) return null
    const entry = this.entries.get(state)
    if (!entry) return null

    // Always delete immediately so the state can never be replayed
    this.entries.delete(state)

    if (this.now() > entry.expiresAtMs) {
      return null
    }
    return entry
  }

  private pruneExpired(): void {
    const current = this.now()
    for (const [key, entry] of this.entries) {
      if (current > entry.expiresAtMs) {
        this.entries.delete(key)
      }
    }
  }
}
