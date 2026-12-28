# 11. Editors without `configurePlugin` take typings over a local socket

The server generates declarations and, in VS Code, the extension passes them to the TypeScript plugin with
`configurePlugin` ([decision 2](0002-no-workspace-writes.md)). Some editors cannot: Zed talks to TypeScript through
vtsls, which offers it no way to configure a global plugin. For them the server can also serve the declarations on a
Unix socket, which the plugin's `standalone` entry reads. There is still one index, in the server, and nothing is
written to the workspace.

## The contract

`packages/typescript-plugin/src/channel/protocol.ts` is its one definition: the plugin runs it and the server bundles
it.

- The editor chooses a **session**, a string naming its work on one workspace, and gives it to both sides: to the
  server as the `typingsChannel` initialization option, to the plugin as the argument of
  `@tatzeroko/typescript-plugin/standalone`.
- The server listens on `/tmp/tatzeroko-<uid>/<hash of the session>.<process id>.sock`. The plugin connects to every
  socket of its session.
- A message is one line of JSON with a channel name, a version and every project's declarations. The latest one is
  sent on connecting. The plugin sends nothing.
- A version the reader does not know is refused, once, in tsserver's log.

Either side may start or restart first. A stopped server's declarations stay until another server of the session sends
its own, so a restart does not leave scripts untyped. A killed server's socket is removed by the next one to start.

## Security

The folder is created with mode 0700 and used only if it is a real folder of the user's own, closed to others; a socket
is connected only if it is one the user created. Any process of the same user can connect, and could as well read the
workspace. Sessions keep windows and editors apart; they are not secrets. On Windows the channel stays off: a named
pipe has no folder to keep other users out of, and Node cannot set its access list.

Custom socket directories must be absolute, private and short enough for the full endpoint including a ten-digit
process id. Cleanup checks the channel filename, socket type and owner before unlinking a dead server's endpoint.

### Windows boundary

[Node's IPC listener](https://nodejs.org/docs/latest-v24.x/api/net.html#serverlistenoptions-callback) exposes
`readableAll` and `writableAll` to widen access.
[libuv creates the pipe](https://github.com/libuv/libuv/blob/v1.x/src/win/pipe.c) with a null security descriptor.
[The default DACL](https://learn.microsoft.com/en-us/windows/win32/ipc/named-pipe-security-and-access-rights)
can grant read access to Everyone and anonymous users. A session hash is discoverable and cannot authenticate
a client or a server. Do not send a snapshot on that connection or depend on a later ACL change.

A Windows implementation needs a transport that restricts access at creation, rejects remote clients and
checks server identity before accepting data, including when another process reserves the name first.
The standalone plugin currently ships JavaScript only and the server's portable engine runs as WebAssembly.
Neither can directly invoke Win32 for those checks. A native binding would require distribution and testing
for the Windows architectures of both endpoints. Keep protocol v1 and leave this transport disabled until
cross-user denial, server identity, restart and concurrent workers are tested on Windows.

## What the plugin keeps out of edits and answers

A declaration file exists only in the plugin's memory, so an edit of it, or a path to it written into a script, would
put something into the workspace that does not work. In every editor the plugin offers no rename, quick fix, refactor
or paste that would do either, and renaming a folder above a project leaves the module names of generated declarations
as they are. An import a refactor writes for an Apex method is written by its module name and stays; one for a label
or a shared type cannot be, so that refactor does nothing, and a paste that needs any such import adds none.

The standalone entry does one thing more, for editors without virtual documents, which would open an empty buffer at a
virtual path. It leaves such files out of references, implementations, call hierarchies, workspace symbols, inlay hint
and documentation links and diagnostic notes. A definition leads through the declaration's source map to Apex or
metadata; where the map has no place for it, as for the `data` of a `@wire` result, it moves to the declaration's mapped
name or is left out. VS Code opens virtual documents, so these answers are not filtered there.

## TypeScript versions

The channel and the standalone entry are tested on TypeScript 5.4 to 6.0. "Move to a new file" on a function that
calls an Apex method works from 5.7; TypeScript 5.5 and 5.6 fail there for any default export of a constant.

## Alternatives

| Option | Finding |
|---|---|
| A preload that intercepts the server's stdout | Worked as a prototype; depends on how the server writes, and cannot be versioned. Replaced |
| A second language server, proxying the first | Two processes to supervise, and a second copy of the routing. Not built |
| A second index inside tsserver | Twice the memory, and two sets of answers. Rejected |
| Generated files in the workspace or a cache | Against [decision 2](0002-no-workspace-writes.md). Rejected |
| `configurePlugin` sent by the editor | Not available to a Zed extension; would replace the channel there, if it becomes so |
| A localhost TCP port | Reachable by every user of the machine, so it would need authentication. Rejected |
