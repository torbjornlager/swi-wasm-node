# Browser Actor Transport, version 1

This document defines the WebSocket transport used between a SWI-WASM
browser runtime and an ACTOR-profile Web Prolog node.  It is deliberately a
transport contract, not a browser UI contract: another WASM host can
implement it without the Discovery Hub or the demonstrator JavaScript.

## Connection and authority

A browser opens an outbound `wss://<node>/ws` connection.  The node applies
its normal WebSocket route, authentication, quota, and `Origin` policies.
Each connection owns the actors and toplevel sessions it creates.  On close,
the node reaps those resources.

Browser-local actors are represented to the node by connection-scoped
virtual recipients:

```prolog
browser_actor(ConnectionId, worker_actor(Id))
```

They are never accepted as client-supplied destination pids.  The node
creates them only by rewriting the sender supplied with a browser `send`
command, and can therefore route replies solely to the originating socket.
For version 1, `browser_from` is rewritten only when it is the first argument
of the sent message—the conventional actor reply-pid position. Other
occurrences are ordinary message data and are never rewritten.

## Pids

Remote server actor and toplevel pids use the standard distributed form:

```prolog
Id@'https://node.example'
```

The browser may retain an internal resource-kind table keyed by this pid;
the pid itself does not expose that implementation detail.  Legacy
`remote_toplevel(Id, URL)` values are accepted only for an in-memory upgrade
transition and are not part of version 1.

## Commands

Commands are JSON objects with a `command` field.  Prolog terms are supplied
as Prolog source text in the named term fields.

| Command | Required fields | Result/events |
| --- | --- | --- |
| `spawn` | `goal`, optional `options` | `spawned` |
| `send` | `pid`, `message`, optional `browser_from` | `actor_message` when a virtual browser recipient is addressed |
| `exit` | `pid`, optional `reason` | actor lifecycle events |
| `monitor` | `pid`, optional `ref` | installs a browser-owned monitor; the node later emits `down` |
| `demonitor` | `ref` | removes the browser-owned monitor |
| `toplevel_spawn` | optional `options`; source is supplied as a `src_*` spawn option | `spawned` |
| `toplevel_call` | `pid`, `goal`, optional `options` containing `template/1`, `limit/1`, `offset/1`, or `once/1` | `success`, `failure`, `error`, `timeout` |
| `toplevel_next` | `pid` | `success`, `failure`, `error`, `timeout`; inherits the preceding call's `limit` |
| `toplevel_stop` / `toplevel_abort` / `toplevel_halt` | `pid` | `stop` / `abort` / `halted` |

The node owns parsing and policy enforcement.  Browser runtimes must not
infer permissions from the advertised node profile.

## Events

Events are JSON objects with a `type` field.  Standard node events preserve
the established Web Prolog WebSocket protocol (`spawned`, `success`,
`failure`, `error`, `output`, `prompt`, `timeout`, `down`, and lifecycle
events).  In particular, Prolog I/O uses only the canonical public fields:

```json
{ "type": "output", "pid": 56120932, "data": "hello" }
```

I/O provenance and node-to-node terminal suppression are internal concerns;
they do not add members to this event.  A browser transport additionally
accepts:

```json
{
  "type": "actor_message",
  "target": "worker_actor(2)",
  "message": "pong"
}
```

The browser delivers this to its local mailbox.  For remote toplevel calls,
the browser converts node result events into the normal local mailbox terms,
for example:

```prolog
success(42@'https://node.example', [plato], true)
```

## Lifecycle and recovery

Version 1 requires an implementation to surface remote errors rather than
leaving a local `receive/1` blocked. It must also treat socket closure as a
transport failure for all pending requests.

`monitor/2`, `demonitor/2`, `down/3`, and remote `exit/2` are implemented
for browser-owned remote actors and toplevels. A monitor installed as part of
`spawn/3` uses the remote pid as its reference; an explicit `monitor/2`
uses the supplied/generated reference. When the target exits, the browser
receives the normal local mailbox message:

```prolog
down(Pid, Ref, Reason)
```

The node itself monitors every actor spawned over the connection and sends
that `down`, with a reference of its own, after the downs of the browser's
monitors on the actor. It accepts a browser `monitor` command only while the
actor lives. The browser treats a `down` that matches none of its monitors as
the actor's end: it delivers it to any of its monitors on that actor that are
still waiting, and answers a later monitor of the actor locally, without
asking the node. As for a local actor, the spawn's own monitor then observes
the recorded reason and any other monitor observes `no_process`.

The monitor of `spawn/3`'s `monitor(true)` therefore sends no `monitor`
command: the node's own `down` serves it, so it cannot lose a race with a
short-lived actor, and it observes the node's reason. Only an explicit
`monitor/2` sends the command.

Socket closure rejects pending requests and delivers
`down(Pid, Ref, connection_closed)` for monitors associated with that
connection. Automatic reconnect, monitor restoration after reconnect, and
cross-connection naming/service recovery are not part of version 1.

The browser coordinator owns the observation filter. Successful `demonitor/2`
withdraws that filter before replying to the caller or applying `flush`, so
late peer notifications cannot recreate it. Peer bookkeeping uses the existing
connection and does not reopen a socket. If coordinator withdrawal cannot be
confirmed within two seconds, the call raises
`error(remote_demonitor_timeout(Pid), Context)`, preserves the monitor for retry
and leaves queued notifications untouched. A delayed timed-out withdrawal is
cancelled. After declared connection loss, local withdrawal suffices.

## Compatibility

The wire version will be negotiated before a client relies on optional
features.  Version 1 is backward-compatible with existing `/ws` command
names and event shapes; additions must be capability-gated and preserve
unknown-event tolerance.
