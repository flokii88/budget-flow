export interface SyncSchedulerOptions {
  /** Default: 12 hours (2 automatic syncs/day, leaving headroom within PSD2 4/day limits) */
  readonly intervalMs?: number
  readonly onTick: () => Promise<void>
  readonly onError?: (err: unknown) => void
}

export const DEFAULT_SYNC_INTERVAL_MS = 12 * 60 * 60 * 1000

export class SyncScheduler {
  private readonly intervalMs: number
  private readonly onTick: () => Promise<void>
  private readonly onError?: (err: unknown) => void
  private timer: ReturnType<typeof setInterval> | null = null
  private running = false

  constructor(options: SyncSchedulerOptions) {
    this.intervalMs = options.intervalMs ?? DEFAULT_SYNC_INTERVAL_MS
    this.onTick = options.onTick
    this.onError = options.onError
  }

  start(): void {
    if (this.timer) return
    this.timer = setInterval(() => {
      if (this.running) return
      this.running = true
      void this.onTick()
        .catch((err: unknown) => {
          this.onError?.(err)
        })
        .finally(() => {
          this.running = false
        })
    }, this.intervalMs)
    this.timer.unref()
  }

  stop(): void {
    if (!this.timer) return
    clearInterval(this.timer)
    this.timer = null
  }
}
