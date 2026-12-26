import { UnrecoverableError } from 'bullmq'

/**
 * Not exported from the package: a job on a model named a method that
 * BaseBackgroundedModel or Dream declares, such as `create` or `destroy`, or a
 * job on a service named one that every service base class declares, such as
 * `setGlobalName`. An app has no reason to throw or catch it: the worker fails
 * the job with it.
 *
 * No change to the app's class can make such a name valid, so it is BullMQ's
 * `UnrecoverableError`, which fails the job without a retry. A name that only
 * the service's own base class declares fails with JobMethodNotBackgroundable
 * instead, since moving the service to the other base class can.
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
