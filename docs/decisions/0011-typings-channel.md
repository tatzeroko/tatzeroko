# 11. Editors without `configurePlugin` take typings over a local socket

The server generates declarations and, in VS Code, the extension passes them to the TypeScript plugin with
`configurePlugin` ([decision 2](0002-no-workspace-writes.md)). Some editors cannot: Zed talks to TypeScript through
vtsls, which offers it no way to configure a global plugin. For them the server can also serve the declarations on a
Unix socket or a Windows named pipe, which the plugin's `standalone` entry reads. There is still one index, in the server, and nothing is
written to the workspace.

## The contract

`packages/typescript-plugin/src/channel/protocol.ts` is its one definition: the plugin runs it and the server bundles
it.

- The editor chooses a **session**, a string naming its work on one workspace, and gives it to both sides: to the
  server as the `typingsChannel` initialization option, to the plugin as the argument of
  `@tatzeroko/typescript-plugin/standalone`.
- The server listens on `/tmp/tatzeroko-<uid>/<hash of the session>.<process id>.sock`, or on a
  [pipe](#windows). The plugin connects to every one of its session.
- A message is one line of JSON with a channel name, a version and every project's declarations. The latest one is
  sent on connecting. The plugin sends nothing but, on a pipe, the handshake.
- A version the reader does not know is refused, once, in tsserver's log.

Either side may start or restart first. A stopped server's declarations stay until another server of the session sends
its own, so a restart does not leave scripts untyped. A killed server's socket is removed by the next one to start.

## Security

The folder is created with mode 0700 and used only if it is a real folder of the user's own, closed to others; a socket
is connected only if it is one the user created. Any process of the same user can connect, and could as well read the
workspace. Sessions keep windows and editors apart; they are not secrets.

Custom socket directories must be absolute, private and short enough for the full endpoint including a ten-digit
process id. Cleanup checks the channel filename, socket type and owner before unlinking a dead server's endpoint.

### Windows

On Windows the server listens on `\\.\pipe\tatzeroko-<keyed session hash>-<process id>-<instance>-<proof>`, and only when
both sides are also given a **secret**: the `secret` of the `typingsChannel` initialization option and of the plugin's
argument, at least 32 characters. Without one the channel stays off.

The pipe itself keeps nobody out.
[Node's listener](https://nodejs.org/docs/latest-v24.x/api/net.html#serverlistenoptions-callback) cannot set an access
list, [libuv creates the pipe](https://github.com/libuv/libuv/blob/v1.x/src/win/pipe.c) with a null security
descriptor, and
[the default DACL](https://learn.microsoft.com/en-us/windows/win32/ipc/named-pipe-security-and-access-rights)
grants read access to Everyone and anonymous, also from other machines over SMB. Pipe names are listable by anyone,
and anyone may create one that is not taken. So the two ends authenticate each other
(`channel/handshake.ts`):

1. The plugin sends a nonce.
2. The server sends its own nonce and an HMAC-SHA256, keyed with the secret, of `server`, the pipe's name and both
   nonces.
3. The plugin verifies it and sends the same for `client`. Only now does the server send declarations, and the plugin
   read them.

| Threat | Answer |
|---|---|
| Another user or a remote machine reads the pipe | It gets nothing: the server is silent until a proof |
| A pipe created under a session's name | Its name lacks the proof; the plugin does not open it |
| A dead server's name taken over | The plugin does not reopen a pipe that closed after sending declarations, and a server without the secret fails the handshake |
| Relaying, reflecting or replaying a handshake | The proof covers the pipe's name, the direction and fresh nonces |
| Connections that never prove anything | 10 seconds each, 16 at once, the oldest dropped first; lines of 256 bytes |
| Another pipe server joining the same name | The default DACL gives others no right to create instances |

What remains:

- A process that can create pipes can **delay or deny** the channel, for example by connecting faster than the plugin
  completes a handshake. It cannot read or change declarations.
- A named pipe server may
  [impersonate](https://learn.microsoft.com/en-us/windows/win32/api/namedpipeapi/nf-namedpipeapi-impersonatenamedpipeclient)
  a client it has read from, and Node cannot forbid that when connecting. It takes `SeImpersonatePrivilege`
  (administrators and service accounts) and, here, a dead server's name, taken before a newly started tsserver looks
  for pipes.
- Administrators, and any process of the same user that can read the secret, are trusted, as they can read the
  workspace.
- The secret is only as private as the editor keeps it. It must come from a cryptographic random generator, be kept
  from other users, stay out of the workspace and out of logs. It is part of the `initialize` request, so an editor's
  protocol trace records it.
- A plugin remembers the name of every pipe it will not open again, one per stopped server, for as long as tsserver
  runs: about 130 characters each. Forgetting a name once it is gone would let the plugin open a pipe under it that
  another account made later, so the list is left to grow.

### Observed with a second account

Run once on a hosted Windows Server runner, against this server and plugin, with a second local account in `Users`
only:

| The second account | Result |
|---|---|
| Lists pipes | Sees the name |
| Opens the pipe read-only | Opens it and reads nothing |
| Opens it to read and write, with or without the secret, directly or over the loopback share | Refused (`EPERM`) |
| Creates another instance of the name | Refused (`EADDRINUSE`) |
| Reads the owner's secret file in their profile | Refused (`EPERM`) |
| Opens the pipe read-only some 70 times a second for 30 seconds | The owner's plugin still received its declarations |
| Takes a stopped server's name | A plugin that had used it did not go back; a new one refused it and sent no proof |

So under the default DACL an account without rights on the pipe cannot even send a proof. That is the system's
default, not something the channel sets, and the handshake does not rely on it. Not tried: another machine over SMB, an
account with impersonation rights, a faster or longer flood, and Windows client editions.

Unix sockets need no secret and are unchanged: protocol version 1, with a `secret` ignored.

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
| A localhost TCP port | Reachable by every user of the machine, and a port says nothing about who listens. Rejected |
| A native binding that creates the pipe with its own access list | Would keep others from opening it, but needs a binary for each Windows architecture of both endpoints. Not built |
