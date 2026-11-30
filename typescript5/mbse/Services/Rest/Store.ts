/** mbse-rest's client: the service as a layer below, which a `Builders.Store` stacks on as on any layer below it, a
 * cache layer (mbse-basis [CAP-290: a service's store stacked, with no snapshot](mbse:mbse-basis/docs/capabilities/README.md#CAP-290),
 * [CAP-308: stacking by mutation transactions, in one round trip](mbse:mbse-basis/docs/capabilities/README.md#CAP-308), as
 * [the stacked stores proposal](mbse:mbse-basis/proposals/STACKED-STORES.md#a-cache-layer-and-the-layer-below), its third stage, states),
 * written against mbse-schemas' public interface alone
 * ([CAP-306: a public store-below interface](mbse:mbse-basis/docs/capabilities/README.md#CAP-306)). Python's
 * `mbse.Services.Rest.Store` is the same client.
 *
 * `new Remote(transport)` is the service at the other end of `transport` (`nodeTransport(base)` in Node,
 * `xhrTransport(base)` in a browser, or the URL, which chooses one): a store, a `Builders.Store` holding the schemas
 * alone, whose transaction is one of the service's store, held open by the service for as long as its own, given by its
 * interpreter (`Interpreter`, `store.interpreter()`), as mbse-schemas has a layer give its transaction, so that
 * `store.transduce`, the deprecated `store.transaction` and a cache layer over it
 * (`below.interpreter().transaction(...)`) each open the service's:
 *
 * - its interpreter's `transaction((txn) => ...)` opens one (`POST /transactions`); its `exec(frame, remainder, allowWrite)` is a
 *   request (`POST /transactions/{id}/exec`) carrying the expression, the subterm the remainder starts at
 *   (`Transactions.subterm`), and the input frames, each a `References.OfFrame` value, answered with the stream
 *   `txn.exec` gave there, each item read back as this store's `References.OfFrame` or `References.OfEnd` value,
 *   terminal frames among them, a frame's remainder a position in the expression given; the scope's end commits it (`POST /transactions/{id}/commit`), a refusal
 *   thrown as the error the service's store raised (`ValueError`, `TypeError` or `LookupError`), or, where it throws,
 *   drops it (`DELETE /transactions/{id}`). What the service's follow gave of it as it committed is given to this
 *   store's followers within the commit, so that a cache layer over it takes it into its own transaction; where the
 *   change feed was read to just before it, the feed's position moves past it, else the feed gives it again, in its
 *   place among others', where applying it again changes nothing.
 * - An install, an expression binding a symbol of a meta-schema, is run in this store too, within its own transaction,
 *   which commits after the service's, so that it holds the schemas of the stores above it.
 * - `follow(follower)` gives `follower` each transaction the service's store committed, as a `Changes.Journal` of that
 *   one transaction, as plain data, once each, in the order it committed them, read from its change feed
 *   (`GET /changes`) after the last it was given, by its id, on `poll()`.
 *
 * `Store(transport, follow = CATCH_UP)` is a cache layer over it, a `Builders.Store` given it as its layer below,
 * holding the schemas of the installs the service was given (`GET /schemas`), each run in it, and so through it. What
 * others commit reaches it by the follow, in a mode chosen where it is made (mbse-basis
 * [QUA-017: distributed or local, decided at runtime](mbse:mbse-basis/docs/QUALITIES.md#QUA-017)): `CATCH_UP`, the
 * default, reads the change feed to its head before each transaction, so that the cache layer reads what it holds as of
 * then; `POLLED` reads it when the program calls `poll()`, and reads what it holds a poll behind.
 *
 * mbse-schemas' store interface is synchronous: a cache layer's transaction executes below within a call that returns
 * the frames. So is a transport: in Node, it waits on a worker thread that fetches (`Atomics.wait`); in a browser, it
 * is a synchronous `XMLHttpRequest`, which blocks the page while the service answers, and is better made from a
 * worker. */

import { Builders, JSON as J, Plain, Transactions } from "@mbse/schemas/Framework";
import { LookupError, ValueError } from "@mbse/schemas/Framework/Errors";
import { ServiceError, TransportError, Unavailable } from "./Client.js";

const { Observable } = Transactions;

/** The follow mode that reads the change feed to its head before each transaction of the cache layer: the default. */
export const CATCH_UP = "catch-up";

/** The follow mode that reads the change feed on `poll()` alone, the cache layer reading what it holds a poll behind. */
export const POLLED = "polled";

/** What a transport gives back: the response's status and its body, as text. */
export interface Reply {
  readonly status: number;
  readonly body: string;
}

/** How a store reaches the service: `transport(method, path, body)` gives the response. `path` starts with `/` and
 * holds its query; `body` is JSON, or undefined. Synchronous, as the store interface is. */
export type Transport = (method: string, path: string, body?: string) => Reply;

export interface TransportOptions {
  /** Headers sent with each request besides `content-type`: the session's, `x-mbse-session`, for one. */
  readonly headers?: Readonly<Record<string, string>>;
  /** How long a request may take, in milliseconds, while the process runs: 60 seconds by default. In Node, a time the
   * process is stopped, as a machine asleep stops it, counts as one tick of a tenth of it at most (`nodeTransport`). */
  readonly timeout?: number;
}

/** Each kind of refusal the service reports, by the name its error message begins with, and the error thrown for it. */
export const REFUSALS: Readonly<Record<string, new (message: string) => Error>> = { ValueError, TypeError, LookupError };

/** How often a Node transport counts the time a request has taken, in milliseconds, at most: a tenth of its timeout,
 * else a second. */
const TICK = 1_000;

/** The worker a Node transport fetches in, its caller waiting on `Atomics.wait` until it has the response. Its timeout
 * is counted in ticks, not by the clock: a timer due during a time the process is stopped, as a machine asleep stops
 * it, fires once as it resumes, so that such a time counts as one tick, and a request the service answered meanwhile
 * is read, not aborted. */
const WORKER = `
const { parentPort } = require("node:worker_threads");
parentPort.on("message", async ({ signal, port, method, url, body, headers, ticks, tick }) => {
  let reply;
  const abort = new AbortController();
  let counted = 0;
  const timer = setInterval(() => {
    counted += 1;
    if (counted >= ticks) abort.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
  }, tick);
  try {
    const response = await fetch(url, { method, body, headers, signal: abort.signal });
    reply = { status: response.status, body: await response.text() };
  } catch (error) {
    reply = { error: String(error && error.message ? error.message : error) };
  } finally {
    clearInterval(timer);
  }
  port.postMessage(reply);
  port.close();
  Atomics.store(signal, 0, 1);
  Atomics.notify(signal, 0);
});
`;

function headersOf(options: TransportOptions, body: string | undefined): Record<string, string> {
  return { ...options.headers, ...(body === undefined ? {} : { "content-type": "application/json" }) };
}

/** A transport to the service at `base` (`http://localhost:8000`), in Node: each request is fetched in a worker thread,
 * which this one waits on, a tick at a time, for as many ticks as the worker counts and five seconds' more, so that
 * neither counts a time the process is stopped as more than a tick. */
export function nodeTransport(base: string, options: TransportOptions = {}): Transport {
  const threads = (globalThis as any).process?.getBuiltinModule?.("node:worker_threads");
  if (threads === undefined) throw new TransportError("nodeTransport: not in Node 22 or later, which has worker threads");
  const root = base.replace(/\/+$/, "");
  const timeout = options.timeout ?? 60_000;
  const tick = Math.min(TICK, timeout / 10);
  const ticks = Math.ceil(timeout / tick);
  let worker: any = null;
  return (method, path, body) => {
    if (worker === null) {
      worker = new threads.Worker(WORKER, { eval: true });
      worker.unref(); // a store held does not keep the process alive
    }
    const signal = new Int32Array(new SharedArrayBuffer(4));
    const { port1, port2 } = new threads.MessageChannel();
    worker.postMessage({ signal, port: port2, method, url: root + path, body, headers: headersOf(options, body),
      ticks, tick }, [port2]);
    for (let waited = 0; waited < ticks + Math.ceil(5_000 / tick); waited++) {
      if (Atomics.wait(signal, 0, 0, tick) !== "timed-out") break;
    }
    const received = threads.receiveMessageOnPort(port1);
    port1.close();
    if (received === undefined) throw new TransportError(`${method} ${path}: no response in ${timeout} ms`);
    const reply = received.message as Reply & { error?: string };
    if (reply.error !== undefined) throw new TransportError(`${method} ${path}: ${reply.error}`);
    return { status: reply.status, body: reply.body };
  };
}

/** A transport to the service at `base`, in a browser: a synchronous `XMLHttpRequest`, best made from a worker. */
export function xhrTransport(base: string, options: TransportOptions = {}): Transport {
  const root = base.replace(/\/+$/, "");
  return (method, path, body) => {
    const request = new XMLHttpRequest();
    request.open(method, root + path, false);
    for (const [name, value] of Object.entries(headersOf(options, body))) request.setRequestHeader(name, value);
    try {
      request.send(body ?? null);
    } catch (error) {
      throw new TransportError(`${method} ${path}: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error });
    }
    return { status: request.status, body: request.responseText };
  };
}

/** The transport to `base` for where it runs: a synchronous `XMLHttpRequest` where there is one, else Node's. */
export function transportFor(base: string, options: TransportOptions = {}): Transport {
  return typeof (globalThis as any).XMLHttpRequest === "function" ? xhrTransport(base, options)
    : nodeTransport(base, options);
}

/** The service a `Remote` reaches: its transport, the change feed's name, the position its followers were given last,
 * and its followers. */
class Connection {
  readonly followers = new Map<object, (plain: unknown) => void>();
  polling = false;
  readonly feed: string;
  head: string | null;

  constructor(readonly transport: Transport) {
    const head = this.call("GET", "/changes") as Map<string, unknown>;
    this.feed = head.get("feed") as string;
    this.head = (head.get("head") ?? null) as string | null;
  }

  /** The service's answer to a request, as text; a refusal thrown: a transaction's as the error its store raised, any
   * other as a `ServiceError` (`Gone` for 410, `Unavailable` for 503). */
  send(method: string, path: string, body?: unknown): string {
    const reply = this.transport(method, path, body === undefined ? undefined : J.dumps(body as any));
    if (reply.status === 200) return reply.body;
    const refusal = ServiceError.of(reply.status, reply.body);
    if (reply.status === 400) {
      const at = refusal.error.indexOf(": ");
      const Refusal = at > 0 ? REFUSALS[refusal.error.slice(0, at)] : undefined;
      if (Refusal !== undefined) throw new Refusal(refusal.error.slice(at + 2));
    }
    throw refusal;
  }

  call(method: string, path: string, body?: unknown): unknown {
    return J.loads(this.send(method, path, body));
  }

  give(journal: unknown): void {
    for (const follower of [...this.followers.values()]) follower(journal);
  }

  /** Gives the followers each transaction the service's store committed since they were last given one, in the order it
   * committed them, each a one-transaction journal, read from the change feed after the last's id, to its head; how
   * many. A read while it reads, as a follower's own transaction reads, reads nothing. */
  poll(): number {
    if (this.polling) return 0;
    this.polling = true;
    try {
      let count = 0;
      for (;;) {
        const after = this.head === null ? "" : `&after=${encodeURIComponent(this.head)}`;
        const read = this.call("GET", `/changes?feed=${encodeURIComponent(this.feed)}${after}`) as Map<string, any>;
        const journal = read.get("journal") as Map<string, unknown>[];
        for (const transaction of journal) {
          this.head = transaction.get("id") as string;
          count += 1;
          this.give([transaction]);
        }
        if (journal.length === 0 || this.head === read.get("head")) return count;
      }
    } finally {
      this.polling = false;
    }
  }
}

/** Whether a symbol, as an expression's wire form writes it, is of a meta-schema: its objects are schema objects, the
 * schema one the store was made holding in the module `Schemas`. */
function meta(remote: any, plain: unknown): boolean {
  const schema = plain instanceof Map ? plain.get("schema") : undefined;
  for (const reference of Array.isArray(schema) ? schema : [schema]) {
    const path = reference instanceof Map ? reference.get("path") : undefined;
    const held = path instanceof Map && path.get("singleton") === "." ? remote.held(path) : null;
    if (held !== null && held !== undefined && remote.framework(held) && remote.name_of(held).startsWith("Schemas.")) {
      return true;
    }
  }
  return false;
}

/** Whether an expression, as the wire carries it, is an install: an upsert or an update of it binds a symbol of a
 * meta-schema, as a cache layer finds one. */
function installs(remote: any, plain: unknown): boolean {
  if (plain instanceof Map) {
    for (const [verb, patterns] of [["upsert", "exists"], ["update", "apply"]] as const) {
      const body = plain.get(verb);
      if (body instanceof Map && ((body.get(patterns) ?? []) as unknown[]).some((pattern) => pattern instanceof Map
        && [...((pattern.get("symbols") ?? new Map()) as Map<string, unknown>).values()].some((s) => meta(remote, s)))) {
        return true;
      }
    }
    return [...plain.values()].some((value) => installs(remote, value));
  }
  return Array.isArray(plain) && plain.some((value) => installs(remote, value));
}

// --- A frame stream, as mbse-schemas writes and reads its values ---
//
// Each item of a stream is a `References.OfItem` value, written and read by mbse-schemas' own `JSON`, one a line: no
// format of mbse-rest's own (mbse-basis [PRI-018: no model needs code to read or write](mbse:mbse-basis/docs/PRINCIPLES.md#PRI-018),
// [PRI-024: the plain form, carried as written](mbse:mbse-basis/docs/PRINCIPLES.md#PRI-024)). What `txn.exec` takes and
// gives is those values themselves, `References.OfFrame` and `References.OfEnd`, and the visitor of the term where the
// rest starts, which `Transactions.remainder` resolves from a frame's `remainder` and `Transactions.subterm` writes as
// the wire does: nothing of a frame is read here, but which branch of an item is held, a branch not held reading as
// empty, and, where a frame is annotated with an error, the error its kind names (`raised`), which mbse-schemas gives
// no public function for (a gap of mbse-schemas 0.40.0). As Python's `Store.py`.

/** Whether a value is a visitor, rather than a callback building one. */
function visitor(value: unknown): boolean {
  return typeof (value as any)?.as_schema === "function";
}

/** An item of a frame stream `txn.exec` gave, a `References.OfFrame` or a `References.OfEnd` value, as a
 * `References.OfItem` value. */
export function item(store: any, value: any): any {
  if (value.as_schema() === store.registered("References.OfFrame")) return store.References.OfItem((u: any) => u.frame(value));
  return store.References.OfItem((u: any) => u.end(value));
}

/** The completion marker of a whole stream, `{"end": {}}`, a `References.OfItem` value: a stream's last item. */
export function end(store: any): any {
  return item(store, store.References.OfEnd((e: any) => e));
}

/** What a `References.OfItem` value holds, a `References.OfFrame` or a `References.OfEnd` value. */
function held(value: any): any {
  const frame = value.frame;
  return frame.as_schema() !== null && frame.as_schema() !== undefined ? frame : value.end;
}

/** The value object a member or an element holds, as its visitor; null where it holds none. */
function object(member: any): any {
  let found: any = null;
  member.as_object((o: any) => { found = o; return o; });
  return found !== null && found.as_schema() !== null && found.as_schema() !== undefined ? found : null;
}

/** The elements of the container a member holds, each with its index, in order; none where it holds none. */
function elements(member: any): [unknown, any][] {
  let found: [unknown, any][] = [];
  member.as_value((a: any) => a.as_container((c: any) => {
    if (c.as_schema() !== null && c.as_schema() !== undefined) {
      c.as_entries((entries: Iterator<[unknown, any]>) => { found = [...{ [Symbol.iterator]: () => entries }]; });
    }
    return c;
  }));
  return found;
}

/** Throws the first error a `References.OfFrame` value is annotated with, as its kind names it (`REFUSALS`, else
 * `Error`), as mbse-schemas throws the error an annotation stands for where a scope commits nothing; nothing where it
 * is annotated with none. */
function raised(value: any): void {
  for (const [, element] of elements(value.errors)) {
    const error = object(element);
    const kind = (error.kind.get() ?? "Error") as string;
    throw new (REFUSALS[kind] ?? Error)((error.message.get() ?? "") as string);
  }
}

/** Whether a subterm of `expression` is where it starts: the expression itself, `$`, or its root term, as an install
 * reaches a layer, from a cache layer's copy of it or from a caller. */
function fromRoot(expression: any, subterm: string): boolean {
  return subterm === "$" || [...expression.mutations].some((entry: any) => Transactions.subterm(entry.term) === subterm);
}

/** The items an observable gives, collected; its error thrown. */
function collected(stream: Transactions.Observable<any>): any[] {
  const items: any[] = [];
  let failure: { error: unknown } | null = null;
  stream.subscribe({ next: (each: any) => { items.push(each); }, error: (error: unknown) => { failure = { error }; } });
  if (failure !== null) throw (failure as { error: unknown }).error;
  return items;
}

/** A transaction of the service's store, open for one of this store's (`Interpreter.transaction`): what a cache layer
 * over the store is given by its layer below's interpreter, and `store.transduce` and the deprecated
 * `store.transaction` open. Its `exec` its interpreter forwards to the service (`Interpreter.exec`). It lives as long as
 * its scope, within this store's own transaction, `local`, which runs the installs it is given and commits after the
 * service's. */
export class Transaction extends Transactions.Transaction {
  readonly life: { ended: boolean };
  readonly id: string;
  readonly local: any;
  readonly remote: Remote;

  constructor(interpreter: Interpreter, id: string, local: any) {
    const life = { ended: false };
    super(interpreter, life);
    this.life = life;
    this.id = id;
    this.local = local;
    this.remote = interpreter.store as Remote;
  }

  get ended(): boolean {
    return this.life.ended;
  }

  /** Commits the service's transaction; what the service's follow gave of it given to the followers. A refusal thrown,
   * as the service's store raised it, nothing committed. */
  commit(): void {
    this.life.ended = true;
    const rest = this.remote._rest;
    const committed = rest.call("POST", `/transactions/${encodeURIComponent(this.id)}/commit`) as Map<string, unknown>;
    const journal = committed.get("journal") as Map<string, unknown>[];
    if (journal.length > 0) {
      rest.give(journal);
      // read to just before it: the feed holds nothing else to it
      if ((committed.get("after") ?? null) === rest.head) rest.head = journal.at(-1)!.get("id") as string;
    }
  }

  /** Drops the service's transaction; a failure to reach the service is left to it, which drops one left idle. */
  abort(): void {
    this.life.ended = true;
    try {
      this.remote._rest.call("DELETE", `/transactions/${encodeURIComponent(this.id)}`);
    } catch (refused) {
      if (!(refused instanceof ServiceError || refused instanceof TransportError)) throw refused;
    }
  }
}

/** The interpreter of the service as a layer below, `Remote`'s (`store.interpreter()`): a store in memory's over the
 * schemas it holds, whose transaction is one of the service's store, opened over HTTP (`POST /transactions`) and
 * committed (`POST /transactions/{id}/commit`) where its body returns, dropped (`DELETE /transactions/{id}`) where it
 * throws, within this store's own transaction, which runs the installs it is given and commits after it; and whose
 * `exec` is a request (`POST /transactions/{id}/exec`), the service executing it, not this store. */
export class Interpreter extends Transactions.InMemory {
  override transaction<T>(body: (txn: Transactions.Transaction) => T): T {
    return super.transaction((local) => { // this store's own: the installs it is given, committed after
      const opened = (this.store as Remote)._rest.call("POST", "/transactions") as Map<string, unknown>;
      const txn = new Transaction(this, opened.get("transaction") as string, local);
      let result: T;
      try {
        result = body(txn);
      } catch (error) {
        txn.abort();
        throw error;
      }
      txn.commit();
      return result;
    });
  }

  /** `txn.exec` within a transaction of the service's store, `txn`, executed there, taking and giving what
   * `Transactions.Transaction.exec` does: `frame`, a `References.OfFrame` value of this store's, a callback building
   * one, or a stream of them; `remainder`, the visitor of the term where execution starts, of a `Mutations.OfTransaction`
   * of this store's, the expression itself, a callback building one, or null, nothing. Gives the stream the service
   * gave, an observable, its request made as it is subscribed to, each item this store's `References.OfFrame` or
   * `References.OfEnd` value, terminal frames among them, for the outermost caller to leave out; an error of no one
   * frame, the observable's error, as the service's store raised it. An install, executed from its root term, is run
   * in this store too, within its own transaction, `txn.local`. */
  override exec(txn: Transactions.Transaction, frame: unknown, remainder: unknown,
    allowWrite: boolean): Transactions.Observable<any> {
    if (!(txn instanceof Transaction)) return super.exec(txn, frame, remainder, allowWrite); // this store's own, of an install
    return new Observable<any>((observer) => {
      let items: any[];
      try {
        items = this.items(txn, frame, remainder, allowWrite);
      } catch (error) {
        observer.error!(error);
        return;
      }
      for (const each of items) {
        observer.next!(each);
        if (observer.closed) return;
      }
      observer.complete!();
    });
  }

  items(txn: Transaction, frame: unknown, remainder: unknown, allowWrite: boolean): any[] {
    if (txn.ended) throw new ValueError("a transaction's exec runs within it: this one has ended (store.transaction)");
    const remote = this.store as Remote & any;
    const OfFrame = remote.registered("References.OfFrame");
    const term = remainder === null || remainder === undefined ? null
      : visitor(remainder) ? remainder : remote.expressed(remainder);
    const inputs = (visitor(frame) || typeof frame === "function" ? [frame] : [...frame as Iterable<unknown>])
      .map((given) => visitor(given) ? given : remote.References.OfFrame(given));
    const body = new Map<string, unknown>([["expression", null],
      ["frames", inputs.map((given) => Plain.ToPlain(remote)(OfFrame, given))], ["write", allowWrite]]);
    if (term !== null) { // else nothing to execute, each frame given back as it is
      const expression = Transactions.expression(term);
      const subterm = Transactions.subterm(term);
      body.set("expression", Plain.ToPlain(remote).Transaction(expression)).set("remainder", subterm);
      if (fromRoot(expression, subterm) && installs(remote, body.get("expression"))) {
        for (const made of collected(txn.local.exec(inputs, expression, allowWrite))) {
          if (made.as_schema() === OfFrame) raised(made);
        }
      }
    }
    const text = remote._rest.send("POST", `/transactions/${encodeURIComponent(txn.id)}/exec`, body);
    const lines = text.split("\n").filter((line: string) => line.trim() !== "");
    const OfItem = remote.registered("References.OfItem");
    const items = lines.map((line: string) => held(J.FromJSON(remote)(OfItem, line)));
    const last = items[items.length - 1];
    if (last === undefined || last.as_schema() === OfFrame || (last.scope.get() ?? null) !== null) {
      throw new Unavailable(503, J.dumps(new Map([["error",
        "the service's stream ended before its completion marker: nothing it gave is whole"]])));
    }
    return items.slice(0, -1);
  }
}

/** The service that `transport` reaches, or the service at the URL `transport` (`transportFor`), as a layer below: a
 * store holding the schemas alone, whose interpreter (`Interpreter`, `store.interpreter()`) gives the service's
 * transaction, so that `store.transduce`, the deprecated `store.transaction`, and a cache layer over it, each opening
 * its layer below's by `below.interpreter().transaction(...)`, open the service's. */
export class Remote extends Builders.Store {
  _rest: Connection;
  _restInterpreter: Interpreter;

  constructor(transport: Transport | string) {
    super();
    this._rest = new Connection(typeof transport === "string" ? transportFor(transport) : transport);
    this._restInterpreter = new Interpreter(this);
  }

  override interpreter(): Interpreter {
    return this._restInterpreter;
  }

  /** Gives `follower` each transaction the service's store commits from now, once each, in its order, as a
   * one-transaction journal, as plain data, read from the change feed; gives back a function that ends it. */
  override follow(follower: (plain: unknown) => void): () => void {
    const token = {}; // this following, though the same follower follow twice
    this._rest.followers.set(token, follower);
    return () => { this._rest.followers.delete(token); };
  }

  /** Gives the followers each transaction the service's store committed since they were last given one, to the change
   * feed's head; how many. */
  poll(): number {
    return this._rest.poll();
  }

  /** The change feed's position its followers were given last: a transaction's id, null for none. */
  position(): string | null {
    return this._rest.head;
  }
}

/** The interpreter of a cache layer over the service (`Store`) in the follow mode `CATCH_UP`: a store in memory's,
 * which reads the change feed to its head before each transaction it gives. */
class CatchingUp extends Transactions.InMemory {
  override transaction<T>(body: (txn: Transactions.Transaction) => T): T {
    (this.store as Cached)._restRemote.poll();
    return super.transaction(body);
  }
}

/** A cache layer over the service (`Store`), whose interpreter, in the follow mode `CATCH_UP`, reads the change feed to
 * its head before each transaction (`CatchingUp`). */
class Cached extends Builders.Store {
  readonly _restInterpreter: CatchingUp | null;

  constructor(readonly _restRemote: Remote, readonly _restMode: string) {
    super(_restRemote);
    this._restInterpreter = _restMode === CATCH_UP ? new CatchingUp(this) : null;
  }

  override interpreter(): any {
    return this._restInterpreter ?? super.interpreter();
  }
}

/** A cache layer over the service that `transport` reaches, the service at the URL `transport`, or `remote`: a
 * `Builders.Store` over it, given the service's schemas by running each install it was given, which reaches it through
 * the layer below, as any install does. `follow` is the mode in which what others commit reaches it: `CATCH_UP`, before
 * each transaction, or `POLLED`, on `poll()`. */
export function Store(transport: Transport | string | Remote, follow: string = CATCH_UP): any {
  if (follow !== CATCH_UP && follow !== POLLED) {
    throw new ValueError(`a follow mode is '${CATCH_UP}' or '${POLLED}', not ${JSON.stringify(follow)}`);
  }
  const remote = transport instanceof Remote ? transport : new Remote(transport);
  const store: any = new Cached(remote, follow);
  for (const plain of remote._rest.call("GET", "/schemas") as Plain.PlainData[]) {
    store.transaction(Plain.FromPlain(store).Transaction(plain));
  }
  return store;
}

