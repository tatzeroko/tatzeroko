# Changelog

## 0.3.2

### Patch Changes

- 735a0b6: Improve published package metadata and usage guidance for discovery and installation.

## 0.3.1

### Patch Changes

- 2a2eef4: Link the npm packages to the official documentation and their source directories, and explain how the VS Code extension includes both packages.

## 0.3.0

### Minor Changes

- 8f6f901: Go to definition from Aura, Visualforce, flows, layouts, custom metadata records and Lightning pages to the Apex, fields and components they name. Object-only schema imports (`@salesforce/schema/Product__c`) are typed and lead to the object. Label and schema module names lead to their metadata rather than to generated declarations, and generated declarations no longer appear in auto-imports. Template attributes map to `@api` properties as the LWC compiler maps them. In Apex, `Type name` reads `Type` as a type even beside a variable of the same name, and code outside package directories (recipes, scratch-org configuration) resolves its project's classes in the project's namespace. Hover on schema imports names the field or object.
- 1e7d9c3: Typed Apex declarations held in memory, with go to definition into Apex and fields, references across Apex and components, isolated Salesforce projects, and no native dependencies.
- c58b8c5: Custom labels, custom permissions, static resources and message channels: typed imports that show a label's text and lead to its XML, completion of their module names, and references from Apex, components, Aura, Visualforce, flows and formulas, with dynamic `Label.get` calls reported as undecided. Imported schema fields are typed and lead to their metadata. Template attributes lead to the `@api` members they set, and back. References to custom metadata fields include the records that set them. Package dependencies resolve through `packageAliases` and package IDs. The server reports its status for troubleshooting.

### Patch Changes

- 5646c3d: Errors in open scripts are checked again when Tatzeroko's declarations change. A script opened before the declarations arrived, or one importing an Apex method that was added later, kept showing "Cannot find module" until it was edited.
- 04388e6: Fewer wrong answers.

  Answers in a project's own namespace come only from that project and from the projects it declares as dependencies. Where two declarations claim a module or component equally, Tatzeroko gives no answer instead of picking one.

  Typing and navigation:

  - Generated declarations type a name that nothing declares as `any`, not as a record; names with an SObject suffix such as `__c` are still records.
  - Inline queries are typed correctly: `SELECT COUNT()` gives `Integer`, and aggregate queries give `List<AggregateResult>`.
  - Comparisons inside call arguments and loop variables outside braces resolve correctly.
  - Commented-out metadata and imports inside strings are no longer read as references.

  The TypeScript 7 overlay:

  - no longer loses a change made during an update;
  - no longer answers from a replaced session;
  - reads JSONC without altering strings;
  - keeps a file's index when the file cannot be read.

  The TypeScript plugin keeps file watchers and module resolution current, and reads only Jest's module functions as module references.

## 0.2.0

### Minor Changes

- 26e6db4: Generate TypeScript declarations from @AuraEnabled Apex methods, resolve @salesforce/apex/_ and c/_ LWC imports, and keep virtual typings in sync across the VS Code extension ↔ language server ↔ TS plugin pipeline.

## 0.1.2

### Patch Changes

- 4a148fa: Fix publishing to include compiled output

## 0.1.1

### Patch Changes

- 8a17c77: Fix incorrect project identification in TypeScript workspaces, ensuring reliable module resolution for nested jsconfig.json and tsconfig.json projects.

See [releases](https://github.com/tatzeroko/tatzeroko/releases).
