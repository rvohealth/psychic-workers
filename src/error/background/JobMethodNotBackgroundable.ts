/**
 * Not exported from the package: a job named a class that extends no workers
 * base class, or a method that its class does not declare. An app has no
 * reason to throw or catch it: the worker fails the job with it.
 *
 * It is an ordinary error, so the job follows its own `attempts` and
 * `backoff`. During a rolling deploy a worker on the old release can take a
 * job for a method, or a newly backgrounded class, that only the new release
 * has. A retry then runs it once the worker is replaced.
 */
export default class JobMethodNotBackgroundable extends Error {
  constructor(
    private globalName: string | undefined,
    private method: string | undefined,
    private missing: 'base class' | 'method',
    private baseNames: string[],
  ) {
    super()
  }

  public override get message() {
    const bases = this.baseNames.join(', ').replace(/, ([^,]*)$/, ' or $1')
    const reason =
      this.missing === 'base class' ? `that class does not extend ${bases}` : 'that class does not declare it'

    return `
Refused to run \`${this.method}\` on "${this.globalName}": ${reason}.

A worker runs only the methods an app declares on a class that extends a workers base class.
To fix this, declare \`${this.method}\` on a class that extends ${bases}, under a name
the base class does not use. If it was renamed or removed after this job (or its repeating job
scheduler) was enqueued, enqueue it again under its new name, or unschedule it. If the class
already declares it, this worker is running an older release than the process that enqueued the job.
`
  }
}
