/**
 * FIFO concurrency limiter for in-flight queries.
 *
 * @module
 * @internal
 */

import { timerDelay } from './transport.js';

/** A waiting acquirer. @internal */
interface Waiter {
  grant(): void;
}

/** Granted slot. @internal */
export interface Slot {
  /** Give the slot back (idempotent) */
  release(): void;
  /** Milliseconds spent waiting in the queue (0 when granted immediately) */
  waited: number;
}

/**
 * Limits how many slots are held at once; further acquirers wait in order.
 *
 * @internal
 */
export class Limiter {
  private _active = 0;
  private readonly _queue: Waiter[] = [];

  constructor(readonly max: number) {}

  /** Slots currently held. */
  get active(): number {
    return this._active;
  }

  /** Acquirers waiting for a slot. */
  get queued(): number {
    return this._queue.length;
  }

  /**
   * Acquire a slot.
   *
   * @param timeout - Give up after this many ms in the queue
   * @param onTimeout - Error to reject with when the wait times out
   * @param signal - Cancels the wait; rejects with `onAbort()`
   * @param onAbort - Error to reject with when `signal` aborts
   */
  acquire(
    timeout: number,
    onTimeout: () => Error,
    signal?: AbortSignal,
    onAbort?: () => Error
  ): Promise<Slot> {
    if (signal?.aborted) return Promise.reject(onAbort!());
    if (this._active < this.max) {
      this._active++;
      return Promise.resolve({ release: this._releaser(), waited: 0 });
    }

    const queuedAt = Date.now();
    return new Promise<Slot>((resolve, reject) => {
      const leave = (error: Error) => {
        // Still queued: a granted waiter has already cleared its timer and listener
        this._queue.splice(this._queue.indexOf(waiter), 1);
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        reject(error);
      };
      const abort = () => leave(onAbort!());
      const waiter: Waiter = {
        grant: () => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', abort);
          resolve({ release: this._releaser(), waited: Date.now() - queuedAt });
        },
      };
      const timer = setTimeout(() => leave(onTimeout()), timerDelay(timeout));
      signal?.addEventListener('abort', abort, { once: true });
      this._queue.push(waiter);
    });
  }

  /** Release function for a newly granted slot. @internal */
  private _releaser(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this._queue.shift();
      // Hand the slot straight to the next waiter (active count unchanged)
      if (next) next.grant();
      else this._active--;
    };
  }
}
