/**
 * A single animation-frame queue with on-demand rendering.
 *
 *`OrbitControls` fires `'change'` from inside `update()`, so a naive viewer that schedules a
 * frame both from that listener and from the end of `tick()` queues two callbacks per frame and
 * leaks the first one on every `visibilitychange`. Every scheduling request therefore goes
 * through `request()`: during a tick it only sets a flag, and `run()` queues at most one next
 * frame once the tick has finished.
 */

export type FrameHost = {
  requestFrame(callback: (time: number) => void): number
  cancelFrame(id: number): void
  /** True while the page is hidden and frames would not be painted. */
  isHidden(): boolean
  /** Draws one frame; returns true when another one is needed (damping, auto-rotate, playback). */
  renderFrame(time: number): boolean
}

export class FrameScheduler {
  private readonly host: FrameHost
  private frameId = 0
  private inTick = false
  private pending = false
  private disposed = false

  constructor(host: FrameHost) {
    this.host = host
  }

  /** Frames currently queued: either 0 or 1, never more. */
  get queued(): number {
    return this.frameId === 0 ? 0 : 1
  }

  /** True while `renderFrame` is running, when new requests must not queue a second frame. */
  get isRendering(): boolean {
    return this.inTick
  }

  /** Asks for one frame; a request from inside a tick is folded into the next one. */
  request(): void {
    if (this.disposed) {
      return
    }
    if (this.inTick) {
      this.pending = true
      return
    }
    if (this.frameId !== 0 || this.host.isHidden()) {
      return
    }
    this.frameId = this.host.requestFrame(this.run)
  }

  cancel(): void {
    if (this.frameId !== 0) {
      this.host.cancelFrame(this.frameId)
      this.frameId = 0
    }
    this.pending = false
  }

  dispose(): void {
    this.disposed = true
    this.cancel()
  }

  private readonly run = (time: number): void => {
    this.frameId = 0
    if (this.disposed) {
      return
    }
    this.inTick = true
    this.pending = false
    let keepGoing = false
    try {
      keepGoing = this.host.renderFrame(time)
    } finally {
      this.inTick = false
    }
    if (keepGoing || this.pending) {
      this.request()
    }
  }
}
