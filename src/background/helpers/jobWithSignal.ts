import { Job } from 'bullmq'
import { PsychicJob } from '../../types/background.js'

/**
 * @internal
 *
 * defines `signal` on `job`, which turns it into the {@link PsychicJob} that
 * app code is passed.
 *
 * `signal` is the AbortSignal BullMQ passed the worker's processor for this
 * job. Sometimes there is none: a job run inline or by `WorkerTestUtils`, or
 * a job on a BullMQ Pro version without job cancellation. The job then gets
 * a signal of its own that never aborts. A job that already has a `signal`
 * keeps it. That way the processor's signal survives when `doWork` later
 * adds the fallback.
 *
 * The property is defined, not assigned, and is not enumerable. So it stays
 * out of `JSON.stringify(job)` and `util.inspect(job)`, and it cannot be
 * reassigned. It also shadows any `signal` getter a later BullMQ might add to
 * `Job`, instead of clashing with it. BullMQ builds a new `Job` instance for
 * each fetch, so concurrent jobs and later attempts never share a signal.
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
