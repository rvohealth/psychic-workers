export interface BackgroundableMark {
  jobParam: boolean
}

export type BackgroundableMethodKind = 'static' | 'instance'

type MarksByMethodName = Map<string | symbol, BackgroundableMark>

const marksByClass = new WeakMap<object, Record<BackgroundableMethodKind, MarksByMethodName>>()

/**
 * @internal
 *
 * records on `klass` that `@Backgroundable` marks the method called `name`.
 * The name is marked, not the function, which a spec may replace with a spy.
 *
 * The last mark for a name wins. An instance method is marked each time a
 * record is constructed, by a parent class's decorators before its child's, so
 * the child's own decorator has the last word.
 */
export function markBackgroundable(
  klass: object,
  kind: BackgroundableMethodKind,
  name: string | symbol,
  mark: BackgroundableMark,
) {
  let marks = marksByClass.get(klass)
  if (!marks) {
    marks = { static: new Map(), instance: new Map() }
    marksByClass.set(klass, marks)
  }

  marks[kind].set(name, mark)
}

/**
 * @internal
 *
 * returns the mark for the method called `name` on `klass`, or on the nearest
 * class it extends that has one. An override without the decorator therefore
 * keeps its parent's mark.
 *
 * An instance method is marked when a record is constructed, so look one up
 * only once a record of `klass` exists.
 */
export function backgroundableMark(
  klass: object,
  kind: BackgroundableMethodKind,
  name: string,
): BackgroundableMark | undefined {
  let owner: object | null = klass
  while (owner) {
    const mark = marksByClass.get(owner)?.[kind].get(name)
    if (mark) return mark
    owner = Object.getPrototypeOf(owner) as object | null
  }
}
