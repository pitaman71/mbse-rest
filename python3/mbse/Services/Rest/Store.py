"""mbse-rest's client: the service as a layer below, which a `Builders.Store` stacks on as on any layer below it, a
cache layer (mbse-basis [CAP-290: a service's store stacked, with no snapshot](mbse:mbse-basis/docs/capabilities/README.md#CAP-290),
[CAP-308: stacking by mutation transactions, in one round trip](mbse:mbse-basis/docs/capabilities/README.md#CAP-308), as
[the stacked stores proposal](mbse:mbse-basis/proposals/STACKED-STORES.md#a-cache-layer-and-the-layer-below), its third stage, states),
written against mbse-schemas' public interface alone
([CAP-306: a public store-below interface](mbse:mbse-basis/docs/capabilities/README.md#CAP-306)).

`Remote(transport)` is the service at the other end of `transport`, `Http(base)` for one at a URL: a store, a
`Builders.Store` holding the schemas alone, whose transaction is one of the service's store, held open by the service
for as long as its own (`Service`'s request sequence), given by its interpreter (`Interpreter`, `store.interpreter()`),
as mbse-schemas has a layer give its transaction, so that `store.transduce`, the deprecated `store.transaction` and a
cache layer over it (`below.interpreter().transaction()`) each open the service's:

- its interpreter's `transaction()` opens one (`POST /transactions`); its `exec(frame, remainder, allow_write)` is a
  request (`POST /transactions/{id}/exec`) carrying the expression, the subterm the remainder starts at
  (`Transactions.subterm`), and the input frames, each a `References.OfFrame` value, answered with the stream `txn.exec`
  gave there, each item read back as this store's `References.OfFrame` or `References.OfEnd` value, terminal frames
  among them, a frame's remainder a position in the expression given; the scope's end commits it (`POST /transactions/{id}/commit`), a refusal raised as the error
  the service's store raised (`ValueError`, `TypeError` or `LookupError`), or, where it raises, drops it
  (`DELETE /transactions/{id}`). What the service's follow gave of it as it committed is given to this store's
  followers within the commit, so that a cache layer over it takes it into its own transaction; where the change feed
  was read to just before it, the feed's position moves past it, else the feed gives it again, in its place among
  others', where applying it again changes nothing.
- An install, an expression binding a symbol of a meta-schema, executed from its root term, is run in this store too,
  within a transaction of its own that commits after the service's, so that it holds the schemas of the stores above
  it: an install a cache layer over it runs reaches it, and the service, first.
- `follow(follower)` gives `follower` each transaction the service's store committed, as a `Changes.Journal` of that
  one transaction, as plain data, once each, in the order it committed them, read from its change feed
  (`GET /changes`) after the last it was given, by its id, on `poll()`.

`Store(transport, follow=CATCH_UP)` is a cache layer over it, a `Builders.Store` given it as its layer below, holding
the schemas of the installs the service was given (`GET /schemas`), each run in it, and so through it. What others
commit reaches it by the follow, in a mode chosen where it is made (mbse-basis
[QUA-017: distributed or local, decided at runtime](mbse:mbse-basis/docs/QUALITIES.md#QUA-017)): `CATCH_UP`, the
default, reads the change feed to its head before each transaction, so that the cache layer reads what it holds as of
then; `POLLED` reads it when the program calls `poll()`, and reads what it holds a poll behind.
"""

from __future__ import annotations

import contextlib
import json
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Callable, Iterator, Mapping
from typing import Any

from mbse.Schemas.Framework import JSON, Builders, Plain, Transactions

__all__ = ["Transport", "Http", "Remote", "Store", "Interpreter", "Transaction", "ServiceError", "Gone", "Unavailable",
           "REFUSALS", "CATCH_UP", "POLLED", "item", "end"]

PlainData = Any

Transport = Callable[[str, str, bytes | None], tuple[int, bytes]]
"""How a store reaches the service: `transport(method, path, body)` gives the response's status and body. `path`
starts with `/` and holds its query; `body` is JSON, or None."""

REFUSALS = {"ValueError": ValueError, "TypeError": TypeError, "LookupError": LookupError}
"""Each kind of refusal the service reports, by the name its error message begins with, and the error raised for it."""

CATCH_UP = "catch-up"
"""The follow mode that reads the change feed to its head before each transaction of the cache layer: the default."""

POLLED = "polled"
"""The follow mode that reads the change feed on `poll()` alone, the cache layer reading what it holds a poll behind."""


# --- A frame stream, as mbse-schemas writes and reads its values ---
#
# Each item of a stream is a `References.OfItem` value, written and read by mbse-schemas' own `JSON`, one a line: no
# format of mbse-rest's own (mbse-basis [PRI-018: no model needs code to read or write](mbse:mbse-basis/docs/PRINCIPLES.md#PRI-018),
# [PRI-024: the plain form, carried as written](mbse:mbse-basis/docs/PRINCIPLES.md#PRI-024)). What `txn.exec` takes and
# gives is those values themselves, `References.OfFrame` and `References.OfEnd`, and the visitor of the term where the
# rest starts, which `Transactions.remainder` resolves from a frame's `remainder` and `Transactions.subterm` writes as
# the wire does: nothing of a frame is read here, but which branch of an item is held, a branch not held reading as
# empty, and, where a frame is annotated with an error, the error its kind names (`_raised`), which mbse-schemas gives
# no public function for (a gap of mbse-schemas 0.40.0).


def item(store: Any, value: Any) -> Any:
    """An item of a frame stream `txn.exec` gave, a `References.OfFrame` or a `References.OfEnd` value, as a
    `References.OfItem` value."""
    if value.as_schema() is store.registered("References.OfFrame"):
        return store.References.OfItem(lambda u: u.frame(value))
    return store.References.OfItem(lambda u: u.end(value))


def end(store: Any) -> Any:
    """The completion marker of a whole stream, `{"end": {}}`, a `References.OfItem` value: a stream's last item."""
    return item(store, store.References.OfEnd(lambda e: e))


def _held(value: Any) -> Any:
    """What a `References.OfItem` value holds, a `References.OfFrame` or a `References.OfEnd` value."""
    frame = value.frame
    return frame if frame.as_schema() is not None else value.end


def _object(member: Any) -> Any:
    """The value object a member or an element holds, as its visitor; None where it holds none."""
    found: list[Any] = []
    member.as_object(lambda o: found.append(o) or o)
    return found[0] if found and found[0].as_schema() is not None else None


def _elements(member: Any) -> list[tuple[Any, Any]]:
    """The elements of the container a member holds, each with its index, in order; none where it holds none (a visitor
    of nothing has no schema)."""
    found: list[tuple[Any, Any]] = []

    def entries(c: Any) -> Any:
        if c.as_schema() is not None:
            c.as_entries(found.extend)
        return c
    member.as_value(lambda a: a.as_container(entries) or a)
    return found


def _raised(value: Any) -> None:
    """Raises the first error a `References.OfFrame` value is annotated with, as its kind names it (`REFUSALS`, else
    `RuntimeError`), as mbse-schemas raises the error an annotation stands for where a scope commits nothing; nothing
    where it is annotated with none."""
    for _, element in _elements(value.errors):
        error = _object(element)
        kind, message = error.kind.get() or "RuntimeError", error.message.get() or ""
        raise REFUSALS.get(kind, RuntimeError)(message)


class ServiceError(RuntimeError):
    """A response the service refused, other than a refusal of a transaction: its status and its `error`."""

    def __init__(self, status: int, error: str) -> None:
        super().__init__(f"{status}: {error}")
        self.status, self.error = status, error


class Gone(ServiceError):
    """410: what the store last read is no longer there: the service's change feed no longer holds it, or is another's,
    as after the service restarted, and a store is made again; or the transaction it names has ended, dropped."""


class Unavailable(ServiceError):
    """503: the service's store failed, a layer below it for one, or another client's transaction held it too long;
    the transaction is not committed, and may be run again."""


def Http(base: str, headers: Mapping[str, str] | None = None, timeout: float = 60.0) -> Transport:
    """A transport to the service at `base` (`http://localhost:8000`), through the standard library, sending `headers`
    with each request besides `content-type` (the session's, `x-mbse-session`, for one)."""
    root = base.rstrip("/")

    def send(method: str, path: str, body: bytes | None) -> tuple[int, bytes]:
        request = urllib.request.Request(root + path, data=body, method=method,
                                         headers={**(headers or {}), "content-type": "application/json"})
        try:
            with urllib.request.urlopen(request, timeout=timeout) as response:
                return response.status, response.read()
        except urllib.error.HTTPError as error:
            return error.code, error.read()

    return send


class _Connection:
    """The service a `Remote` reaches: its transport, the change feed's name, the position its followers were given
    last, and its followers."""

    def __init__(self, transport: Transport) -> None:
        self.transport = transport
        self.followers: dict[object, Callable[[PlainData], None]] = {}
        self.polling = False
        head = self.call("GET", "/changes")
        self.feed, self.head = head["feed"], head["head"]

    def send(self, method: str, path: str, body: PlainData = None) -> str:
        """The service's answer to a request, as text; a refusal raised: a transaction's as the error its store raised,
        any other as a `ServiceError`."""
        data = None if body is None else JSON.dumps(body).encode()
        status, answer = self.transport(method, path, data)
        text = answer.decode()
        if status == 200:
            return text
        try:
            error = json.loads(text)["error"]
        except (ValueError, KeyError, TypeError):
            error = text
        if status == 400:
            kind, _, message = str(error).partition(": ")
            if kind in REFUSALS:
                raise REFUSALS[kind](message)
        raise {410: Gone, 503: Unavailable}.get(status, ServiceError)(status, str(error))

    def call(self, method: str, path: str, body: PlainData = None) -> PlainData:
        return JSON.loads(self.send(method, path, body))

    def give(self, journal: PlainData) -> None:
        for follower in list(self.followers.values()):
            follower(journal)

    def poll(self, until: str | None = None) -> int:
        """Gives the followers each transaction the service's store committed since they were last given one, in the
        order it committed them, each a one-transaction journal, read from the change feed after the last's id, to its
        head; how many. A read while it reads, as a follower's own transaction reads, reads nothing."""
        if self.polling:
            return 0
        self.polling = True
        try:
            count = 0
            while True:
                query = urllib.parse.urlencode({"feed": self.feed, **({} if self.head is None else {"after": self.head})})
                read = self.call("GET", f"/changes?{query}")
                for transaction in read["journal"]:
                    self.head = transaction["id"]
                    count += 1
                    self.give([transaction])
                if not read["journal"] or self.head == read["head"]:
                    return count
        finally:
            self.polling = False


def _meta(remote: Remote, plain: PlainData) -> bool:
    """Whether a symbol, as an expression's wire form writes it, is of a meta-schema: its objects are schema objects,
    the schema one the store was made holding in the module `Schemas`."""
    schema = plain.get("schema") if isinstance(plain, Mapping) else None
    for reference in schema if isinstance(schema, list) else [schema]:
        path = reference.get("path") if isinstance(reference, Mapping) else None
        held = remote.held(path) if isinstance(path, Mapping) and path.get("singleton") == "." else None
        if held is not None and remote.framework(held) and remote.name_of(held).startswith("Schemas."):
            return True
    return False


def _installs(remote: Remote, plain: PlainData) -> bool:
    """Whether an expression, as the wire carries it, is an install: an upsert or an update of it binds a symbol of a
    meta-schema, as a cache layer finds one."""
    if isinstance(plain, Mapping):
        for verb, patterns in (("upsert", "exists"), ("update", "apply")):
            body = plain.get(verb)
            if isinstance(body, Mapping) and any(
                    _meta(remote, symbol) for pattern in body.get(patterns) or [] if isinstance(pattern, Mapping)
                    for symbol in (pattern.get("symbols") or {}).values()):
                return True
        return any(_installs(remote, value) for value in plain.values())
    if isinstance(plain, list):
        return any(_installs(remote, value) for value in plain)
    return False


def _from_root(expression: Any, subterm: str) -> bool:
    """Whether a subterm of `expression` is where it starts: the expression itself, `$`, or its root term, as an install
    reaches a layer, from a cache layer's copy of it or from a caller."""
    return subterm == "$" or any(Transactions.subterm(entry.term) == subterm for entry in expression.mutations)


class Transaction(Transactions.Transaction):
    """A transaction of the service's store, open for one of this store's (`Interpreter.transaction`): what a cache
    layer over the store is given by its layer below's interpreter, and `store.transduce` and the deprecated
    `store.transaction` open. Its `exec` its interpreter forwards to the service (`Interpreter.exec`). It lives as long
    as its scope, within this store's own transaction, `local`, which runs the installs it is given and commits after
    the service's."""

    def __init__(self, interpreter: Interpreter, id: str, local: Any) -> None:
        self.life = _Life()
        super().__init__(interpreter, self.life)
        self.id, self.local, self.remote = id, local, interpreter.store

    @property
    def ended(self) -> bool:
        return self.life.ended

    def commit(self) -> None:
        """Commits the service's transaction; what the service's follow gave of it given to the followers. A refusal
        raised, as the service's store raised it, nothing committed."""
        self.life.ended = True
        rest = self.remote._rest
        committed = rest.call("POST", f"/transactions/{self.id}/commit")
        if committed["journal"]:
            rest.give(committed["journal"])
            if committed.get("after") == rest.head:  # read to just before it: the feed holds nothing else to it
                rest.head = committed["journal"][-1]["id"]

    def abort(self) -> None:
        """Drops the service's transaction; a failure to reach the service is left to it, which drops one left idle."""
        self.life.ended = True
        with contextlib.suppress(ServiceError, OSError):
            self.remote._rest.call("DELETE", f"/transactions/{self.id}")


class _Life:
    """Whether a transaction of the service's store has ended: refused used after."""

    def __init__(self) -> None:
        self.ended = False


class Interpreter(Transactions.InMemory):
    """The interpreter of the service as a layer below, `Remote`'s (`store.interpreter()`): a store in memory's over
    the schemas it holds, whose transaction is one of the service's store, opened over HTTP (`POST /transactions`) and
    committed (`POST /transactions/{id}/commit`) where its scope ends, dropped (`DELETE /transactions/{id}`) where it
    raises, within this store's own transaction, which runs the installs it is given and commits after it; and whose
    `exec` is a request (`POST /transactions/{id}/exec`), the service executing it, not this store."""

    @contextlib.contextmanager
    def transaction(self) -> Iterator[Transaction]:  # type: ignore[override]
        with super().transaction() as local:  # this store's own: the installs it is given, committed after
            opened = self.store._rest.call("POST", "/transactions")
            txn = Transaction(self, opened["transaction"], local)
            try:
                yield txn
            except BaseException:
                txn.abort()
                raise
            txn.commit()

    def exec(self, txn: Any, frame: Any, remainder: Any, allow_write: bool) -> Iterator[Any]:
        """`txn.exec` within a transaction of the service's store, `txn`, executed there, taking and giving what
        `Transactions.Transaction.exec` does: `frame`, a `References.OfFrame` value of this store's, a callback building
        one, or a stream of them; `remainder`, the visitor of the term where execution starts, of a
        `Mutations.OfTransaction` of this store's, the expression itself, a callback building one, or None, nothing.
        Gives the stream the service gave, each item this store's `References.OfFrame` or `References.OfEnd` value,
        terminal frames among them, for the outermost caller to leave out; an error of no one frame raised as the
        service's store raised it. An install, executed from its root term, is run in this store too, within its own
        transaction, `txn.local`."""
        if not isinstance(txn, Transaction):  # this store's own transaction, of an install: executed here
            return super().exec(txn, frame, remainder, allow_write)
        if txn.ended:
            raise ValueError("a transaction's exec runs within it: this one has ended (store.transaction)")
        remote = self.store
        OfFrame, OfItem = remote.registered("References.OfFrame"), remote.registered("References.OfItem")
        term = remainder if remainder is None or hasattr(remainder, "as_schema") else remote.expressed(remainder)
        inputs = [frame] if hasattr(frame, "as_schema") or callable(frame) else list(frame)
        inputs = [given if hasattr(given, "as_schema") else remote.References.OfFrame(given) for given in inputs]
        body: dict[str, Any] = {"expression": None, "frames": [Plain.ToPlain(remote)(OfFrame, given) for given in inputs],
                                "write": allow_write}
        if term is not None:  # else nothing to execute, each frame given back as it is
            expression = Transactions.expression(term)
            body["expression"], body["remainder"] = Plain.ToPlain(remote).Transaction(expression), Transactions.subterm(term)
            if _from_root(expression, body["remainder"]) and _installs(remote, body["expression"]):
                for made in txn.local.exec(inputs, expression, allow_write):
                    if made.as_schema() is OfFrame:
                        _raised(made)
        text = remote._rest.send("POST", f"/transactions/{txn.id}/exec", body)
        items = [_held(JSON.FromJSON(remote)(OfItem, line)) for line in text.splitlines() if line.strip()]
        if not items or items[-1].as_schema() is OfFrame or items[-1].scope.get() is not None:
            raise Unavailable(503, "the service's stream ended before its completion marker: nothing it gave is whole")
        return iter(items[:-1])


class Remote(Builders.Store):
    """The service that `transport` reaches, or the service at the URL `transport`, as a layer below: a store holding
    the schemas alone, whose interpreter (`Interpreter`, `store.interpreter()`) gives the service's transaction, so that
    `store.transduce`, the deprecated `store.transaction`, and a cache layer over it, each opening its layer below's
    by `below.interpreter().transaction()`, open the service's."""

    def __init__(self, transport: Transport | str) -> None:
        super().__init__()
        self._rest = _Connection(Http(transport) if isinstance(transport, str) else transport)
        self._rest_interpreter = Interpreter(self)

    def interpreter(self) -> Interpreter:
        return self._rest_interpreter

    def follow(self, follower: Callable[[PlainData], None]) -> Callable[[], None]:
        """Gives `follower` each transaction the service's store commits from now, once each, in its order, as a
        one-transaction journal, as plain data, read from the change feed; gives back a function that ends it."""
        token = object()  # this following, though the same follower follow twice
        self._rest.followers[token] = follower

        def end() -> None:
            self._rest.followers.pop(token, None)

        return end

    def poll(self) -> int:
        """Gives the followers each transaction the service's store committed since they were last given one, to the
        change feed's head; how many."""
        return self._rest.poll()

    def position(self) -> str | None:
        """The change feed's position its followers were given last: a transaction's id, None for none."""
        return self._rest.head


class _CatchingUp(Transactions.InMemory):
    """The interpreter of a cache layer over the service (`Store`) in the follow mode `CATCH_UP`: a store in memory's,
    which reads the change feed to its head before each transaction it gives."""

    def transaction(self) -> Any:
        self.store._rest_remote.poll()
        return super().transaction()


class _Cached(Builders.Store):
    """A cache layer over the service (`Store`), whose interpreter, in the follow mode `CATCH_UP`, reads the change
    feed to its head before each transaction (`_CatchingUp`)."""

    def __init__(self, remote: Remote, mode: str) -> None:
        super().__init__(remote)
        self._rest_remote = remote
        self._rest_interpreter = _CatchingUp(self) if mode == CATCH_UP else None

    def interpreter(self) -> Any:
        return super().interpreter() if self._rest_interpreter is None else self._rest_interpreter


def Store(transport: Transport | str | Remote, follow: str = CATCH_UP) -> Builders.Store:
    """A cache layer over the service that `transport` reaches, the service at the URL `transport`, or `remote`: a
    `Builders.Store` over it, given the service's schemas by running each install it was given, which reaches it
    through the layer below, as any install does. `follow` is the mode in which what others commit reaches it:
    `CATCH_UP`, before each transaction, or `POLLED`, on `poll()`."""
    if follow not in (CATCH_UP, POLLED):
        raise ValueError(f"a follow mode is {CATCH_UP!r} or {POLLED!r}, not {follow!r}")
    remote = transport if isinstance(transport, Remote) else Remote(transport)
    store = _Cached(remote, follow)
    for plain in remote._rest.call("GET", "/schemas"):
        store.transaction(Plain.FromPlain(store).Transaction(plain))
    return store
