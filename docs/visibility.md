# What each index lets a file see

Each semantic index decides which declarations code may refer to. Salesforce's
packaging rules differ by metadata kind, so the indexes do not all share one
rule. This page records each rule, so that a difference is a choice rather than
an accident (#88). Paths are relative to `packages/core/src`.

## The shared base

`WorkspaceModel` (`workspace/model.ts`) answers these questions. None looks at
namespaces.

- **`visibility(from, to)`**: how one package directory sees another.
  - `own`: the same package directory, or unpackaged source of the same project.
  - `declared`: `from` lists `to`'s package among its `dependencies`. It can name
    the package by name, by package ID (0Ho), or by the ID (04t) of a version
    that `to`'s aliases list. With `calculateTransitiveDependencies`, the
    packages those depend on count too.
  - `undeclared`: anything else. A directory without a package name is never
    `declared`.
- **`reaches(project, file)`**: whether the file is in the project, or any
  package directory of the project declares the file's package.
- **`links(from)`**: each dependency `from` declares, with the version it pins and
  the workspace source that stands in for it.

### Pinned versions and workspace source

A dependency may pin a released version: an alias such as `Logger@4.14.0-0`, its
04t ID, or a `versionNumber`. Navigation still follows the package's source in
the workspace, at whatever version that source is (`4.19.5.NEXT`). This keeps
ordinary monorepos working, where a package pins its sibling's last release while
the sibling's source has moved on.

That source is never presented as the pinned release:
- **Matching versions prove nothing.** Equal version numbers do not make the
  source that release.
- **Aliases name releases.** An alias in the source's own manifest that lists
  the pinned version's ID says which package the ID belongs to. It does not say
  that the source still matches that release.
- **Compatibility is unknown.** `links` reports it as `unknown`. Deciding it needs
  an exact-version contract of the pinned release, which Tatzeroko does not read
  yet.

Package IDs, version IDs, version numbers and visibility stay separate fields.
The server's status lists each dependency with its pin and source.

Dependencies say which packages are installed together. Whether code may use
something in them is a separate question, answered by the index (and, for Apex
members, by the resolver's `is_accessible`).

## Rules by index

The five cases asked are:
- **Own:** the asker's own project.
- **Declared:** a project the asker declares as a dependency.
- **Same namespace:** an unrelated project with the asker's namespace and no
  dependency. It stands for another org: its names would pass for the asker's own.
- **Other namespace:** a project with another namespace.
- **Several:** more than one equal candidate.

| Index | Own | Declared | Same namespace, unrelated | Other namespace | Several |
|---|---|---|---|---|---|
| Apex types: `Declarations::resolve` (`crates/tatzeroko-core/src/semantic_db/declarations.rs`) | `own`; a sibling package it does not declare is `undeclared` | `declared` | not from Apex; from metadata, or with `crossProjectApex`, `undeclared`, and only `global` or `@NamespaceAccessible` types, an inner type also within its outer types' modifiers | written `ns.Name`, `global` types only (and inner types only within `global` outer types); `declared`; from metadata, or with `crossProjectApex`, also `undeclared` | all of the best rank (`own`, then `declared`, then `undeclared`); callers must not pick |
| Apex members: `Resolver::is_accessible` (`semantic_db/resolver.rs`) | the access modifier decides | the type's rule, then the modifier | as declared | `global` members only | overloads the compiler would see; then those the arguments fit |
| SObjects and fields: `SObjectIndex.object` (`metadata/sobject-index.ts`) | yes | yes, through `reaches` | no | yes, prefixed `ns__`, no dependency needed | merged into one view; a field they declare differently (type, referenced object, relationship or roll-up, compared without case) is left out |
| Child relationships: `SObjectIndex.childRelationship` | yes | **no** (see below) | no | no | none unless exactly one; a lookup counts only where the field view answers it from the same file, so identical duplicates count once and a field declared differently not at all |
| LWC modules: `LwcIndex.components` (`lwc/lwc-index.ts`) | `c/name`, preferred | `c/name` | no | `ns/name` from any project of that namespace, when the component's bundle is exposed; never from a project without one | the own project's; otherwise none |
| Named metadata: `NamedIndex.resolve` (`metadata/named-index.ts`) | yes, preferred | yes | no | only with the namespace written, and not `protected` | all; only the own project's when it has any |
| Apex in generated typings (`typings/generate.ts`, `typings/apex-types.ts`) | unprefixed | unprefixed, through `reaches` | no | `ns.` when class and method are `global`; no dependency needed | the own project's; otherwise none |

Notes:
- Only the Apex engine asks which package directory a file is in. The other indexes
  work per project, and `reaches` counts a dependency declared by any package
  directory of it.
- An LWC component of another namespace counts only when its `.js-meta.xml`
  says `isExposed` is true, as Salesforce requires (#55). A bundle whose
  metadata is missing or lacks a complete `LightningComponentBundle` root
  exposes nothing. The reader checks that outer root and the flag; it does not
  validate the full XML schema. Same-namespace use, the project's own
  components included, does not read the flag.
- Apex keeps to the asking file's project and the packages it declares
  unless `tatzeroko.experimental.crossProjectApex` is on. The project is the
  boundary: a sibling package directory of the same project stays visible,
  ranked `undeclared`, and a file outside every project sees no project's
  classes. Files outside every project see each other.
  - The engine applies it (`Declarations::resolve`): without the option, a
    type of another project that an Apex file does not reach through a
    declared dependency does not resolve. Every step of an expression, every
    supertype and every field or return type resolves from the Apex file
    that writes it through the same rule, so no answer rests on such a type
    (#292). The server reads the option at start and passes it to the engine
    in the layout (`apexLayout` in `semantic/apex-host.ts`).
  - The rule applies only where the asking file is Apex (`.cls`,
    `.trigger`), as the server's routing does. Metadata and markup that name
    a class, such as a Visualforce page's or an Aura component's controller
    and a Flow's Apex action, find it in any project, as before. A supertype
    of that class still resolves from the class's own file, within its
    project.
  - Members inherited from a supertype that does not resolve this way are
    unknown, as for a supertype missing from the workspace: the type's own
    members are still answered, the hierarchy is incomplete, and an
    overload count may miss the inherited overloads.
  - With the option on, a type of a project the file does not reach resolves
    as `undeclared` when nothing closer exists. Several such candidates are
    ambiguous and none is picked. One is used even when it is the only type
    of that name in an unrelated project, which is what the option asks for.
  - The language server checks the declarations of each answer again, as a
    second line (`canSeeApexDeclaration` in `language-server/src/routing.ts`).
    Each signature names the file that declares it.
  - A completion item names the files of its types only where the engine
    ranks a type neither `own` nor `declared`. The server allows every `own`
    and `declared` type anyway, so it shows an item without files.
  - Items that name no Apex declaration carry no files: variables and
    parameters, SObjects, their fields and relationships.
  - A completion item whose overloads include one the file may not see is
    left out, and so is signature help for such a call, as the rest would
    count and select the overloads wrongly. The engine no longer answers such
    an overload, so this too is a second line.
  - Hovers in Apex describe labels, SOQL names, and SObjects, their fields
    and relationships, with fields from an org snapshot. They show no Apex
    declaration.
- Across namespaces, metadata needs no declared dependency. A namespace written
  in the reference says which package is meant, and an org with the package
  installed has it.

## Differences judged unintended

- **Child relationships ignore declared dependencies.** A lookup declared in a
  dependency's object is not found from a dependent project. Every other
  metadata rule follows `reaches` (#152; #169 fixes it within a namespace).
- **Typings compare namespaces with their case.** `modulePrefix` compares
  `namespace === project.namespace`; every other index ignores case, as
  Salesforce does (#166).
