/**
 * Every service asks the clock for "now" instead of calling Date.now().
 * That makes timeouts testable (FixedClock) and demoable (SimulatedClock
 * lets the reviewer jump forward 2 hours instead of waiting).
 */
export interface Clock {
  now(): number;
}

export const systemClock: Clock = { now: () => Date.now() };

/** Test clock: time only moves when you tell it to. */
export class FixedClock implements Clock {
  constructor(private time: number) {}
  now() {
    return this.time;
  }
  set(time: number) {
    this.time = time;
  }
  advanceMinutes(minutes: number) {
    this.time += minutes * 60_000;
  }
}

/**
 * Demo clock: real time plus an offset. The offset is persisted in the
 * settings table so it survives a server restart and is shared by the
 * API and the background sweeper.
 */
export class SimulatedClock implements Clock {
  private offsetMs: number;
  constructor(
    private readonly loadOffset: () => number,
    private readonly saveOffset: (ms: number) => void,
  ) {
    this.offsetMs = loadOffset();
  }
  now() {
    return Date.now() + this.offsetMs;
  }
  get offset() {
    return this.offsetMs;
  }
  advanceMinutes(minutes: number) {
    this.offsetMs += minutes * 60_000;
    this.saveOffset(this.offsetMs);
  }
  reset() {
    this.offsetMs = 0;
    this.saveOffset(0);
  }
  reload() {
    this.offsetMs = this.loadOffset();
  }
}
