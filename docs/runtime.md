# Runtime implementation guide

This runtime is UI-independent. Shared knowledge is supplied by the host; the
packaged default database is empty. Historical demonstrator verification links
in the guide refer to the extraction source repository.

# SWI-WASM runtime implementation guide

The [Web Prolog language manual](https://github.com/torbjornlager/trinity-demonstrator/blob/main/web/manual.html) is the shared API reference for
all nodes. This guide records browser implementation details and operational
limitations; it does not define a separate browser language.

## Worker and compatibility main engine

The high-level `SwiWasmNode.create({mode:'worker'|'main', ...})` session API
supports both models. Worker is the default. Main uses the same `open`, `query`,
`next`, `stop`, `abort`, `input` and `dispose` methods and public answer events.
The session host serializes initial statechart preloading, application source
loading and the first query; older compatibility hosts retain background preload.
Main sessions load source once, preserve edits, and use the existing heartbeat
driver with native variable-name capture and Worker-compatible display rows.
Default enumeration is unbounded; `limit` batches lazy pages, `offset` skips
initial solutions, and `once` cuts after the first page. A partial limited page
is delivered before an ordinary exception, which is reported on `next`.
Attributed answers are rejected with `representation_error(constraints)`.

Only one high-level main session can own the page-global bridge at a time.
Disposal rejects pending client work, cancels input and mailbox waits, resets
actors and timers, closes transports and disposes the promise store. Ownership
is held until initialization and active queries finish unwinding, so reopening
cannot race stale bridge installation. Late input completions are ignored.
In both execution modes, aborting a query waiting at `read/1` cancels its
pending prompt. The next `input` call answers the next outstanding request.
Initialization failure also releases ownership. Worker sessions may coexist.
Legacy direct `initSwiWasmSession` callers must not initialize a separate main
engine alongside a high-level main session on that page.

The Worker runtime runs each actor in its own Web Worker and SWI-Prolog engine.
The optional main-thread compatibility runtime runs shell queries in a shared
page engine; actors spawned from it still use Workers. Their implementations
live in [swi_wasm_actor_worker.js](../web/swi_wasm_actor_worker.js) and
[vendor/swi-wasm-node.js](../web/vendor/swi-wasm-node.js). The demonstrator supplies
presentation adapters through the host interface; the
[independent minimal host](../web/vendor/swi-wasm-minimal.html) uses the same runtime.
The [extraction inventory and host API](https://github.com/torbjornlager/trinity-demonstrator/blob/bf0d645ba5d906269b1a6b0a77c95d9be73badd6/docs/SWI_WASM_NODE_EXTRACTION.md)
record the repository boundary. Statechart
interpreter sources are under [prolog/web_prolog/wasm](../prolog/web_prolog/wasm/).
The main engine has DOM access and cooperative interruption; Workers can be
terminated by the browser. Neither remains alive after its page is destroyed.

The browser engine is built directly from the SWI-Prolog 11.0.4 release archive.
The source checksums and distribution bundle digest are in
`dependencies/swi-wasm.json`. The build adapts the
[SWI-Prolog WASM recipe](https://github.com/SWI-Prolog/npm-swipl-wasm/blob/712de241890a6eb030be90bdffc26320f4b3893e/docker/Dockerfile)
with the stable source archive, Emscripten 6.0.13, zlib 1.4 and PCRE2 10.49.
See `third_party` for license notices.

Run `sh tools/build_engine.sh /tmp/swipl-bundle.js` with Docker, Python 3,
Node.js and curl to build a candidate. The script checks the inputs and
queries the engine version before copying the file. To publish an upgrade,
replace the bundle and record its SHA-256 in the pin. The package checks
the digest and tests the running engine against the declared version.

## Monitor validation and completion

`monitor/2` accepts a pid or registered local name and returns a fresh opaque
reference. Spawn-time monitoring preserves an immediate child's actual exit
reason. A new explicit monitor after the observed target has terminated delivers
`down(Pid, Ref, no_process)`; retained spawn-completion information does not change
that result. Independent spawn, explicit and private wait references remain
separate observations.

Both `demonitor/1` and `demonitor/2` require an instantiated ground reference.
The options must be a proper list containing only the atom `flush`; repetition
is accepted. Every occurrence is validated before withdrawal or mailbox changes.
Unknown options and wrong arities raise
`error(domain_error(demonitor_option, Option), Context)`. Invalid calls retain
the monitor and queued notifications. See the
[transport contract](browser_actor_transport.md) for remote confirmation,
connection loss and retry behavior.

## Language text and native boundaries

Both browser modes initialise `user:double_quotes` to `chars`. Goals and options,
interactive input, editor/URI source, the isolated `wasm_shared_db` module and
statechart datamodels read double-quoted literals as lists of one-character
Unicode atoms (`"hé😀"` is `[h,é,'😀']`; empty text is `[]`). This is a browser
reading-mode migration, not adoption of the experimental portable-text profile
by every node. `write/1` prints these values as list terms.

Bridge and library modules keep native string reading. Known text inputs (source
and prompt text) convert character lists explicitly at JS/native boundaries;
numeric code lists are rejected. URI and node-address arguments require atoms;
there is no `Host:Port` shorthand. Existing URI origin, CORS and fetch restrictions
remain in force. The shared database is loaded explicitly into its own module,
with bridge imports; it is not copied into user source.

Canonical term messages are still read with `double_quotes(string)`. Native string
objects created by libraries, including returned HTTP data, keep their type and
variable sharing through the wire and Worker startup. Local `src_list/1` and
`src_predicates/1` are already typed terms: their generated source brackets native
string reading and restores character reading afterward. Internally supplied
behaviour code has the same boundary; ordinary user source reads characters.
Explicit remote source retains the destination's existing loading convention and
source ordering.

Both engines require a matching `term_codec: "swi_text_1"` in the remote
actor transport welcome. RPC and promises independently send `wire_goal`
and `term_codec=swi_text_1` and check for a leading `% swi_text_1` line in
each Prolog reply. Upgrade the native peer before using this client.
A failed negotiation stops the operation without replaying it.

Run `node tests/wasm/typed_transport.cjs ../swi-prolog-node` from the checkout
with Playwright, Chrome and SWI-Prolog available. The test starts its own
loopback node and checks source, RPC, promises, actors and statechart guards
in both browser modes.

The regression scenarios `portable_text_worker` and `portable_text_main` in
`tests/wasm/swi_wasm_contracts.js` run against the real WASM engine. See
[the migration verification record](../docs/verification/wasm-character-text-2026-10-25/REPORT.md)
for the complete WASM tier and temporary-origin UI checks.

## Main-thread output flushing

The main-thread lazy query driver flushes Prolog's `user_output` and `user_error`
before publishing each answer or exception. Cleanup flushes trailing output on
failure or abandonment. Flush errors do not replace query exceptions, and output
from later alternatives is produced only when the user requests the next answer.
This complements the existing Worker terminal flush; it does not change stream
buffering globally. Regression and UI evidence is in
[the output-flushing record](../docs/verification/wasm-output-flush-2026-10-25/REPORT.md).

## Source loading and named startup

The creating engine asks the page coordinator to fetch supplemental Prolog URI
source before child creation. Fetching retains the URI origin allowlist,
`credentials: same-origin` and CORS restrictions. Both Worker and main engines process
text, lists, copied predicates and URI source in option-list order, for actor
creation and RPC/promise source composition. Repeated URIs cause separate fetches. Failed fetches propagate before
creation. Late completion cannot resume abandoned creation; cancelling an
in-flight fetch is a separate concern.

Wrappers separate their own options and framework metadata before forwarding
spawn options. Name reservations belong to matching creation tokens; explicit
registration and competing creation cannot claim a pending name. The coordinator
records an acknowledged remote pid before resuming the caller, and retains
rollback ownership through publication approval. On setup failure, output
mismatch or interruption it releases the name and withdraws startup-owned
monitors, requesting termination of known remote actors. A late correlated
acknowledgement cannot publish an abandoned creation. Cancellation before socket
readiness prevents late dispatch. Pending records last until acknowledgement
or connection close; remote side effects cannot be undone.

The host's `closeSwiWasmClientContext()` lifecycle hook closes ordinary-name
and promise admission together. It removes ordinary aliases, retires pending
name reservations and rolls back their uncommitted children. Existing actors
and owner service names retain their separate lifetimes. Repeated closure is
harmless; registration, reservation, publication and commit cannot reopen the
closed scope. The promise-only close hook remains available for promise-store
teardown and does not close ordinary names.
The returned promise confirms scope retirement at connected native peers after
they advertise `context_close:true`. Unsupported peers, timeout and connection
loss reject confirmation. A connecting transport may finish its handshake only
to retire the scope; a closed context cannot reconnect as a fresh context.
Existing peer actor interactions remain available. Full `dispose()` separately
closes sockets and actors without awaiting peer confirmation.

Remote goals and toplevel control messages omit their caller's outer module
qualification, as native goal export does. Nested qualifications and data are
preserved, along with goal/template variable sharing.

New child allocation and deferred remote dispatch also reject a closed context:
source arriving after rollback cannot start a child without a startup owner.

Named creation awaits coordinator confirmation of commit in both modes. If
closure wins before commit, creation reports failure and reclaims its prepared
child. If commit wins, scope closure removes the alias while the committed actor
survives. Session `dispose()` closes admission before interrupting queries and
then performs full actor/transport teardown. The maintained real-Chrome context
closure tests pause real child creation at publication and commit boundaries.
They also hold fetched URI source before child allocation; the source response
is supplied by a browser network fixture, without contacting a public node.

Remote spawn uses `request_id` correlation. Named startup rejects untagged
replies, while unnamed startup retains the legacy FIFO fallback. Reordered
replies settle their own requests; tagged cleanup exits cannot consume another
spawn reply. Remote alias cleanup checks current bindings before removal, then
delivers monitor notifications; old down events cannot remove replacement names.

## Monitor and worker cleanup

Monitor removal during Prolog unwinding cannot await JavaScript promises.
Notifications for a withdrawn reference are filtered until the coordinator
confirms local removal. Only the operation's own monitor is withdrawn. Remote
withdrawal is best effort and does not cancel a server request or collect a late
reply.

Combinators record worker ownership before launch. Normal result collection can
wait for coordinator cleanup; exception unwinding initiates cleanup without
awaiting JavaScript promises. Hard shell Abort closes combinator scopes before
replacing the shell. Ordinary actors outside those scopes survive and are listed
in the survivor notice. Forced Worker termination can bypass Prolog cleanup.

## Supervisors

Startup journals cover initial children, dynamic additions and replacement
groups, including detached and nested local starts. Ownership is tracked before
Worker creation/readiness and monitor setup. Readiness timeout rolls back the
caller's attempt; cleanup exceptions retain the original startup error. Initial
readiness reporting is not reused for later restart failures.

Group restarts preserve original specification records and list positions;
new dynamic children append. Old pid notifications are ignored after replacement.
Counts inspect processed supervisor records, not an independent liveness scan.
Shutdown installs private monitors before stop requests; recognised servers use
a tagged stop acknowledgement, and cleanup removes only that private reply and
monitor. Acknowledgement alone is not a termination barrier.

Browser supervisor halt uses a tagged request and acknowledges after child
shutdown. Its caller deadline remains independent of internal child shutdown
deadlines. Legacy `'$sup_stop'(From)` messages keep their `reply(true)` response.
All runtimes use this completion point. An available matching acknowledgement
has precedence over a down notification, and normal down retains the original
ten-second deadline. Observing supervisor termination requires a separate monitor.

Child IDs are atoms across creation and management APIs. Inspection returns
ordered `info(Id,Pid,Type,Restart)` records, including stopped children. Counts
are `[specs-Specs,active-Active,supervisors-Supervisors,workers-Workers]`, with
only active children included in the type counts. Successful respawn returns
`ok(NewPid)`.

Creation waits for initial child preparation and admission, without waiting for
application goals to finish. Initial failure rolls back and raises
`error(supervisor_start_failed(Pid,Reason),supervisor_spawn/3)`, with `init_failed`
for ordinary failure or the original exception.

## RPC deadlines

`timeout/1` requests destination execution time; `http_timeout/1` bounds each
complete caller HTTP request. Both accept numbers, normalize negatives to zero,
use their first occurrence, and validate every occurrence before source work.
Omission retains the corresponding default. Each later RPC page gets a fresh
HTTP deadline. Source preparation uses its own access policy and deadline.

HTTP expiry raises `error(rpc_error(http_timeout),_)` for RPC. Promises deliver
`error(error(rpc_error(http_timeout),_))` through yield. A zero HTTP deadline
starts no fetch. Remote execution errors retain their original terms. Explicit
Abort remains distinct from transport expiry, and a completed HTTP response is
not timed out during subsequent UI scheduling.

## Promises

A browser runtime instance is one client context. Its coordinator owns a single
promise registry shared by its main engine, shell Workers and spawned actors.
The coordinator binds Worker messages to that instance and actor identity;
query code cannot select another context. Separate runtime instances retain
separate stores, including when their numeric references coincide. Direct
Workers started without a coordinator form their own isolated context.
Isolation is not a security boundary against trusted JavaScript with page access.

Requests run under the context rather than the creating engine. Actor exit and
shell replacement preserve promises in a retained context. Actor interruption
or exit releases only that actor's collector claims. Context disposal retires
all entries, wakes collectors and aborts local transport resources. It does not
guarantee cancellation at the remote node. Issued reference history lasts for
the runtime instance, preventing consumed or expired references from reviving.

Expiry is checked on access and by a timer, so browser timer throttling does not
extend the five-minute validity period. Collector claims are released before
running timeout callbacks. Collection commits before output matching; mismatch
consumes the selected answer. Disposal or expiry winning first produces a
missing-reference error; late completion cannot reinsert an entry.
Worker claims, releases and disposal use the ordered coordinator channel without
suspending Prolog setup or cleanup handlers. Creation, waiting and commit await
coordinator replies. Claim tokens are checked against the sending actor, so late
cleanup cannot release a replacement collector or another actor's claim.

## Statecharts and transport

### Execution inspection

Inspection is disabled by default and is separate from ordinary tracing.
A host opts in with `SwiWasmNode.create({statechartInspection: true, ...})`; raw
Prolog hosts can call `statechart_wasm:set_inspection_enabled(true)`. Legacy
`methods`/`createState` adapters can set `swiWasmStatechartInspection` to true.
Without this opt-in, the existing trace events and callback envelope remain
unchanged and datamodel clauses are not enumerated. Studio is one optional
consumer of this generic facility, not a dependency of it.

With both tracing and inspection enabled, the interpreter reports `guard_result(State, Index, Result)`
and `transition_fired(State, Index)`. Indices are zero-based `<go>` order within
the source state, including eventless and delayed transitions. Guards run once;
inspection records their existing result. Source indices are excluded from
transition deduplication, so observation cannot enable duplicate execution.

`datamodel_snapshot(StateIDs, Data)` contains `data(Owner, Clauses, false)` entries,
using `'#root'` for the root owner. Clauses are complete formatted text, including
rules; collecting them inspects stored clauses without evaluating rule bodies.
Unchanged snapshots are suppressed. `macrostep_complete` marks quiescence after
initialization or an external event. `chart_invoked(State, Index, Pid)` identifies
a spawned inline chart by its zero-based statechart-spawn order within its owner.
Restarting a chart clears its inspection identities and snapshot cache.

When inspection is requested, the host's `statechart_trace` callback also includes
the originating `actor` for Worker-backed charts. The main-thread singleton may omit it. Existing trace
events remain available; consumers should ignore event kinds they do not use.
`trace(false)` disables these observations. Ordinary failures or exceptions in
an installed trace hook are ignored; reserved interpreter control signals retain
their existing behavior.

Worker-backed charts also accept the reserved local control message
`'$statechart_step'(From, Ref, Event)`, replying to `From` with
`Ref-statechart_step_complete` after processing `Event` to quiescence. This is
independent of trace delivery and also works with `trace(false)` or an event that
completes the chart. `Ref` must be fresh; the caller owns its receive timeout.
Ordinary events continue to use `Pid ! Event` without acknowledgements. This
Worker control protocol does not add a message to the SXML document or replace
the native node's transport contract.

The compatibility main engine hosts its first chart directly, using the fixed
`statechart` pid, and sends subsequent local charts to Workers. Its dispatch
branches keep local, nested and remote entry points separate so nested creation
does not overwrite the active interpreter configuration. Initial URI XML is fetched by the creating engine before local Worker creation
or remote dispatch. Text and the absolute document URI travel together; the
running chart uses that base for later relative document and Prolog-source
references. Later fetches follow the execution environment's access policy.
Exactly one XML source is required, with missing or multiple sources rejected
before fetching. Supplemental Prolog follows the source-loading path above.

Worker-backed statecharts expose the same `Id@localhost` pid form as ordinary
actors. Their spawn monitors retain that complete pid as the reference. The
main-thread singleton keeps the `statechart` pid; successful startup publishes
its liveness before monitor installation. Its stop boundary retires only that
chart's monitors, delivers normal `down/3` notifications once, and retains normal
completion for a chart that finishes before its spawn monitor is installed.
Main-thread sends and status synchronization use the same retirement boundary;
status checks inspect the WASM query result's `success` field rather than the
truthiness of its result object. Unrelated actor monitors are preserved.

The [native transport implementation notes](https://github.com/torbjornlager/swi-prolog-node/blob/main/prolog/web_prolog/README.md#node-transport-implementation)
document wire envelopes, terminal acknowledgements, session replay and monitor
reference serialization once. Browser connections offer `web-prolog-sync-v1`;
an upgrade failure before opening can retry without a subprotocol for legacy
asynchronous use. A synchronous call checks correlation support both before
monitor setup and on the actual sending socket. Connection setup is outside the
receive timeout.

Clients request `answer_terms:true`; negotiated asynchronous answers are parsed
as complete terms. Main-engine calls request `format(prolog)` to keep explicit
templates, while Worker actor-term calls already retain them. Legacy peers keep
their display-field limitations. The shared manual defines the observable errors
for absent/malformed negotiated terms and unsupported synchronous peers.

## Actor events

What the page's actors do, for a host that draws or logs it, in the
vocabulary of swi-prolog-node's node events (its `web_prolog(Event)`
broadcasts, emitted by `actors.pl`). As there, the switch is that a listener
exists: `SwiWasmNode.listenActorEvents(listener)` adds one and returns a
function that removes it. With no listener, each emission point costs one
length test and builds nothing. The listeners are the page's, called for every
node instance on it, synchronously, and an error in one is ignored.

Each event is an object with `type`, the event's arguments by the native
names, and `time` (`Date.now()`):

| `type` | Fields | Emitted |
|---|---|---|
| `spawned` | `parent`, `pid`, `goal`, `options` (`{link}`) | once the actor's Worker is registered, before its goal runs |
| `sent` | `from`, `to`, `pid`, `message` | for each send the coordinator handles, before delivery |
| `undelivered` | `from`, `pid`, `message` | after a `sent`, when no live actor has the pid |
| `exit_sent` | `from`, `to`, `reason` | for `exit/2` to another actor, and for each linked child a stopping actor kills |
| `down` | `pid`, `reason` | once for each actor that stops, before its watchers are told |
| `registered` | `name`, `pid` | by `register/2`, and when a spawn's `name` option publishes the name |
| `unregistered` | `name`, `pid` | by `unregister/1`, and for the names an actor loses when it stops |

Pids are as Prolog sees them: a local actor `Id@localhost` (`main@localhost`
for the main-thread engine), a remote actor `Id@'URL'`. `from` is `system` for
the node's own deliveries, such as a monitor's `down/3`; the page's toplevel
has the parent `none`. `to` is the target as written, local pids qualified;
`pid` is what it resolves to, or `unknown` for a `Name@Node` address or a name
not registered. Goals and messages are the runtime's canonical text
(`:(user,pong)`, `ping(@(1234567890,localhost))`), down reasons as `down/3`
gives them.

What is not reported: a message that arrives from another node (that node
reports its sender's send), the node's rollback of a startup, and a send to
self, which the Worker delivers without the coordinator. Native `received`
(stage 3 upstream) is not emitted. `tests/wasm/swi_wasm_actor_events.js`
covers each event with real Workers.

### Remote protocol labels

A host can pass `onTransport(origin, direction, operation)` to `create` to observe remote actor WebSocket requests and responses. The callback receives the origin, `request` or `response`, and the operation name (for example `spawn` or `spawned`). It receives no frame payloads. Actor trace frames use the separate actor listener. Observer errors do not interrupt delivery.

### Distributed browser sessions

In worker mode a host can pass `actorTracePair` to `create` with exactly two
trusted HTTPS origins (HTTP on loopback for tests). Each must advertise the
other as `browser_trace_peer` in the WebSocket welcome. With an actor listener
present, the coordinator attaches a random, shell-specific credential to
remote actor spawns on those connections. It stays out of Prolog terms and
actor events. Keep raw outgoing WebSocket frames private. The host should
configure the pair independently of the program being run.

A `browser_actor_event` from the destination supplies the remote spawn,
send, exit or registration. The coordinator translates these frames to
the existing listener events. The remote node supplies a goal name and a
bounded message preview. Times are mapped to the page clock from the first
event in the group. Ordering assumes roughly synchronized peer clocks.
The ordinary monitor transport continues to deliver `down/3` to the worker.
The worker's retirement drops the credential and requests cleanup on each
connection. Closing the socket also removes its subscriptions. Hosts without
a configured pair continue to see local actor events only.

## Regression coverage

Browser regression drivers and UI checks cover option/child-spec validation,
source ordering, monitor cleanup, partial worker startup and interruption,
supervisor ordering/rollback/restart/shutdown, engine-local promise ownership,
statechart routing, remote naming, correlation and answer fidelity. Runtime
repair histories belong here and in test descriptions, not in predicate entries.


## Relation to the research agenda

The book’s [research and engineering agenda](https://github.com/torbjornlager/boken/blob/main/author/appendix-research-agenda.tex)
is maintained separately from this runtime guide.

The source-fetch, worker/supervisor cleanup, naming, monitor and promise-store
sections above record SWI-WASM implementation status. Browser-engine coverage,
resource/lifetime guarantees and portable lifecycle contracts remain engineering
and conformance questions, rather than conclusions implied by those repairs.

The shared SXML schema is supplied by the pinned native dependency during
`tools/setup_swi.py`; run browser tests through `tools/test.sh WASM` after setup.

### Common RPC HTTP fields

HTTP fields use `request_header(Name=Value)`, `authorization(basic(User,Password))`,
`authorization(bearer(Token))`, and `user_agent(Agent)`. Names are ASCII HTTP tokens;
values and credential arguments accept atoms, strings and character-list strings.
Every occurrence is validated before source work; the first field with a given
case-insensitive name wins across all option forms. Field values use UTF-8 bytes. Basic credentials use UTF-8
then Base64. RPC fields apply to every page and never to source downloads.
Reserved proxy identity fields are rejected. Caller access policy still applies.

## Runtime capabilities

`runtime_property/1` enumerates only the five language-defined properties.
Worker actors report `actor_isolation(independent)` and the main engine reports
`actor_isolation(cooperative)`. The other values retain their environment
meanings. Unknown properties, including implementation identity, fail normally.
Private engine-mode dispatch preserves naming and statechart startup behavior;
diagnostic tools and package provenance identify the implementation.

`node_setting/2` enumerates the host's available public settings:
`profile(actor)` and `sandbox(off)`. Both execution modes expose the ACTOR API
without a Prolog goal-filtering policy. The sandbox key describes that policy;
browser/WASM confinement and remote-node access policies apply separately.

Unknown, private and unavailable keys fail, including URI, authentication,
timeout, rate and admission-limit settings. Asset URLs, source URLs and remote
RPC destinations are independent of this execution host and supply no node
URL. The host has no configured HTTP admission ceilings to report.
The [shared admission contract](https://github.com/torbjornlager/trinity-conformance/blob/main/profiles/admission-0.1.md)
therefore treats server admission budgets as inapplicable here. Operator
budgets apply at remote server destinations; raising those budgets does not
change this host's execution limits or introduce a local 120/minute throttle. Repeated
reads and failed value matches leave the relation unchanged. The predicate is
available in ordinary queries, private helpers, copied child programs, nested
sessions and receive callbacks. The packaged node-setting browser tests check
these contexts in real Chrome with both execution modes.

### Private source diagnostics

A compiler error reported while consulting private source rejects creation
even if SWI-Prolog recovered and read later clauses. The first compiler
exception retains its source context. Failed directives still raise
`directive_failed/1`. Ordinary warnings, including singleton variables,
do not reject a load. Shell replacement keeps the previous shell until a
candidate has started successfully. Clients should report a rejected load
before asking a query against the new source.

### Selective receive in 0.2.2

In both browser bridges a literal receive selects an arm, then executes its
body in the caller's clause. This keeps recursive calls in tail position.
A worker keeps skipped messages in a private FIFO. Each scan tries a fresh
copy, checks the guard, and removes only a successfully selected message.
A nested receive can invalidate a candidate. Dynamic calls still use the
interpreter. The statechart comparison baseline remains the separate
native-schema pin in dependencies.
