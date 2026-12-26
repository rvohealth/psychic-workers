import { UnrecoverableError } from 'bullmq'

/**
 * Not exported from the package: a job named a method that a workers base
 * class or Dream declares, such as `create` or `destroy`. An app has no reason
 * to throw or catch it: the worker fails the job with it.
 *
 * No deploy can make such a name valid, so it is BullMQ's
 * `UnrecoverableError`, which fails the job without a retry.
 */
export default class JobMethodNameReserved extends UnrecoverableError {
  // BullMQ also recognizes the error by this exact name, when it comes from
  // another copy of BullMQ. Its constructor would set the subclass's name
  public override name = 'UnrecoverableError'

  constructor(globalName: string | undefined, method: string | undefined, baseName: string) {
    super(`
Refused to run \`${method}\` on "${globalName}": \`${method}\` belongs to ${baseName}, or to a class it extends.

A worker never runs a method the framework declares, even when the app's class overrides it.
To fix this, declare a method of your own on a class that extends ${baseName}, under a name
the base class does not use, and background or schedule that method instead. If the job came from a
job scheduler, unschedule it: it would be refused on every run.
`)
  }
}
