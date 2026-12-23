/**
 * @internal
 *
 * the last part of the shutdown total (`shutdownTimeoutMs`). It is kept back
 * for the `workers:shutdown` hooks, quitting Redis and closing the database.
 * Running jobs get the rest.
 */
export const SHUTDOWN_CLEANUP_RESERVE_MS = 5000

/**
 * @internal
 *
 * the longest the shutdown waits for any one Redis step. The steps are
 * moving a job to delayed at the drain deadline, and quitting a connection.
 * Each normally takes a millisecond or two. A step that takes this long means
 * Redis cannot be reached. The shutdown then carries on without it, so the
 * hooks and the database close still run within the total.
 */
export const SHUTDOWN_REDIS_STEP_TIMEOUT_MS = 1000

/**
 * @internal
 *
 * how long after the shutdown's hard-stop time a handed-back job is delayed.
 * The hard-stop time is when the shutdown began plus `shutdownTimeoutMs`. A
 * job is handed back when it is still running at the drain deadline.
 *
 * The process exits when the hard-stop timer fires. That timer fires late if
 * the event loop is blocked, for example by a job that ignores `job.signal`
 * and runs a long synchronous step. Also, the host that promotes the delayed
 * job may have a clock that runs ahead of this one. The margin covers either
 * delay, up to its own length, so the job does not start again while this
 * process may still be running it. A longer blocked event loop or clock skew
 * still lets a second copy start.
 */
export const SHUTDOWN_HAND_BACK_MARGIN_MS = SHUTDOWN_CLEANUP_RESERVE_MS
