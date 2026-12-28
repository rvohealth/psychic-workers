/**
 * Not exported from the package: a job named a class that extends no workers
 * base class, a method that its class does not declare, or a method name that
 * the service's own base class declares and the other service base class does
 * not, such as `schedule`. An app has no reason to throw or catch it: the
 * worker fails the job with it.
 *
 * It is an ordinary error, so the job follows its own `attempts` and
 * `backoff`. During a rolling deploy a worker on the old release can take a
 * job for a method, or a newly backgrounded class, that only the new release
 * has, or for a service that the new release moved to the other service base
 * class. A retry then runs it once the worker is replaced.
 *
 * The worker cannot tell that case from a mistake in the current code, so the
 * message blames an older release only on the condition that the current code
 * already meets the whole requirement.
 */
export default class JobMethodNotBackgroundable extends Error {
  constructor(
    private globalName: string | undefined,
    private method: string | undefined,
    private missing: 'base class' | 'method' | 'free name',
    private baseNames: string[],
  ) {
    super()
  }

  public override get message() {
    const bases = this.baseNames.join(', ').replace(/, ([^,]*)$/, ' or $1')

    if (this.missing === 'free name')
      return `
Refused to run \`${this.method}\` on "${this.globalName}": \`${this.method}\` belongs to ${bases}.

A worker never runs a method the framework declares, even when the app's class overrides it.
To fix this, declare a static method of your own on a class that extends ${bases}, under a name
the base class does not use, and background or schedule that method instead. If the job came from a
job scheduler, unschedule it: it would be refused on every run. If your current code already declares
\`${this.method}\` as a static method of a class that extends another workers base class, one that does
not use the name, this worker is running an older release than the process that enqueued the job.
`

    const reason =
      this.missing === 'base class'
        ? `that class does not extend ${bases}`
        : 'that class declares no method of that name that this job can run'

    return `
Refused to run \`${this.method}\` on "${this.globalName}": ${reason}.

A worker runs only the methods an app declares on a class that extends a workers base class: a static
method for a job on the class itself, or an instance method for a job on a model instance.
To fix this, declare \`${this.method}\` as the kind of method the job needs, on a class that extends
${bases}, under a name the base class does not use. If your current code already meets every part of
that, this worker is running an older release than the process that enqueued the job. If the method was
renamed or removed after this job (or its repeating job scheduler) was enqueued, enqueue it again under
its new name, or unschedule it.
`
  }
}
