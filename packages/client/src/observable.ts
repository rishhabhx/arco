/**
 * a value that says when it changes: what the client's state is made of. React reads it with
 * useSyncExternalStore (get, subscribe); anything else subscribes directly.
 */
export class Observable<T> {
  private fns = new Set<(v: T) => void>()
  constructor(private value: T) {}

  get = (): T => this.value

  set(next: T) {
    if (Object.is(next, this.value)) return
    this.value = next
    for (const fn of [...this.fns]) fn(next)
  }

  update(fn: (v: T) => T) {
    this.set(fn(this.value))
  }

  subscribe = (fn: (v: T) => void): (() => void) => {
    this.fns.add(fn)
    return () => this.fns.delete(fn)
  }
}
