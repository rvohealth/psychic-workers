/**
 * @internal
 *
 * the last part of the shutdown total (`shutdownTimeoutMs`), kept back for
 * the `workers:shutdown` hooks, quitting Redis and closing the database;
 * running jobs get the rest
 */
export const SHUTDOWN_CLEANUP_RESERVE_MS = 5000

/**
 * @internal
 *
 * the most any one Redis step of the cleanup is waited for: moving a job to
 * delayed at the drain deadline, and quitting a connection. Each normally
 * takes a millisecond or two; one that takes this long means Redis cannot be
 * reached, and the shutdown carries on without it so the hooks and the
 * database close still run inside the total
 */
export const SHUTDOWN_REDIS_STEP_TIMEOUT_MS = 1000

/**
 * @internal
 *
 * how far past the shutdown total a job still running at the drain deadline
 * is delayed. The process exits at the total when the total's timer fires,
 * but that timer fires late while the event loop is blocked, as by a job that
 * ignores `job.signal` and runs a long synchronous chunk; the host that
 * promotes the delayed job may also read a clock ahead of this one. The
 * margin covers either up to its length, so the job is not started again
 * while this process may still be running it. A blocked event loop or a
 * clock skew longer than this still lets a second copy start
 */
export const SHUTDOWN_HAND_BACK_MARGIN_MS = SHUTDOWN_CLEANUP_RESERVE_MS
