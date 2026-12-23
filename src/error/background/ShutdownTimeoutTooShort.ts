/**
 * Not exported from the package. Thrown when `shutdownTimeoutMs` is set to
 * anything other than a whole number of milliseconds greater than 5000.
 * psychic-workers keeps the last 5 seconds of the total for cleanup, so a
 * smaller total would leave running jobs no time to finish when a worker
 * shuts down.
 */
export default class ShutdownTimeoutTooShort extends Error {
  constructor(
    private received: unknown,
    private cleanupReserveMs: number,
  ) {
    super()
  }

  public override get message() {
    return `
\`shutdownTimeoutMs\` must be a whole number of milliseconds greater than ${this.cleanupReserveMs} (got ${String(this.received)}).
It is the total time a worker process takes to shut down: running jobs get all of it but the last
${this.cleanupReserveMs} ms, which are for the \`workers:shutdown\` hooks, quitting Redis and closing the database.
Set a larger total in your workers initializer, below your platform's kill timer (30 seconds by default
on Kubernetes, ECS and Heroku), e.g. \`workersApp.set('shutdownTimeoutMs', 25000)\`.
`
  }
}
