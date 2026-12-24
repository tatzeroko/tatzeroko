# Navigation expectations

Small Apex workspaces whose expected navigation answers are written down,
with how far the files decide each one. `test/semantic/navigation.test.ts`
checks them against today's engine where a capability exists: definitions,
references, type hierarchy, implementations of types, method
implementations through an approximation, document
symbols as the language server maps them to LSP (its `document-symbols.ts`:
kinds, names, details and the marker at each name), workspace symbols and
outgoing calls as the engine answers them, and incoming calls as the host
answers them. The others stay pending as specification for Batch 005:
method implementations beyond the approximation.
`format.ts` reads the format and knows nothing about the engine, so other
tools can reuse it. `test/navigation-format.test.ts` tests the format once;
the runner runs on each build.

```sh
pnpm -C packages/native test:conformance   # both builds, among the other suites
pnpm -C packages/native exec vitest run --project semantic-wasm test/semantic/navigation.test.ts
```

## A fixture

Each directory under `fixtures/` asks one question and holds:

- one or more `sfdx-project.json` files. Each one is a project, and where it
  sits is its root;
- Apex files (`.cls`, `.trigger`) with markers;
- `expectations.json`.

Any other file is refused. The runner indexes the files under the virtual
root `/fixtures/<name>`, so answers do not depend on the checkout.

### Markers

`/*@name*/` placed directly before a token names that token's position:

```apex
public class /*@Circle*/Circle implements Shape {
	public Decimal /*@Circle.area*/area() { return shape./*@site.area*/area(); }
}
```

- A name holds letters, digits and `_ . : -`, and is unique within a fixture.
- No whitespace, comment or second marker may follow the marker, so no two
  markers share an offset.
- A marker may not stand inside a string literal or a comment: there it
  would change the text the engine reads.
- The runner removes every marker before the engine reads a file. The engine
  never sees one, so a marker cannot change an answer.
- By convention, a declaration's marker is its qualified name (`Circle.area`)
  and a call site or use is `site.<what>` or `use.<what>`. When a fixture has
  several declarations of one name, a prefix tells them apart
  (`alpha.Util`, `print.String`).

### Queries

`expectations.json` is `{ "description": "...", "queries": [...] }`. A query
is one of:

| `feature` | Asked at | `expect` |
|---|---|---|
| `definition` | `at`: a marker | `{ items }` |
| `references` | `at` | `{ items, complete }`; items carry `relation` |
| `implementations` | `at` | `{ items, complete, outside? }` |
| `typeHierarchy` | `at`, `direction`: `supertypes` or `subtypes` | `{ items, complete, outside? }` |
| `incomingCalls`, `outgoingCalls` | `at`: the callee or the caller | `{ items, complete, outside? }`; items carry `from` and maybe `via` |
| `documentSymbols` | `file`, relative to the fixture | `{ symbols }`, a tree |
| `workspaceSymbols` | `query` | `{ items, complete }`, in order, with identities |

Every query may add `note`, which explains the expectation. A query at a
marker may add `divergence` and `observed` together, or `unchecked`
(below). `complete` is false when the answer may miss items it cannot list,
for example because of text that is cut off or a supertype outside the
workspace. `outside` lists names as written that lie outside the workspace.
Together these follow the plan's shape, `{items, complete, outside,
unresolved}`. Unresolved places are items of class `unresolved`, not a count.

### Items and their certainty

An item is `{ "at": "<marker>", "class": "<class>" }`. The fields are:

- `at` names the declaration the item is about. For an `unresolved` item,
  `at` names the place that could not be decided.
- `from` is the call site, in call features.
- `via` is the declaration that a `possible` call resolves to statically,
  such as the interface method.
- `relation` is `direct`, `mayDispatch` or `override`, in references.

These are the five classes:

| Class | Meaning |
|---|---|
| `confirmed` | The files decide it: a static call, a declared override, a name that resolves to one declaration. |
| `possible` | The files justify it but do not decide it. Examples are a call through an interface or a virtual method that may dispatch here, and a method whose unfinished parameter list is partial evidence. |
| `ambiguous` | One of several candidates the files do not choose between, such as an argument that fits two overloads. Each candidate is listed. |
| `incomplete` | The only candidate, whose declaration is unfinished, such as a method whose parameter list is still being typed. It is a useful place to go, but one candidate is not several, and the files do not decide it. |
| `unresolved` | A place whose target the files do not decide at all, such as a call on a type the workspace does not declare. |

The rules from the owner's decisions are:

- Runtime dispatch is never `confirmed`.
- A method with an unfinished parameter list never establishes a signature,
  an arity, an overload choice or an override. A call whose only candidate
  it is, is `incomplete`; beside other candidates it is `ambiguous`; as an
  implementation it is `possible`. It is never `confirmed`.
- A call's static target is `confirmed`, also when it is abstract or an
  interface method. The declarations it may dispatch to are `possible`, with
  `via` naming that target.
- Where the files do not decide, the class says so. Nothing is a likely guess.

Document and workspace symbols list declarations, which syntax decides, so
their entries are always `confirmed`. A workspace symbol carries `project`,
the project root relative to the fixture or `.`, and `namespace`, empty for
none. It may also carry `packageDirectory` and `container`. Equal names come
in a fixed order, so the order is part of the expectation.

Unknown fields, unknown markers, unknown classes and missing required fields
fail the fixture. A misspelt key is never ignored.

## Checked, approximated and specification

The runner's `CHECKERS` map turns a feature's answer into items:

- `definition`: `HostWorkspace.definitions`. Spans carry no certainty, so it
  is read from the count: one span is `confirmed`, several are `ambiguous`,
  none is `unresolved`.
- `references`: `HostWorkspace.references`. A certain direct use is
  `confirmed`. A certain `mayDispatch` or `override` use is `possible`. A
  use the report marks `incomplete` is `incomplete`; any other use that is
  not certain is `ambiguous`, and an undecided one is `unresolved`.
  `complete` is the report's.
- `implementations`: at a type, the engine's `implementationsAt`, whose
  items are `confirmed`. At a method, approximated by the engine's
  `relations`, and labelled so in the test name. It checks only queries at
  a method whose expected items are all `confirmed`, without the method
  itself and without `outside`. `relations` has no certainty classes and
  never lists the asked method. Other method queries carry `unchecked`
  with the reason, and stay specification.
- `typeHierarchy`: prepared with `itemsAt` at the marker, then `supertypes`
  or `subtypes` of the prepared key. Items are `confirmed`; each candidate
  of a supertype that may mean several types is `ambiguous`; `outside` and
  `complete` are the answer's.

Workspace symbols are checked apart from that map, as their queries name
no marker: the engine's `workspaceSymbols` at the server's limit of 256,
compared in order. Each entry is `confirmed`; `project` and
`packageDirectory` become relative to the fixture, a trigger is `event` and
an enum value `enumMember`. Where an expected item leaves out
`packageDirectory` or `container`, today's answer leaves it out too.

- `outgoingCalls`: the engine's `callsFrom`, asked of the caller that
  `itemsAt` gives at the query's marker, which must be one `confirmed`
  declaration. Each callee is an item per call site, with the engine's
  class and `via`; each candidate of an ambiguous call is `ambiguous` from
  its site; an unresolved call is `unresolved` at its site. `complete` and
  `outside` are the engine's.
- `incomingCalls`: the host's `incomingCalls`, asked of the callee that
  `itemsAt` gives at the query's marker, over the fixture's files. Each call
  is an item at its caller, from its site, with its class and `via`, a
  declaration's marker or a platform member as written. `complete` is the
  host's; incoming calls name nothing outside.

A type hierarchy query also checks, beside its specification, where a
hierarchy would be prepared: the engine's `itemsAt` at the query's marker,
and at each expected item's, gives one `confirmed` type declared there,
which `itemOf` finds again by its key.

Each checker lists the item signatures its mapping can produce: a class, or
in references a class and a relation. It also says whether its answer names
`outside` names; only `typeHierarchy`, from `supertypes`, and `outgoingCalls` do. A query that expects anything else could
never pass. Such a query, or one a checker declines for another reason,
must say so with `"unchecked": "<reason>"`; it then stays specification.
Without `unchecked` it fails, naming what the checker cannot express, so
editing a checked query never silently makes it pending. `unchecked` on a
query the checker can run fails too, as does `unchecked` on a feature
without a checker. The definition at `site.solo` in `unfinished-parameters`
is one such query: it expects `incomplete`, and definitions carry no
certainty. The validator does not refuse such pairs, because the format is
the same for every checker and a later checker may produce them.

A query is therefore pending only when its feature has no checker, or when
it carries `unchecked`.

Every other query is registered with `it.todo` and its reason, so it shows as
pending and never passes. The runner compares the classes, places,
relations, `complete` and `outside`. A wrong class fails as surely as a wrong place,
and the runner's own tests prove it for definitions and references.

### Divergences

When today's checked answer differs from the expectation, the expectation
stays as it is and the engine is not changed. The query gets `divergence`,
which says why the answer differs and whether that is a defect, and
`observed`, which is today's answer in the shape of `expect`. The runner
then asserts that today's answer equals `observed`, so any change in the
engine fails the test. When today's answer equals `expect`, the test fails
with a message to remove `divergence` and `observed`. A `divergence` on a
query that is not checked fails too.

### Switching a feature from specification to checked

When a feature lands, add its entry to `CHECKERS`. The entry calls the new
question and maps its answer to items with the same classes. If the answer
already carries certainty, the mapping only renames it. From then on every
query of that feature runs. Each one that fails is either a defect to fix or
an expected difference to record as `divergence`. The expectation itself is
never adjusted to fit. Replace an approximation, such as `implementations`
through `relations`, with the real question in the same way. Its declined
queries then become checked.

## Readings

These expectations read the owner's certainty principles where the files
alone do not say how to write them. Three were revised after review against
those principles:

- Outgoing calls through an interface or an overridable method list the
  method the call resolves to statically as `confirmed`, and the
  implementations as `possible` with `via` naming it. A call's static target
  is decided by the files; only the dispatch is not.
- An unresolved call is listed as `unresolved` and does not make outgoing
  calls incomplete: the call sites are complete, and the answer says which
  target it could not decide. An LSP answer leaves unresolved calls out, so
  there the list must not appear complete; the prepared item's `detail`
  says so.
- A use whose only candidate is unfinished is `incomplete`, not
  `ambiguous`. References report it as `certain: false` with
  `incomplete: true`, and still list it. Definitions still go to the
  unfinished candidate.

These are readings the owner has not confirmed:

- A certain `override` use in references is `possible`: it calls a
  declaration that overrides the asked one, and reaches the asked one only
  if that declaration calls it.
- Workspace symbols of the same name are ordered by project root. Editors
  may sort them again, so this is a rule for a deterministic answer.
- Document symbols list a trigger as `event` with its SObject as written as
  the detail. A method's or constructor's detail is its parameter types as
  written, such as `(Integer, String)`, then its annotations such as
  `@IsTest` (the owner's decision for 005B); a type's detail is its
  annotations. Each field declarator is its own symbol.
- Type hierarchy subtypes are direct subtypes only.

## Later: semantic diagnostics

Semantic diagnostics can reuse this format unchanged in its parts:
fixtures, markers and the loader in `format.ts`. A `diagnostics` query would
take `file` and expect items whose `at` marks where each diagnostic starts.
Each item would carry a code and the same certainty classes. A `confirmed`
item must be reported. A `possible` item may be reported only as a hint.
`ambiguous` and `unresolved` places must not be reported as errors. An
empty `items` with `complete: true` says the file has no diagnostics. A CLI
can then run the same fixtures through its own checker entry and compare
its output with the editor's. None of this is built.

## Fixtures

| Fixture | Question |
|---|---|
| `interface-implementers` | Implementations of an interface, directly and through an interface that extends it. |
| `override-chain` | Abstract, virtual and override, two levels deep, and a call through `super`. |
| `overloads` | Arguments that fit one overload exactly, and a `null` that fits two. |
| `call-certainty` | A call through an interface, a static call, a call on a non-virtual class and a call on an undeclared type. |
| `unfinished-parameters` | An unfinished parameter list as the only candidate, beside a finished overload, and as an implementation. |
| `truncated-file` | A file cut off inside a method body. |
| `truncated-supertypes` | An `implements` list that ends in a comma. |
| `duplicate-projects` | Two projects declaring the same class, one with a namespace, and a third project that declares none. |
| `nested-projects` | A project inside another project's package directory. |
| `overlapping-package-roots` | A package directory inside another package directory of the same project. |
| `document-symbols` | Fields, a property, a constructor, nested types, enum values, `@IsTest` and a trigger. |
