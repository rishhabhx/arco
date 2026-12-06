/**
 * The daemon's requests as a type: each method's parameters and result, read from the handlers
 * that answer them (daemon.ts and daemon/handlers/). Clients call `request(method, params)`
 * against it, so the CLI, the dashboard and the daemon can't disagree about a request without the
 * compiler saying so. It is also the contract any other implementation of the daemon must meet.
 */
import type { Daemon } from "./daemon.ts"

type Table = Daemon["handlers"]
/** A handler that runs something after answering sends only its `result`. */
type Sent<R> = R extends { __after: () => void; result: infer X } ? X : R

export type Method = keyof Table & string
export type Params<M extends Method> = Parameters<Table[M]>[1]
export type Result<M extends Method> = Sent<Awaited<ReturnType<Table[M]>>>
/** The params argument: optional where the method takes none, or only optional ones (the daemon reads none as {}). */
export type ParamsArg<M extends Method> =
  undefined extends Params<M>
    ? [params?: Params<M>]
    : Partial<Params<M>> extends Params<M>
      ? [params?: Params<M>]
      : [params: Params<M>]
