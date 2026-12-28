import type { JobMethodRefusalReason } from '../../background/helpers/jobMethods.js'

/**
 * Not exported from the package: with `requireBackgroundableDecorator` on, the
 * app backgrounded or scheduled a method that a worker would refuse to run. An
 * app has no reason to throw or catch it: the call is a mistake to fix.
 *
 * It is always an ordinary error, even for a name a worker refuses for good. An
 * app can enqueue from inside a running job, and BullMQ's `UnrecoverableError`
 * would end the retries of that job.
 */
export default class MethodNotEnqueueable extends Error {
  constructor(
    private globalName: string | undefined,
    private method: string | undefined,
    private reason: JobMethodRefusalReason,
    private baseNames: string[],
    private kind: 'static' | 'instance',
  ) {
    super()
  }

  public override get message() {
    const { problem, fix } = this.problemAndFix()

    return `
Refused to background or schedule \`${this.method}\` on "${this.globalName}": ${problem}.

This app sets \`requireBackgroundableDecorator\`, so only a method that the app declares and marks with
@Backgroundable can run as a background job. No job was enqueued.
${fix}
`
  }

  private problemAndFix(): { problem: string; fix: string } {
    const bases = this.baseNames.join(', ').replace(/, ([^,]*)$/, ' or $1')

    switch (this.reason) {
      case 'base class':
        return {
          problem: `that class does not extend ${bases}`,
          fix: `To fix this, make the class extend ${bases}.`,
        }

      case 'reserved name':
      case 'free name':
        return {
          problem: `\`${this.method}\` belongs to ${bases}, or to a class it extends`,
          fix: `To fix this, declare ${this.aMethod} of your own, marked with @Backgroundable, under a name the base
class does not use, and background or schedule that method instead.`,
        }

      case 'method':
        return {
          problem: `that class declares no ${this.kind} method of that name`,
          fix: `To fix this, correct the name, or declare \`${this.method}\` as ${this.aMethod} of that class, marked with
@Backgroundable.`,
        }

      case 'decorator':
        return {
          problem: 'it is not marked with @Backgroundable',
          fix: `To fix this, add \`@Backgroundable()\` above \`${this.method}\`, or \`@Backgroundable({ jobParam: true })\`
if its final parameter is the job. If \`${this.method}\` is assigned as a property, write it as a
method first.`,
        }
    }
  }

  private get aMethod() {
    return this.kind === 'static' ? 'a static method' : 'an instance method'
  }
}
