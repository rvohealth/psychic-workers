import { Job } from 'bullmq'
import { PsychicJob } from '../../types/background.js'

/**
 * @internal
 *
 * defines `signal` on `job`, making it the {@link PsychicJob} app code is
 * handed: `signal` is the AbortSignal BullMQ handed the worker's processor for
 * this job, or, where there is none (a job run inline or by `WorkerTestUtils`,
 * or a BullMQ Pro version without job cancellation), a signal of its own that
 * never aborts. A job that already carries one keeps it, so the processor's
 * signal survives `doWork` defining the fallback.
 *
 * Defined rather than assigned, and not enumerable, so it stays out of
 * `JSON.stringify(job)` and `util.inspect(job)`, cannot be reassigned, and
 * shadows rather than trips over any `signal` getter a later BullMQ might put
 * on `Job`. BullMQ builds one `Job` instance per fetch, so concurrent jobs and
 * later attempts never share a signal.
 */
export default function jobWithSignal<J extends Job>(job: J, signal: AbortSignal | undefined): PsychicJob<J> {
  if (!Object.hasOwn(job, 'signal')) {
    Object.defineProperty(job, 'signal', {
      // a fresh controller per job, so listeners a job adds to its signal are
      // released with the job
      value: signal ?? new AbortController().signal,
      enumerable: false,
      writable: false,
      configurable: false,
    })
  }

  return job as PsychicJob<J>
}
