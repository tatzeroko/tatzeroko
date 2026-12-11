# Architecture

Function-oriented, explicitly composed code with clearly owned state. The aim is
that a reader can find where something starts, what it depends on and who may
change its state, without tracing hidden wiring.

Most of this file describes TypeScript forms. The same aims in Rust are in
[Rust crates](#rust-crates); [rust](rust.md) has the language detail.

## Functions or classes

Neither is the goal; a clear contract and clearly owned state are.

- **Functions and factories** suit code that coordinates: services that react
  to a host, schedule work, read files and publish results. Their state is
  private and their API is a small returned type (see
  [Stateful services](#stateful-services)).
- **Classes** suit code whose fields and methods are the contract: an index, a
  pool, a lexer or another data structure with compact internal
  representations, or an object consumers already construct with `new` and
  hold. Keep them.
- **A large class with a public contract** can keep it while its logic moves
  into modules of functions that take only what they read. The class then
  owns the state and the routing, and its methods delegate.
- **Groups of functions without state** are modules, not classes with static
  methods.
- Never convert one form into the other mechanically. A conversion must make
  ownership or dependencies clearer, and keep algorithms, representations and
  caches as they are.

## Composition roots

An entry point creates the few long-lived objects, hands them to the functions
that register behaviour, and starts. Nothing else.

- Keep creation, registration and startup visible in one short function. See
  [composition.ts](../examples/composition.ts).
- Do not hide startup behind a builder, container or "bootstrap" layer.
- Configuration that only exists after a handshake (for example LSP
  `initialize`) is created by the lifecycle code and stored in state, not
  faked at startup.

## Decorators and factories

| Prefix | Meaning | Example |
|---|---|---|
| `create*` | Builds and returns a new instance or service | `createWorkspaceService(options)` |
| `decorate*` | Registers or extends capabilities on an existing object, connection, service or plugin; returns nothing new | `decorateHover(context)`, `fileHost.decorateServerHost(host)` |

- Group decorators by concern: one `decorateLanguageHandlers` calls
  `decorateDefinition`, `decorateHover`, and so on. See
  [decorators.ts](../examples/decorators.ts).
- A decorator registers; the work happens in the handler it registers. Keep
  handlers short by moving conversions into named helpers.
- A decorator may be a free function or a method of a cohesive service, when
  it needs state that the service owns.
- A decorator that creates disposables hands them to the owner's disposal
  list, such as an extension's subscriptions, rather than returning them.
- Use neither prefix for ordinary computations (`resolveDocumentPosition`,
  `toLocations`, `findCompilerConfig`).

### Decorating external APIs

Some hosts expect you to replace methods on objects you do not own, such as a
plugin wrapping a language service. See
[shared-host-state.ts](../examples/shared-host-state.ts).

- **Keep the receiver.** Capture the original with `bind` (or call it with the
  object) before replacing it.
- **Forward arguments unchanged.** Name only the parameters you use and pass
  the rest through, so arguments added in later versions still arrive.
- **Keep the contract.** Same result type, same `undefined` and error
  behaviour; change only what the decoration is for.
- **Wrap once.** If several callers can reach the same object, as with an
  object the host shares, record what is already decorated (a `WeakSet`).
- **Mind other wrappers.** Each decoration wraps the previous one. Document an
  order only when it changes the result.

## Stateful services

A stateful service is a factory that returns a small public API of closures
over private state. Choose the lighter form that fits:

- **Closure**: the logic fits in the factory, and a few `let`s are the whole
  state. No context, no state type, no helper modules.
- **Context**: several functions in separate modules share the state. Then
  build one typed context, as below.

Both forms are in [stateful-service.ts](../examples/stateful-service.ts).

- **Context** = `{ options, state }`. `options` are stable dependencies, typed
  `readonly`, fixed at creation. `state` is mutable, typed, and owned by exactly
  one instance.
- **Public type** first. Declare the service's API as a type and have the
  factory return it, so internals cannot leak by accident.
- **Module functions** take the context, or only what they need: `state`, one
  value, or a callback. Pass the state object when the function needs values
  that change later; pass plain values when it needs them only as they are
  now. See
  [explicit-dependencies.ts](../examples/explicit-dependencies.ts). Reusable
  helpers receive their dependencies as arguments; functions that are part of
  one factory's implementation may use that closure's private state directly.
- **No module-level mutable state.** Two instances must never share state by
  accident, and tests must be able to create fresh ones. For the exception, see
  [Host-owned shared state](#host-owned-shared-state).
- **Late values** (things created after registration) are read from state at
  use, never captured in a closure at registration.
- **Await boundaries** (see [State across boundaries](#state-across-boundaries)).
  State read before an `await` may have changed after it.
  Do not hold a value that can be replaced across an `await`; read it again,
  or re-check it, before acting on it. Snapshot and clear shared collections
  before awaiting, not after. Destructuring at the top of a synchronous
  function is fine: nothing can change until it returns. Values fixed for the
  owner's life may be captured anywhere.
- **Document** who owns the state, which functions may mutate it, and any
  ordering requirement (for example "must run inside the task queue").

### Host-owned shared state

Sometimes the host decides the lifetime, not your code. tsserver, for example,
loads a plugin module once and calls its factory for every project, and all
projects share one server host. State that must span those calls belongs to
the module, because that is the lifetime the host gives you.

- Keep it in the entry module, next to a comment that names the host, what is
  shared and why.
- Build it with the ordinary factories, so tests can still create fresh
  instances; only the entry point holds them at module level.
- Keep per-call state, such as one project's service, in the per-call closure.
- Its lifetime is the process's. Do not add disposal the host never calls.

See [shared-host-state.ts](../examples/shared-host-state.ts).

### A cohesive factory, not a class in disguise

Avoid a factory that declares many `let` variables and hundreds of lines of
nested closures. It is the same god object without the class keyword.

```ts
// Avoid: everything inline, state scattered across closure variables.
export const createIndexer = (options: IndexerOptions) => {
	let workspace = createEmptyWorkspace();
	let isIndexing = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	// ...dozens more lines of state and nested helper closures...
	return { scan: async () => { /* 80 lines */ }, refresh: async () => { /* 60 lines */ } };
};
```

Prefer a factory that creates one typed state object and delegates to functions
in modules named after their responsibility (`indexing.ts`, `schedule.ts`,
`queries.ts`). The factory then reads as a table of contents.

## Module boundaries

Split by responsibility and dependency direction, not by line count.

- A folder for a subsystem with an `index.ts` that holds its factory and public
  type. Re-export only what consumers use; no barrel files that merely forward
  everything.
- A cohesive file of a few hundred lines with two or three closely related
  parts may stay one file. Split when the parts have different dependencies
  or change for different reasons.
- A shared types module is worth having when it breaks an import cycle, for
  example between a class and the modules it delegates to.
- Dependencies point one way: entry → composition → subsystem modules → shared
  types. If two modules import each other, the shared part belongs in a third,
  or one of them has the wrong responsibility.
- Avoid one-function modules unless the function is a genuine boundary (for
  example the only code that touches an unstable external API).
- Do not create symmetrical structures for their own sake. Two subsystems with
  similar responsibilities need not have identical files.

## Package entry points

A package's entry point is its contract with other packages, so it names each
export (`export { a, b } from "./module"`) rather than re-exporting modules
wholesale.

- A private package exports only what something outside it uses. Find every
  consumer, including scripts and other packages' tests, before removing a
  name, and keep names that are part of an exported type's contract.
- The package's own tests import internals from their modules. They do not
  justify an export.
- Do not group exports under comments when the formatter sorts them; the
  comments drift away from what they describe.

## State across boundaries

At some points other code runs before yours continues: an `await`, a lock's
release, a blocking call, a callback, a call into another runtime. What you
hold across such a point needs one of four answers.

- **An owned or immutable snapshot is safe.** A copied value, a version
  number, a frozen object, data behind an `Arc` that nobody mutates: it stays
  what it was. Act on it as a snapshot: it says what was true when taken.
- **Mutable state goes stale.** A reference to replaceable state (the current
  workspace, an open document, a service created later) may be replaced or
  changed meanwhile. Re-read it afterwards, or capture its version and
  re-check before acting, and drop results computed for a state that is no
  longer current. Snapshot and clear shared collections before the boundary,
  not after.
- **A lock held across it stalls or deadlocks.** Every other user waits until
  the outside code returns, and if that code needs the same lock, nobody
  returns. Hold locks only over computation on data you own; when two are
  needed, take them in one documented order.
- **Reentrant calls see half-changed state.** A callback, event handler or
  finalizer can call back into the object that invoked it. Finish the change
  and restore invariants before calling out, or queue the call.

In TypeScript, synchronous code runs to completion, so the boundary that
matters is `await`; reading state at the top of a synchronous function is
fine. In Rust, the borrow checker rules out stale references within a
thread; the risks left are locks, threads and calls across the binding. See
[rust](rust.md#threads-and-locks) and
[native integration](native-integration.md#calls-across-the-boundary).

## Rust crates

The same aims, in Rust's forms.

- **Layers.** A pure core crate computes over data; binding crates convert
  values for one host each; a TypeScript package gives the hosts one API; the
  caller chooses the build and falls back. Dependencies point that way only.
  See [native integration](native-integration.md#architecture).
- **A type with methods owns state** when its fields and invariants are the
  contract: a tree, a store of documents, an extractor with its threads.
  Methods take `&self` or `&mut self`; the owner is whoever holds the value.
- **Functions over borrowed data** answer questions: extraction reads a
  `&Tree`, a batch encoder reads `&[&str]`. They keep no state between calls,
  so they are easy to test, parallelise and port.
- **No global state** in a library: no `static` caches, global pools or
  `lazy` singletons. A thread pool, a cache or a store belongs to an object
  its host can create and dispose.
- **Host capabilities are features.** Code that needs threads or another
  platform facility sits behind a Cargo feature, so a host without it builds
  the same core without that code.
- **Modules** are private by default; `pub(crate)` shares within the crate,
  and `pub` is the contract with bindings and tests. A module's `//!` says
  what it holds.

## When an abstraction earns its place

Introduce one when it does at least one of:

- hides real complexity behind a simpler contract,
- isolates something unstable or external,
- removes duplication that already exists, not duplication that might appear.

```ts
// Avoid: a wrapper that renames without adding anything.
const getDocument = (documents: Documents, uri: string) => documents.get(uri);

// Avoid: a builder for a value the type system already checks. Target is a
// template-literal type, `${Kind}:${string}`, so a literal written where a
// Target is expected is checked just the same; the builder only adds a call.
const classTarget = (name: string): Target => `class:${name}`;

// Prefer: a helper that owns a real rule the callers would otherwise repeat.
/** Undefined unless the document is open and on disk. */
const resolveDocumentPosition = (documents: Documents, uri: string, position: Position) => {
	const document = documents.get(uri);
	const file = toPath(uri);
	if (!document || !file) {
		return undefined;
	}

	return { file, text: document.getText(), offset: document.offsetAt(position) };
};
```

Never introduce dependency-injection frameworks, plugin systems, event buses or
generic repositories without a demonstrated need and the human's agreement.
