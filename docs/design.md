# Telegram owner design

One owner and one private chat are configured per project. A project may also
join one owner-controlled group chat shared with other agents and accept local
work through its queue endpoint; see [Group chat](#group-chat) and
[Queue endpoint](#queue-endpoint). The bridge durably
classifies every update before advancing its cursor, serializes work and records
outcomes in its forward-only JSONL journal. Restart recovery reconciles accepted
input, dispatched jobs, replies, commands, photos and transient activity without
resending uncertain outcomes. Work transitions append records. Private
operational retention checkpoints retired work without changing conversation
history or moving the poll cursor backward.

## Module map

`createTelegramOwnerExtension()` in `src/index.ts` is the composition root. It
connects the transport, durable bridge, local controls, optional integrations and
Pi lifecycle hooks. The major responsibilities are:

| Module | Responsibility |
| --- | --- |
| [`index.ts`](../src/index.ts) | Starts and stops resources, serializes bridge operations, dispatches Pi turns and connects delivery to lifecycle events. |
| [`runtime.ts`](../src/runtime.ts) | Validates configuration, owns the poller lock, calls Telegram and manages polling, typing and ephemeral activity. |
| [`core.ts`](../src/core.ts), [`work.ts`](../src/work.ts) | Classify updates, append/recover the private transport journal and track queues, tasks, dependencies and delivery outcomes. |
| [`telegram-split.ts`](../src/telegram-split.ts) | Port Telegram Desktop's long-message cut rule, choose the joiner between split parts and render message entities as Markdown. |
| [`commands.ts`](../src/commands.ts), [`selectors.ts`](../src/selectors.ts) | Own shared menu/help metadata, parse ordinary commands and implement local model/thinking pickers without model turns. `index.ts` executes ordinary commands. |
| [`preferences.ts`](../src/preferences.ts) | Merge the current model/thinking defaults into Pi's public project settings file and publish the replacement atomically. |
| [`group-runtime.ts`](../src/group-runtime.ts), [`endpoint.ts`](../src/endpoint.ts), [`group-tools.ts`](../src/group-tools.ts) | Coordinate group membership, routing, elections and peer delivery; accept local work and expose group tools. |
| [`retention.ts`](../src/retention.ts) | Plan private operational expiry and atomically replace the journal with one rollback copy. |
| [`group-journal.ts`](../src/group-journal.ts) | Own the shared group's locked event log and canonical Markdown projection. |
| [`markdown-projector.ts`](../src/markdown-projector.ts), [`importer.ts`](../src/importer.ts), `src/cli/` | Publish and validate private conversation notes/media, read their timeline and import reviewed Telegram Desktop exports. |
| [`datastore.ts`](../src/datastore.ts), [`recall.ts`](../src/recall.ts), [`timeline.ts`](../src/timeline.ts) | Consume the public datastore contract for recall/refresh and expose direct canonical-history reads. |
| [`format.ts`](../src/format.ts), [`activity.ts`](../src/activity.ts), [`observability.ts`](../src/observability.ts) | Format terminal replies and render tool activity from the persisted public audit contract. |

The private transport journal owns update classifications, queue/task state,
selector receipts and delivery evidence. Canonical Markdown owns the conversation
history exposed by private retrieval. The group event log owns shared room
messages and work metadata; its Markdown is the searchable projection. Pi owns
its session and model state. Datastore owns its derived indexes. Recovery uses
these distinct authorities rather than treating any one of them as a substitute
for the others.

### Private operational journal retention

The bridge checks the private transport journal at startup before polling and
hourly thereafter. The hourly check, endpoint status and group elections all
require an idle Pi session with no active Telegram job, context compaction or
session switch. The endpoint and elections also check queued work, fragment
collection and pending replies. Maintenance can expire old queued work while
preserving pending deliveries and recent fragments. It waits for scheduled
Telegram work and Markdown writes to finish by skipping that hourly check.
It rechecks readiness when the serialized operation begins.

After 24 hours without progress, the bridge retires completed work and expires
queued instructions, commands and waiting tasks. A continuation, dependency,
result or delivery advances the clock for the whole task. Repeated projection
diagnostics do not. The bridge keeps a batch with its members. It leaves
undelivered replies, unresolved accepted sends and their recovery evidence
intact. A late answer to an expired request remains in the shared conversation
without starting a turn.

The checkpoint preserves the poll cursor, private recency, duplicate identities
and expired request identities. Open activity cleanup, media evidence, explicit
group send plans, selector state and outstanding publication evidence can live
longer than 24 hours. The limit applies to operational work, not file size.
The bridge never rotates the shared group journal, Markdown, attachments or
Pi sessions. A Telegram export restores conversation history only.

Under the existing single writer lock the bridge serializes replacement with
admission and appends. It validates the new recovery state before replacing
state.jsonl. The original remains authoritative until atomic rename. One
state.jsonl.previous file holds the prior snapshot. It can contain private
text. Never automatically replay that copy because deliveries may have
succeeded since the snapshot. Use a checkpoint-aware reader after migration.
Do not downgrade a running instance to a version that ignores checkpoints.

## Main flows

### Private owner request

1. `LongPollSource` receives updates through `TelegramApiClient`.
   `TelegramOwnerBridge.ingestBatch()` authenticates/classifies updates on its
   dedicated batch-operation tail and records them before the cursor advances.
   Its non-awaiting accepted-input hook starts receipt typing and one private
   feedback worker after the update and any text batch are durable. The worker
   is keyed by the canonical batch/job id, so fragments reuse its in-flight send
   and message rather than creating more receipts. Initial text is `Collecting...`
   for text collection, `Received.` for commands and unbatched input, or the
   queued status for conversation input when already busy. Context percentage is
   not calculated on this receipt path. Commands retain truthful eligibility
   checks: their receipt acknowledges durable input, not permission to run.
2. Local selectors and ordinary commands take their control paths. Accepted
   conversation input joins the owner's queue. Long pasted text that Telegram
   Desktop split into parts is collected and reassembled as described in
   "Split private messages" below. A batch created or extended by a poll
   receives that full window after deferred media, reply, command, and
   queued-notice work. The poll callback returns the durable cursor without
   awaiting that work or feedback HTTP. Local model/thinking selectors retain
   their separate durable control path and picker feedback. A coalesced serial
   work pump owns ordinary command and conversation work;
   housekeeping does not rearm private collection. Each admitted long part
   records its deadline durably; empty and unrelated polls leave it unchanged.
   Once the deadline passes, the batch is durably sealed even while Pi is busy;
   dispatch still waits for idle. Restart uses the latest durable deadline.
   Photos are captured before dispatch.
3. When Pi and delivery state permit, `dispatchNext()` records the work and sends
   its envelope/input to the existing Pi session. Lifecycle hooks start private
   activity, promote the existing receipt to `Thinking (NN%)`, update it from
   tool intents and capture the model's outcome. Context is calculated only at
   this later start, never before first receipt feedback. A
   `before_agent_start` event with no prompt property is not owner work and is
   ignored. A user or queued `sendUserMessage` run still carries a prompt and
   remains claimable.
4. At `agent_settled`, `settle()` records and delivers the task's output to its
   pinned destination, or records its waiting/informational disposition. Activity
   cleanup follows the durable outcome. Projection reconciles the journal and
   session evidence into canonical Markdown on a separate coalesced worker;
   successful publication can request a coalesced datastore refresh. That worker
   snapshots the owning bridge's records and appends projection receipts through
   its existing journal tail. Live projection and media-event synchronization on
   the same projector share one mutation chain, so those cooperating writers do
   not contend for their own archive lock. Separate projector/process writers
   still require the existing file lock. It does not block new admission, receipt feedback
   or the next poll. Replacement/shutdown cancel and drain its work; the initial
   startup reconciliation still finishes before polling starts.

A failed or uncertain send retains its evidence instead of being treated as an
accepted reply. Restart reconciliation distinguishes accepted, unsent and
uncertain work; it does not replay an interrupted model turn or blindly resend
an uncertain message. The detailed delivery rules are in
[Activity and queued notices](#activity-and-queued-notices) and
[Failure and recovery](#failure-and-recovery).

### Local selector

The shared advertised command list includes `/model` and `/thinking` in the
private-chat menu and `/help`. Their updates open pickers through `LocalSelectors`
before ordinary command-job admission, not through Pi inference. The transport starts a button callback answer at receipt
without waiting for its network completion before admitting the batch. A
successful acknowledgment clears Telegram's spinner; it does not create a model
turn or confirm a mutation. The selector then checks ownership, button and
session/catalog identity. A mutation also requires idle admission. It records
the request and mutation start, rechecks admission after journal I/O, invokes the
public Pi setter and records the confirmed result before editing the picker.
Restart expires buttons and diagnoses unfinished operations instead of repeating
setters. The controls and recovery contract are detailed below.

### Group and local automation

`GroupRuntime` records/routes owner group updates and receives peer wake-ups
through `endpoint.ts`; local automation enters through the same endpoint's
instruction route. A sister can also queue a follow-up from her active turn.
That admission does not use the instruction route. Admitted work joins the same bridge and Pi session as private
work. Group messages also enter `GroupJournal`, which owns room history and
claim coordination. Task authority, priority, dependency state and the pinned
reply destination determine execution and output; sharing a session does not
change the audience. See [Group chat](#group-chat) and
[Queue endpoint](#queue-endpoint).

## Local model and thinking controls

Local model/thinking selectors use a separate `selector` v1 control-record
stream in the same forward-only journal. The bridge records their updates as
`local`, without job IDs, queue admission, receipt typing, session messages or
archive projections. Callback answers start at receipt independently of serialized
admission. An outstanding answer does not block `/stop` or subsequent polling.
The extension tracks answer work and observes failures. Session shutdown aborts
answers, stops the poll source, then drains answer work before releasing
journal/transport state. Stopping the source closes receipt admission before
taking the drain snapshot. Authorization checks
both the sender and original private chat; a button is additionally bound to its
sent message ID. Unknown buttons never authorize edits to arbitrary messages.

Each keyboard button has a random 128-bit opaque token (26 ASCII bytes including
its prefix), mapped only in memory to an action, picker, expiry and catalog/session
fingerprint. Tokens contain no model IDs, commands, endpoints or credentials.
The fingerprint includes effective available models, public model capabilities,
session scope, current model/thinking level, session ID and local lifecycle epoch;
only hashes of routing metadata are compared, never displayed or journaled.
Model choices always come from the available registry objects, not callback
strings. Pi's built-in providers can become available from inherited environment
credentials without a custom provider entry, for example GEMINI_API_KEY for the
google provider. This is Pi's native availability decision, not a separate
Telegram provider allowlist or evidence of a successful inference/entitlement test. Limits are six model rows per page, a navigation row, 32 retained
pickers and a ten-minute TTL. Display text is bounded plain text; model labels
use public `provider/model-id` identities rather than potentially shared friendly
names.

For a model/thinking mutation, the durable ordering is receipt, requested
selection, mutation start, terminal outcome, then message edit. Opening a picker
or navigating a page instead records `shown` after its send/edit succeeds.
Callback-query identity is hashed for deduplication; raw payloads and host errors
are not retained. Duplicate receipt never repeats
a mutation. Startup records incomplete requests as `interrupted` without
replay, since Pi setters and the local journal cannot form an atomic transaction.
A failed edit records `delivery_failed` after the durable mutation outcome; a
failed callback answer records `answer_failed`. Both succeed and reject paths
attempt callback answers. Display delivery is intentionally at-most-once, unlike
ordinary command-response retry; inspect `/status` after an uncertain result.

The extension tracks public compaction and session transition hooks in addition
to local command flags. Idle also excludes queued work, pending/uncertain ordinary
commands, open quiet-window batches and undelivered private replies. It rejects
mutations while those guards are active and
cancels compaction/switch/fork/tree admission during a selector mutation. It
rechecks idle state and fingerprints after journal I/O, immediately before
invoking a public setter. External UI activity is not serialized by this
extension; the public host API provides no cross-UI atomic mutation primitive.
Pi manual compaction aborts an active turn before `session_before_compact`, so
that hook cannot prevent the earlier abort of accepted Telegram work.
The compaction guard begins at `session_before_compact` and clears on
`session_compact` or `session_compact_failed`. A skip before the before hook does
not set that guard. The local `/compact` flag separately tracks its command
completion/error callbacks; it does not cancel its own compaction admission.
A cancelled external switch/fork/tree transition has no public cancellation
notification and can leave selector admission blocked until `session_start` or
a completed tree navigation. See [operator guidance](setup.md#local-model-and-thinking-selectors).

## Owner reload

`/reload` is an authenticated, argument-free private owner command. It is idle-only. The extension starts the durable command, then dispatches the internal `telegram-reload` command. That handler calls `ExtensionCommandContext.reload()` and returns. It does not use the old extension context after reload. The replacement runtime completes the command on `session_start` with reason `reload`, using that runtime's session and context. Queued journal work is not interrupted by the reload shutdown and is dispatched by the new runtime. A busy session refuses the command. A reload that never reaches the new runtime stays an uncertain command and is reported as interrupted on a later start, not as success.

## Project preference save

`/save` is an authenticated, argument-free private owner command in the ordinary
durable command lifecycle, not a model turn. `index.ts` snapshots the public
current model and thinking getter, then delegates to `preferences.ts` using the
transport's captured project root and Pi's CONFIG_DIR_NAME. The target is the
receiving project's settings.json, never the shared platform profile or a
message-specified path.

The writer reads the existing JSON object and preserves unrelated fields. It
sets defaultProvider/defaultModel/defaultThinkingLevel and merges only the current
provider/model-id entry in modelThinkingLevels, because that entry overrides an
ordinary thinking default. It retains existing permissions and publishes a synced
temporary file by atomic rename. Invalid JSON, invalid override structure or I/O
failure produces an ordinary command failure reply. Confirmation follows file
publication; the existing durable command result/delivery path owns the reply.
Incomplete commands retain their ordinary uncertain/interrupted recovery semantics
rather than automatically repeating a filesystem write.

Saving does not set a model, request inference, change another project's defaults
or reload native settings. Pi's documented file configuration is the interface;
no private settings-manager internals are used. A fresh Pi start reads the saved
project defaults, subject to the native catalog, model scope and capabilities.
Resuming an existing session instead restores its native session choices. Pi's
already-loaded settings cache is not forcibly refreshed by this command.

## Canonical archive and import

Canonical Markdown is authoritative. The projector joins exact Telegram text
segments by owner, conversation and timestamp, preserves individual membership
and provenance, and atomically publishes identified notes. Transport chunks are
not archive messages. Session evidence, media events, predecessor links, source
ranges and hashes reconcile live and imported material. Indexes are disposable.
Photos are captured before dispatch; attachments and media lifecycle receipts
preserve identity across restart. Source Markdown and binary media are never
replaced by search output. OS ownership and permissions define authority.

The archive importer prepares protected controls outside the export, pinning all
pages and listing readable sender names. Operators fill directions, re-prepare,
and confirm a generated exact semantic/raw-text boundary candidate, with no
hand-computed hashes. Preparation preserves filled controls and reviewed session
admission; discovery is limited to the supplied session input set. Existing
hashed speaker controls remain supported through explicit paths. Dry-run and
commit refuse unresolved placeholders with file/entry diagnostics, then validate
source manifests, speaker maps, Pi boundary anchors and explicit admitted
sessions. Journal-backed prompt correlation requires the same session and an exact
match to either the dispatch-rendered prompt (including split-part formatting)
or the recorded plain prompt used by earlier live sessions. The saved Pi Markdown
is retained. Dry-run binds a content-free checkpoint
to exact inputs. Commit requires that plan, protected output and atomic idempotent
publication. Unsupported markup, changed source, corrupt state or cancellation
fails explicitly. Source files, session JSONL and journals are not indexed.

## Datastore integration and recall

Datastore integration is a narrow consumer of v1 capability/RPC wire shapes.
`auto` discovers synchronously on Pi's existing event bus, requiring ready=true,
contractVersion=1 and the exact configured store. `off` does no discovery or RPC.
`required` does not downgrade to auto; missing service preserves transport and
archive with a persistent CAPABILITY_UNAVAILABLE diagnostic and immediate recall
failure. No installed module is taken as proof of an active extension.

Recall registers during initialization. The supported active-tool API disables
it at session start when optional integration is absent and re-evaluates at
resources_discover, after all session-start handlers. Required recall remains
visible for an explicit
bounded failure. Invocation rechecks readiness and store identity; a stale active
tool cannot silently gain a different store. Reload/teardown aborts the consumer's
RPC lifetime and disables recall; restart creates a new lifetime.

Recall fixes hybrid retrieval, content inclusion and a 1–10 result limit; the
result text has a 50 KiB/2000-line ceiling. Requests use a 15-minute default
consumer deadline (factory-injectable), propagate caller cancellation,
and send a parent-owned AbortSignal plus deadline through the RPC envelope.
Timeout and shutdown abort owned backend work, reject the caller, and discard
late replies. The datastore still owns search/index validation and atomic refresh.

After successful Markdown publication, the written relative paths are sent as a metadata refresh and then a lexical refresh. Private projector paths remain relative to the projection parent, including `messages/`; the private consumer removes that prefix because its datastore root is the messages directory itself. Group publication paths are already relative to their dedicated store root. This translation changes notification scope, not canonical notes, manifest paths or citations. Requests are coalesced. They are sent only while the exact optional integration is active, never queued against an absent service. An absent datastore does not block transport or the timeline. Accepted datastore semantic-refresh scheduling remains
owned by datastore; Telegram does not add workers, model downloads or semantic
refresh loops.

## Tool-intent rendering

Activity consumes only structurally valid versioned persisted audit data for
the matching call ID. Validation checks entry kind/version, field types and the
nonempty 1,000-character intent contract; it does not filter or normalize content.
pi-observability owns creation-time exact credential-value redaction. Telegram
trusts that persisted text without credential-shape guesses, punctuation/path/URL
bans, or another redaction pass against a potentially rotated registry.

Intents are displayed unchanged in full. Activity sends/edits use plain text
without parse_mode; JSON.stringify handles transport escaping, so apostrophes,
quotes, Markdown and redaction markers are ordinary text. Missing or malformed
audit evidence falls back to the established bounded tool name, never raw tool
arguments. Persisted identifiers/types are checked against the versioned
observability contract.

## Split private messages

Telegram Desktop cuts a message longer than 4,096 code points (8,192 with
Premium) into several messages before sending. Its cut rule (`CutPart` and
`Trim` in lib_ui `text_entity.cpp`) is deterministic, and
`src/telegram-split.ts` ports it: only positions after half the limit are
candidates; a blank line outranks a newline next to a quote or code block, which
outranks a newline, then a space after `.?!`, after `,:;`, any space, a word
separator, and finally a mid-word position; the highest rank wins and ties go to
the latest position; whitespace is trimmed on both sides of the cut. A cut lands
inside a formatted span only when that span covers the whole window, in which
case the part is exactly the limit and Desktop drops that span's formatting.

Admission (`TelegramOwnerBridge.addTextToBatch`) uses that rule:

- A private text of at most 1,984 code points cannot be a non-final part (the
  earliest cut is after code point 2,048; 64 code points absorb trimming). It
  closes the batch it continues, or is queued at once as its own job.
- A longer text opens a batch, or extends the open one, and waits 3,000 ms from admission for a
  possible continuation.
- A text continues the open batch only when admitted strictly before the current
  3,000 ms deadline and re-running the cut rule on
  `previous + joiner + next` reproduces the previous part exactly for one of
  `"\n\n"`, `"\n"`, `" "` or `""` at either limit. That joiner is recorded in
  the batch text between the segment boundaries. When several joiners
  reproduce the cut, the one with the lowest cut rank is chosen; at a quote or
  code block edge a newline and a blank line can be indistinguishable. When
  none reproduces, the open batch is sealed and the text is handled on its own.

The model sees Telegram formatting as Markdown. Message entities (UTF-16
offsets, which index JavaScript strings directly) are rendered as fenced code
with its language, inline code, `>` quotes, bold, italic, strikethrough,
underline, spoilers and links. A code block or quote cut in two is rendered as
one block. The journal keeps the raw text, entities and joiners; rendering is
derived from them (`ownerPromptText`, `batchPromptText`) by both dispatch and
Markdown projection. Projection also accepts the raw text that earlier versions
dispatched.

What a cut loses cannot be recovered: extra whitespace removed at the cut and
the formatting of a span Desktop hard-cut. A single long message with no line
break after code point 2,048, followed inside the collection window by another message,
is indistinguishable from a split and is joined. Desktop's "Send as file"
action sends a large paste as a document instead; the bridge does not accept
text documents.

## Restrictions register

Review this register in every PR against code, tests and dependencies. It records
current constraints, not automatic approval. Missing evidence remains explicit;
configuration owners are component/fixture maintainers unless a project setting
is named. This is not an exhaustive inventory of every protocol/library bound.

### Collection and qualification

| Restriction | Why (what failure does it prevent) |
| --- | --- |
| Private text split collection: over 1,984 code points opens or extends a fixed 3,000 ms admission window; at most 1,984 dispatches immediately or seals a matching batch. Maintenance does not move the deadline. Fixture bridge 0 disables collection. Group timing remains separately configured by `inboundQuietWindowMs` (default 4,000 ms; runtime range 100–5,000 ms). Location: `src/core.ts:addTextToBatch`, `src/group-runtime.ts`. Approval: owner feedback on PR #19 for the fixed private rule. | Prevents partial paste dispatch while keeping short texts immediate. |
| A private text joins the open batch only when admission is strictly before the private deadline and Telegram Desktop's cut rule reproduces the previous part with one joiner. Location: `src/core.ts:addTextToBatch`, `src/telegram-split.ts:chooseSplitJoiner`. Approval: pending owner review of the split-message reassembly change. | Prevents unrelated messages from being merged while allowing a paste whose parts cross a second boundary. The cut rule is ported from Desktop and validated against that port, not against captured Desktop traffic. |
| tests/core.test.ts quiet-timer fixture: 600,000 ms outer test timeout across its busy-expiry cases. Component test maintainers own this fixed value. Explicit owner approval: ten-minute test-only cap and expired-timer correction, recorded in the release review. | Bounds a stalled qualification run. Cancellation is checked at fixture boundaries and teardown shuts down the fake transport. The scenarios use a controlled clock and observable journal state, not elapsed-time performance assertions; production quiet-window values are unchanged. |

### Other effective bounds and policies

| Restriction | Why (what failure does it prevent) |
| --- | --- |
| Pending dispatch order is private owner, then an owner group message, then routed sister messages, then local automation. A follow-up joins the back of the active turn's priority lane. It carries that turn's authority, channel, reply destination, including none, and information-only marker. Dedupe is the parent job plus the tool-call ID. It is admitted by `queueFollowUp`, not `POST /queue`. The tool accepts text and optional model/thinking only. Local `admission: "idle"` refuses without enqueue when work is already active or pending, and a later higher-priority item terminally skips it before start. No timer and no Telegram notice. Location: `src/core.ts` `dispatchRank`, `admitItem`, `queueFollowUp`, `dispatchNext`; `src/index.ts` `telegram_queue_followup`. Approval: Sean approved the dispatch slice in the group request carried as message 2048, and the follow-up tool in the group request carried as message 2075. The owner-group slot between private and sister was not named in 2048; it is kept so owner authority is not demoted, and it is flagged for review. Status counters remain `owner` and `peer`, not the three dispatch orders. | Prevents local automation from running ahead of private owner messages or routed sister messages, and prevents an idle-only instruction from starting after higher-priority work has arrived. A follow-up cannot widen the active turn's audience by choosing authority or destination. |
| Reconnect backoff: base `min(30000,1000*2**min(failures,5))`, multiplier 0.75-1.25, capped 30,000 ms. Location: `src/runtime.ts:reconnectDelay`. | Current retry scheduling after poll failure. Approval for this policy/formula is not established by its age or tests. |
| Archive mutation requires the existing exclusive file lock in `TelegramMarkdownProjector` / `PollerLock`; cooperating live projection and media synchronization on one instance queue behind the same mutation chain. No retry timer or new deadline. | Prevents competing manifest/media-event writes and preserves canonical predecessor integrity. Same-instance ordering retains the existing exclusive-write contract without a new admission cap; queued calls check cancellation before starting. The original specific lock-policy approval reference is not established. |
| Active-step elapsed display: first suffix at 30,000 ms, updated every 30,000 ms. Locations: `TelegramStepClock` / activity worker in `src/runtime.ts` and command phases in `src/index.ts`; fixed by component maintainers. Approved by Sean on 2026-11-16 for visibility of time on an unchanged displayed step. | Shows `[HH:MM:SS]` without a deadline, whole-turn timer, automatic cancellation or new retry policy. Successful substantive status changes reset the clock; timer edits and duplicate statuses do not. Stops with the activity/phase lifecycle. |
| Election step 2,000 ms and activity edit minimum 1,000 ms by default. Location: group configuration/activity in `src/runtime.ts`. Command workers in `src/index.ts` use 0 ms to retain the existing unthrottled command-phase edits. | These schedule election/activity work. The exact default values and rate-policy approval need evidence; their values are unchanged. Reusing the admission receipt does not add a command-phase throttle. |
| Selector page 6 entries, retained pickers 32, TTL 600,000 ms. Location: `src/selectors.ts`. | Limits button views/retention and rejects stale controls. Specific pagination/retention values' necessity and approval are not established. |
| Label 1-64 single-line safe characters, configured username and safe-ID regexes. Location: `src/runtime.ts`. | Current configuration/identity validation can reject otherwise supplied identifiers. Exact exclusion/length-policy approval is not established; do not invent a broader content filter. |
| Image 10 MiB and JPEG/PNG/WebP validation. Location: `src/core.ts`, `src/runtime.ts`; fixed component handling. | Bounds accepted media and formats. Distinguish our exact binary size/validation choices from Telegram protocol constraints; their owner-approval references are not established by this inventory. |
| Markdown 256 KiB, AST 10,000 nodes/depth 32, rendered HTML 512 KiB, chunk 4,000 units and maximum 128 chunks. Location: `src/format.ts`. | Bounds rendering/transport output and can reject/truncate content. Specific numeric values are not approved merely because Telegram has separate protocol limits. |
| Recall 1-10 results, 50 KiB/2,000-line display envelope and default 15-minute consumer deadline. Location: tools/datastore client consumption. | Current retrieval/display limits and cancellation envelope, owned by this consumer rather than implied by datastore implementation. Approval of numeric choices remains unestablished. |
| Publication content matching uses the README registry rules. Location: `scripts/check-private-terms.ts`; registry paths are configurable with `PRIVATE_TERMS_FILE`/`PRIVATE_SECRETS_FILE`. | Rejects matching private terms and credential values; its approval evidence is separate from revision selection or capture limits. |
| Existing-branch publication scans exclude `origin/main` ancestry; new branches exclude known remote history. Location: `.githooks/pre-push`. | Main exclusion approved in PR #15's guard correction; feature message/added-line checks remain. |
| Publication scanner Git-output capture is 256 MiB. Location: `scripts/check-private-terms.ts`; fixed by scanner maintainers. | Can reject large captured Git output. Its specific necessity/approval is not established by the other publication controls. |

## Package boundary

Native CLIs/archive helpers import no Pi runtime values. The extension supplies
Pi's CONFIG_DIR_NAME; the menu CLI defaults to .pi with an explicit override.
Runtime dependencies are declared parsing libraries; TypeBox and Pi remain host
peers for extension loading. Compiled ESM/declarations and every executable CLI
shebang ship. No tests, private operational content or sibling source imports
are included in the package.

Datastore operations use `pi-markdown-datastore:v1:request`; discovery uses
`pi-markdown-datastore:v1:capability-request` and
`pi-markdown-datastore:v1:capability-reply`.

## Archive schema ownership

Archive and importer schemas are package-owned `pi-telegram-owner/<kind>/v1`
identifiers. The boundary has one strict shape: explicit `admittedPiSessionIds`
and `firstPi.matchKind` are required. Both semantic Markdown and raw-source
matching are supported; the match mode and session list are required.
Reports and checkpoints use the same package namespace and bind publication to
reviewed source inputs. Group work lifecycle metadata is separate from
archive/importer schema identity; adding lifecycle records never rewrites source
evidence or cursors.
Existing export files can be reused for a fresh import with regenerated controls
and a separate output archive; see [setup](setup.md).

## One session, several channels

Each agent has one continuous Pi session and one serialized work queue. Every
turn, whatever its source, runs in that session with the agent's normal
identity, tools and prior context. Work arrives from the private owner chat,
the group chat and the queue endpoint. Each queued item carries an envelope
naming its channel, authenticated sender, authority, audience and fixed reply
destination. The envelope is recorded with the item and shown to the model at
the start of the turn. Local interactive input in the agent's terminal keeps
Pi's normal behavior: it is answered in the terminal and is not accepted while
a queued item is running. The extension cannot authenticate who typed it, so it
carries no envelope and no channel authority; the agent judges it as it would
without this extension.

Output routing is mechanical. A task's terminal reply goes only to the
destination pinned in its envelope: a private item answers in the private
chat, a group request answers its requester in the group. A model turn is not
itself a task completion: a task can wait for delegated work across several
turns, and an informational turn can finish without a reply. Only a durable
waiting task restores an earlier destination when a dependency returns. Sharing one session never mirrors a private answer into the
group or a group answer into the private chat. Discretion about what belongs in
a reply to a visible audience is the agent's judgment, exercised the way it
would when writing to anyone else. Context is not hidden from the session
according to where it came from.

Authority follows the authenticated sender, never message text:

- `owner`: the owner in the private chat or the group, and queue endpoint
  instructions. Owner authority carries the same scope and limits in every
  channel.
- `peer`: another configured agent. A peer request is a request, not owner
  authority. A peer's statement that the owner approved something stays a
  peer claim. When a peer message is a Telegram reply to an owner message, the
  envelope includes that owner message from the shared journal so the receiving
  agent can read the original request instead of relying on the paraphrase.

Pending dispatch has three named orders, first in, first out within each.
Private owner messages run first. Routed sister messages run second. Local
automation runs third. A follow-up joins the back of the active turn's lane;
it does not take the parent's former position. It carries the active turn's authority, channel, sender, reply
destination, including no reply, and the information-only marker when that turn has one. It also carries a parent context line that says an informational result must not resume its old destination. It does not carry the parent's task, obligation, request text, attachments, admission, or other context. Repeating the same tool call during that same turn returns the original follow-up. The same tool-call ID from a different turn is a new follow-up. The tool accepts no destination or authority. Optional model and thinking use the same saved-default path as a local instruction. Restoration uses that existing helper: a false result from restoring the prior model is not retried, and a turn that had no current model cannot have one put back. An owner message in the group is not named by that split. It stays after
private owner messages and before sister messages so owner authority is not
demoted. `GET /status` still reports two counters, `owner` and `peer`; those
are not the three dispatch orders. An active turn is never interrupted.
Context-only group messages are not queued. Waiting tasks do not occupy the
execution slot or prevent other queued work from running. A resumed task keeps
its original authority and destination; the peer supplying a dependency result
does not acquire the authority of the waiting task.

An agent is idle when no turn is running, nothing is queued, and no owner
message is being collected in the quiet window. Idle is the condition for
claiming group work in an election. An agent reserves its queue before it
claims, so nothing else can start between the claim and the turn.

## Activity and queued notices

Authenticated private model input and ordinary command jobs get an ephemeral receipt immediately after
minimal durable admission, before quiet-window dispatch or slow housekeeping.
A busy open batch gets a generic queued receipt; its ready-queue position is
shown only after sealing, rather than predicting it during collection.
The same single-flight message progresses through collection/queued status,
`Thinking (NN%)`, and tool intents. A failed receipt send does not reject input,
block dispatch, or create an activity journal entry for an unknown message id.
An unchanged queued poll does not retry a failed send. A later substantive phase
may attempt its current text, including when that phase arrived while the earlier
send was pending. No feedback retry timer is added. Non-private queued items retain their private
owner-chat notice, also reused as their activity when they start. This private-only destination also applies to work whose
final reply goes to the group, and to queue endpoint work with a reply target.
Items with no reply target do not create activity. Typing remains private.

Private-chat work can anchor activity to its private input. Group message IDs
are never used as reply anchors in the private chat. Group work is labeled
"Group chat", or names the peer request with a line such as "RE: Agent B: Can
you check…". Actual Request/Reply/Notify messages and terminal answers retain
their intended destinations; only ephemeral status is private. Queued notices
and activity are transient: they are not recorded in either archive and never
wake another agent.

Active Thinking/tool activity and command/compaction phases show a per-step age suffix after 30 seconds without a substantive displayed status change, for example `Read: notes.md [00:15:00]`. The suffix advances in 30-second increments as `[HH:MM:SS]`; hours do not wrap at a day. A successful send or substantive edit starts a fresh step clock and removes the previous suffix. Repeated identical statuses and the clock's own edits do not reset it. Receipt, collection and queued phases also measure only their current displayed step; moving to Thinking or a tool resets the clock, rather than carrying the queue age into execution. Elapsed edits use the activity's existing edit worker or an ordered phase edit chain, so an old timer update cannot overwrite a newer status. Completion, halt, session replacement and shutdown stop the clock and cancel pending elapsed work before cleanup. This is display-only observation, not evidence of a hang, a whole-turn timer or permission to cancel work. The collection-window value and repeating typing cadence are unchanged; receipt typing and feedback start after durable admission without waiting for housekeeping or model dispatch.

Authenticated ordinary commands receive `Received.` after durable admission, before deferred housekeeping. Actionable `/new` and `/compact` promote that same worker/message to `Starting new session...` or `Compaction requested...` before the slow host call. These phases are not proof that a new session exists or that compaction has started. A busy refusal retains only the generic receipt until its durable reply; an unauthorized request gets no receipt. When Pi emits public `session_before_compact`, before summary completion and before `before_agent_start`, the same command or active-input receipt becomes `Compacting`; when no request owns a receipt, a standalone notice is sent. Automatic threshold and overflow compaction use that same public start event. `session_compact` and `session_compact_failed` remove a standalone automatic notice; a shared input receipt remains available for Thinking. A command-owned worker stays until the durable command result is delivered, then existing activity cleanup deletes it. A successful send is recorded as `activity_started`; that journal receipt owns restart cleanup. A failed delete leaves that record, so the next startup retries the delete instead of forgetting the message. The receipt send uses the session's phase signal. Shutdown aborts that signal before waiting for in-flight command work, and a host call is not started after teardown has begun. The next `session_start` replaces that signal, drops the previous in-memory notice pointer, and clears the previous generation's compact and switch flags. The journal, not that pointer, remains the recovery path for a notice the previous generation did not clear. A failed activity send, edit, or delete during a live session does not cancel the command, suppress its durable reply, or change an automatic compaction outcome.

Activity receipts include their destination, so cleanup does not confuse equal
message IDs in different chats. Retained unscoped activity receipts resolve to
the original reply-target chat. Recovery cleans those historical messages in
that chat rather than editing or deleting a same-numbered private message.

A terminal reply is sent and its Telegram acceptance is recorded before the
activity message is deleted. If that send fails or is uncertain, the activity
message is edited into a short failure notice and kept. A failed activity
deletion never invalidates an accepted terminal reply. When a task enters
waiting, or an informational turn ends without text, activity is removed after
the corresponding local disposition is durable. Neither needs a placeholder
answer or an acknowledgment. Interrupted execution also removes its stopped
activity after the interruption is durable; any pinned failure notice remains
pending for delivery. A blocked or failed request still requires a visible
terminal disposition.

## Archives

Each archive records exactly one Telegram conversation, so either can be
rebuilt from a Telegram Desktop export of that conversation alone:

- The private archive (`messages/` under the configured projection root) holds
  the private chat between the owner and this agent. Every message the agent
  posts in the private chat is recorded there, including replies to queue
  endpoint instructions and answers returned from group consultations.
- The shared journal under `groupChat.sharedRoot` holds the group chat. Every
  message posted in the group by the owner or any agent is recorded there.

Queue endpoint instructions are recorded in the agent's transport journal.
They are not Telegram messages, so neither archive holds them. Turns started by
group or queue endpoint items carry their own session marker, and the private
projector treats them as turn boundaries, never as private-chat turns.

Projection validates persisted Pi text against its journal identity. Historical
work items without lifecycle metadata may use the exact pre-lifecycle envelope
without a Task header. The historical envelope is reconstructed from logical
fields, preserving multiline sender/context values; task bodies and the rest of
the envelope still match exactly. This compatibility does not rewrite canonical session entries or relax
validation for arbitrary changed content.

Interruption notices and canonical bridge-rendered turn-failure notices are
transport-generated local responses, not the model's partial or empty assistant
entry. A `task_output` lifecycle receipt between `interrupted`/`turn_failed` and
`reply_ready` does not change that provenance. A failure notice must exactly match
the bridge's renderer for the preceding failure code. Lifecycle metadata alone,
a failure/interruption after the reply, or evidence before a later dispatch does
not exempt a changed Pi answer from validation.

Normal session-start and delivery-maintenance reconciliation can recover a
projection backlog from the supplied persisted session and transport journal.
Replaying reconciliation preserves existing notes and source history, appends
projection receipts, and is idempotent. Index refresh follows newly projected
notes; rebuilding an index cannot replace missing projection. Preserve source
sessions, journals and archive manifests during repair: do not delete records,
edit old prompts, reset the conversation, or clear queues to bypass an error.

## Group chat

The group is an owner-controlled Telegram supergroup whose members are exactly
the owner and the configured agents' bots. It is a visible, auditable
workroom: agents ask each other for help, hand off work and report results
there, and the owner can address one agent, several, or whoever is free.
Seeing a message never obliges an agent to answer it. Bot commands work only
in the private chat. The command menu is registered for private chats, and
command text in the group is an ordinary message.

### Membership

Every agent bot is a group administrator. Administrator bots receive all group
messages, and Telegram reports membership changes to them. The poller requests
`message`, `callback_query`, `chat_member` and `my_chat_member` updates. Edits are not requested:
each message is recorded and routed as first sent.

At startup, and on every membership update, an agent checks that its
configuration does not list its own bot among the other agents, that the shared
root is a directory owned by the agents' account with mode 0700, that the
configured chat is a supergroup, that it is an administrator with permission
to ban members and delete messages, that every configured identity is a
member, and that the member count equals the owner plus the configured agents.
When any account outside that roster joins, every agent that observes the join
removes it; removal is idempotent. While membership cannot be verified or does
not match, the agent sends nothing to the group, keeps group items queued, and
reports the problem in the private chat. Private transport is unaffected. An
agent leaves any other group or channel it is added to. A group message whose
sender is not the owner's user account, such as one posted anonymously as the
group, has no owner authority; it is recorded but not routed. Service messages
such as pins, joins and title changes are neither recorded nor routed.

### Transport

Telegram does not deliver one bot's messages to another bot. Each agent's
existing poller receives the owner's group messages; no second poller is
created for a token. Agent messages reach other agents through the shared
journal and the queue endpoint:

1. An agent posts to the group, either with `telegram_group_send` or as the
   final reply of a group turn. A message Telegram must split into several
   parts is recorded as one journal entry listing every part's message ID.
2. When Telegram accepts the message, the agent appends it to the shared
   journal with its threading and work metadata, and records pending wake-ups
   for its semantic recipients. Request obligations are established separately
   from transport delivery.
3. It posts each wake-up to that agent's queue endpoint, naming the journal
   entry, and retries with backoff until the recipient answers `202`. Pending
   wake-ups survive the sender's restart. A recipient that is down receives
   its work when it returns.
4. The recipient reads the message from the shared journal, checks that it is
   from a configured agent in the configured group and addresses the
   recipient, and durably records its admission or context-only disposition
   before answering `202`. This acknowledges delivery, not task completion.

Uncertain group sends follow the private rule: they are recorded in the
sending agent's transport journal and never resent automatically. Startup
recovery of an accepted send completes its journal append and wake-ups.

When a message replies to another message, Telegram includes a copy of the
replied-to message in the update. An agent that receives an owner reply to a
message missing from the shared journal records the copy, so the owner can
repair a lost entry by replying to it and mentioning the agent that should act.

Group updates are recorded in the agent's transport journal before its cursor
advances, as private updates are. Publication to the shared journal is a
separate step retried from that record. A shared journal failure is reported
once in the private chat and retried; it never holds the private cursor or
private work. A shared journal lock that stays unreadable is reported with its
path instead of waited on, so an operator can check that no agent is writing
and remove it.

### Shared journal

The group has one authoritative record, the shared journal under the
configured `sharedRoot`, contributed to by every agent. It is the only place
that holds the whole room, since no agent can receive everything through
Telegram. It has the same properties as the private archive: a forward-only
JSONL event log is authoritative, canonical Markdown is its projection, and
indexes are disposable. The shared root is dedicated to the group, so notes
sit directly under it by month (`YYYY/MM/`), photos under `_attachments/`,
and the event log and lock under `.telegram-archive/`. The
private archive keeps the same layout under `messages/` beneath its projection
root. Its datastore root is that `messages/` directory itself, with root-relative
`**/*.md` includes, not the projection parent with a `messages/**/*.md` filter.
The projection root and the datastore boundary are distinct: narrowing the
latter changes retrieval-relative paths, not archive placement or source bytes.

Writers take an exclusive lock with the same PID and boot-identity recovery as
the poller lock, assign the next sequence number, append, flush, and update the
Markdown projection. A writer that finds an incomplete final line left by a
writer whose lock was recovered terminates it with a newline, so the fragment
is kept but ignored by readers. Messages are identified by chat ID and message
ID. Every agent observes the owner's group messages, so the first agent to
record a message writes it and later identical observations are no-ops. A
conflicting observation of an existing message is recorded as a conflict and
never overwrites it. Agent messages are recorded by their sender from
Telegram's acceptance response. When a message is first known only from
Telegram's copy inside a reply, its sender's own record later supersedes that
copy. Claims, election notices and roster mismatches are journaled alongside
messages; each agent keeps its own election candidates in its transport
journal.

Routing reads Telegram's entities against the untrimmed `text` or `caption`,
using Telegram's UTF-16 offsets. Photos are downloaded once, by the agent that
records the message, into the shared media directory with the existing media
lifecycle records. Other attachments are recorded as metadata with their
captions and are not downloaded. Captions route exactly like message text.
When routed work contains an attachment the agent cannot use, its reply says
so; nothing is silently dropped.

A Telegram Desktop export of the group can be imported into the shared root with
`pi-telegram-group-import`. A prepare pass pins the export pages and lists every
sender; the operator assigns each sender to the owner, an agent or another
person. Messages whose Telegram message ID is already journaled are left as recorded, so an export restores missing history without
duplicating or overwriting what the agents recorded live. Exported photos are
stored like live ones; other attachments are recorded as metadata.

Group history is read with `telegram_group_timeline`, which reads the shared
journal directly, and searched with `telegram_group_recall` through the
datastore store named in `groupChat.datastore`, with the same optional,
required and off modes as private recall. The Markdown source is shared; any
index the datastore builds for it belongs to the datastore. Each agent requests
coalesced lexical refreshes after each message it records or observes in the
shared journal, when the group store is available.

### Routing

Owner routing matches Telegram mention entities and reply targets against
configured usernames and numeric bot IDs. Names without `@`, such as an agent's
display name, do not route. Agent posts use their explicit work kind and
recipient metadata instead: quoted text, mentions in prose and Telegram
threading never create or close an obligation.

Consecutive owner messages within the quiet window are one item, as in the
private chat, so a long message Telegram split into parts routes once. The
item routes by the mentions and reply target of all its messages. An owner
item is work for every agent it mentions or whose message it answers. Each
handles it independently. An owner item that addresses no agent goes to election.

A peer Request queues work only for its recorded recipients. A Reply goes only
to the recorded requester; it resumes a matching waiting task or starts an
informational turn if no such task is waiting. A Notify queues an informational
turn only for its explicit recipients. A Notify without recipients is context
for the room and wakes nobody. A threading target never adds a recipient.

Every turn's envelope identifies whether it carries a request obligation, a
dependency result or information only. It includes the request/chain identity,
relevant terminal dispositions and pending dependencies, and the original task
context needed for a resumption. Private origin text and destination stay in the
requester's local journal, not in peer-visible work metadata. The envelope also
reports group entries since the previous group turn, so the agent can retrieve
more with `telegram_group_timeline` or `telegram_timeline`.

### Request, Reply and Notify

`telegram_group_send` has an object-root parameter schema with explicitly
object-typed conditional branches. Kind-specific required and forbidden fields
remain enforced; provider compatibility does not relax recipient routing or
request/reply correlation.

Group work uses three explicit kinds:

| Kind | Effect |
| --- | --- |
| Request | Creates one terminal-reply obligation for each addressed recipient. |
| Reply | Supplies a terminal disposition for the replying recipient's obligation on the identified request. It creates no acknowledgment obligation. |
| Notify | Supplies information without creating or completing a request obligation. |

The sender records the kind and correlation metadata before sending. Each
Request has an opaque `requestId`, generated once and retained across recovery,
the authenticated requester, and a nonempty set of configured recipient bot IDs.
An obligation is identified by `(requestId, recipientBotId)`; one recipient's
Reply cannot close another's obligation. Group identity scopes all references.
The tool resolves explicit recipient accounts to configured bot IDs before
sending; unknown recipients and attempts to answer another agent's obligation
fail before publication. New Request bodies prepend any missing recipient
@mentions, preserving existing case-insensitive mentions and the supplied text.
Both the send plan and published group text include those mentions. Routing
uses explicit recipient metadata. Before publication, the group send tool rejects a configured sister's @mention unless the message is a Request and lists her as a recipient. Final group answers have no request recipients. The bridge checks their full authored text before sending the first chunk, including on retry. A configured sister's @mention fails the answer with GROUP_MENTION and an empty delivery receipt. No group post is created. Use telegram_group_send with an explicit Request to ask a sister to act. The bridge does not convert Replies or Notifies into Requests. Untagged Replies and Notifies and owner chat are unchanged. Approved by Sean as conveyed in group message 2026; the group chat fixtures verify rejection without publication and valid Request routing.
Recovery of an already accepted historical send never republishes it just to
add a mention.

A Reply identifies its request and has one of four terminal dispositions:
`completed`, `failed`, `blocked`, or `cancelled`. The text supplies the result or
reason. Sender identity comes from the journal and verified roster, not a name
in the message. Reply correlation does not depend on a Telegram reply anchor.
A disposition becomes effective when the accepted post and its work metadata
are durably recorded; a send attempt or queue endpoint `202` is not completion.

A distinct later Reply to a completed obligation remains source evidence and
is delivered as an informational update, not a second completion or a request
to acknowledge. This preserves substantive late corrections. An explicit
addressed Notify can also carry a correction. Delivery retries of the same
message are idempotent and never become additional informational turns. Text
similarity, latest-message-wins rules and blanket first-reply suppression do
not decide lifecycle or discard messages.

`replyToMessageId` controls presentation and context only. Telegram does not let
one bot reply to another bot's message. Such posts use a quote of the first
line and the other agent's `@username`; the shared journal retains the logical
threading link. Neither a quote nor a successful Telegram anchor changes kind,
recipients or request correlation.

### Tasks, delegation and completion

A task has a stable local identity, authenticated authority, pinned destination
and durable state separate from the current model turn: `executing`, `waiting`,
or `completed`. A queued task has not yet entered execution. Completed tasks
retain their outcome; receiving more context cannot make them waiting again.
Terminal disposition is separate from success: failed, blocked and cancelled
tasks are also completed.

A Request sent during an active task records a local dependency on that task.
The first Request in a delegation chain uses its `requestId` as `chainId`.
Requests made while handling that chain inherit its `chainId` and identify the
active group request as `parentRequestId`, when there is one. Private and queue
endpoint origins are linked only in the sender's transport journal. These
relationships survive compaction and restart and are not inferred from prose
or the Telegram threading target. A Request sent without an active task has
no local parent; its results are informational rather than owner-task resumptions.
Sending a Request after the active task's terminal Reply starts independent work;
it does not attach a new dependency to or reopen the completed task.

When a turn has accepted child Requests but has not supplied a terminal result,
its task enters `waiting` and releases the execution slot. A normal final text
at this boundary is progress, not completion: for a peer task it is an
unaddressed Notify, and for an owner task it goes only to the pinned owner
destination. A normal empty final at this boundary is allowed. The bridge does
not invent repeated waiting acknowledgments. Posting Notify alone does not
satisfy an unanswered Request or put it into waiting.

Each durably admitted child Reply updates only that child's recipient
obligation and makes its result pending for the parent. If the parent is still
executing, that result waits for a continuation after the turn; it cannot be
missed in the transition to waiting or cause concurrent execution. Several
replies arriving before that continuation runs share the pending continuation;
none of their evidence is lost. Receipt alone does not mean the parent has
consumed a result: it remains unfinished until presented in a continuation.
A running turn is never interrupted. A continuation
can wait again for remaining dependencies, or return the parent's terminal
result. A normal final text with no pending dependencies or unconsumed results
completes the active
task; for a peer Request the bridge publishes a correlated `completed` Reply.
An explicit Reply through the tool can complete that recipient's active task
earlier, even when children remain pending. Its accepted terminal disposition
suppresses a redundant automatic final only for the task whose obligation it
completed, not a different task active in the same turn. Later child results are
informational and cannot reopen it.

A child Reply is not copied automatically to the parent's audience. The
requester evaluates it and decides what belongs in the parent result. A
private owner consultation therefore returns to the original private task,
not to the group, only while that task is waiting. Resuming a peer task likewise
retains its original requester and obligation. Receiving a Reply for a completed
parent never mechanically unwinds to an older origin.

An informational turn has no reply obligation and no restored parent
destination. It may finish normally without text or an acknowledgment; this
is not a model-produced-no-reply failure. Optional normal final text is an
unaddressed Notify in the group, so it does not wake the sender merely because
it answers or mentions them. Asking someone to act requires a new explicit
Request. Supplying an update to a particular agent requires an addressed Notify.

### Dependency scheduling and blocked work

An outstanding obligation is not a lock on the agent. Owner/peer priority and
FIFO ordering remain unchanged, and only one model turn executes at a time.
A waiting task does not prevent admission or execution of another Request,
including dependency work in its own chain. A -> B -> C -> A can therefore
progress when C needs an independent fact or action from A. Chain membership
alone is neither permission for concurrent turns nor a reason to reject work.

A logical result dependency is different: if C's answer actually requires an
unfinished ancestor's result, scheduling cannot resolve it. The envelope makes
that dependency context available; the agent returns a `blocked` Reply naming
the unresolved dependency for requester/owner coordination. It does not silently
wait for a result that requires its own answer. No timeout, extra model worker
or unrestricted reentrancy is used to conceal a circular dependency.

### Durable state and compatibility

Versioned work metadata on shared agent posts carries kind, request identity,
recipient identities, reply disposition and parent/chain identity as applicable.
The shared journal preserves the messages and terminal evidence. The local
transport journal records task state transitions, dependencies, admission,
continuation scheduling and dispositions. Task completion and replay decisions
come from durable records, not the presence of an active Pi turn.

Readers retain support for historical request/answer posting records and records
without work metadata. A legacy request's chat/message identity provides a
stable namespaced request identity; a legacy answer correlates only through an
exact recorded request target and verified recipient identity. Historical
mentions are not reinterpreted with the new explicit-recipient rules. Imported
messages without authoritative live work metadata remain history, not newly
admitted Requests. Normalized lifecycle records append without editing source
messages or synthesizing a Telegram acceptance.

Only a recorded waiting task can resume. An older origin pointer without a
waiting transition is context, not evidence that a completed task should reopen.
A late answer can still arrive as information. Ambiguous or conflicting lifecycle
evidence is retained and diagnosed instead of guessed into new work.

Agents exchange group lifecycle protocol version 1 with their roster check.
Group sends remain disabled until compatibility is established, including while
peer negotiation is pending. Missing or incompatible support pauses group work with a diagnostic rather than
sending new work semantics to an incompatible agent. Private transport remains
available. Shared history is still readable without routing it through an older
work classifier.

`/new` cancels queued and waiting tasks from the private owner chat, group and
queue endpoint through durable explicit transitions. This includes a private
owner assignment waiting for a peer consultation. Each incoming Request
obligation gets a visible `cancelled` Reply; owner work keeps its pinned reset
disposition. Outbound dependencies are marked locally abandoned, not falsely
completed on behalf of remote recipients. This local abandonment does not claim
to cancel remote execution. Later dependency results remain recorded context and
do not wake or resume the reset task, including the pre-reset private assignment.
A new explicit Request or addressed Notify is still new work, not a stale delivery.

### Election

Each unaddressed owner item is claimed by exactly one agent, preferring
whoever is free:

1. All agents order the roster by numeric bot ID and rotate it by the item's
   first message ID modulo the roster size. An agent's position is its rank.
2. Each agent records the candidate and waits `rank × electionStepMs`.
3. When its wait has elapsed and it is idle, an agent reserves its queue,
   takes the shared journal lock and appends a claim if no claim exists. The
   journal lock makes the claim atomic: the first claim wins.
4. The winner notifies the other agents through their coordination endpoints
   and starts the item with its normal activity reply. Others drop the
   candidate when notified, and again when they see the claim in the journal.
5. A busy agent does not claim. If nobody has claimed once the last rank's
   wait has elapsed, the first agent to reach that point posts a queued notice
   replying to the message and records it, so one notice is posted even if
   some agents are down. The first agent to become idle claims the item and
   deletes that notice as it starts.

The elected agent's envelope says it was chosen because the message did not
@mention anyone, and that if the message asks for everyone or implies it, the
agent answers for itself and then asks the others, named by their usernames,
with `telegram_group_send` using `kind: "request"`, explicit recipients, and
threading to the owner's message. Each recipient's envelope then includes the
original request.

Election ranks depend on every agent having the same roster and
`electionStepMs` and a compatible group lifecycle protocol. Agents exchange a
roster check through their coordination endpoints whenever their membership
becomes verified. A mismatch pauses group
behavior on the agents that detect it and is reported in the private chat;
correct the configuration and restart the affected agents.

### Tools

- `telegram_group_send`: posts one explicit Request, Reply or Notify. `kind`
  and nonempty `text` are required; omitting kind is invalid rather than an
  implicit Request. Its input is a discriminated union:
  - Request: `{ kind: "request", text, recipients, replyToMessageId? }`.
    `recipients` is a nonempty array of configured peer `@username` accounts. The bridge
    captures the active local task and parent/chain relationship; callers do
    not supply or override another task's origin.
  - Reply: `{ kind: "reply", text, requestId, disposition?, replyToMessageId? }`.
    `disposition` defaults to `completed` and also accepts `failed`, `blocked`,
    or `cancelled`. Only the current agent's recorded recipient obligation is
    affected; recipients are determined by the request, not supplied here.
  - Notify: `{ kind: "notify", text, recipients?, replyToMessageId? }`.
    Omitted recipients means room context with no wake-up. An explicit recipient
    list delivers information without a terminal-reply obligation.
  Fields belonging to another kind are rejected. Recipient accounts resolve
  against the verified roster, not free-form mentions. Every result identifies
  its kind and journaled message ID; a Request also returns `requestId` and
  `chainId`, and a Reply returns its `requestId` and disposition. Results report
  publication/admission, not completion of work requested from another agent.
  Envelopes and timeline results expose correlation metadata for replying to a
  request other than the active one. A tool Reply closes its identified
  obligation, not every obligation on the active chain. Completing an older
  request A while handling request B does not discharge B or suppress B's
  empty-output or model-failure disposition.
- `telegram_group_timeline`: bounded chronological reads of the shared journal,
  before or after a message.
- `telegram_group_recall`: datastore search over the group store.

The tools are registered only when a group is configured. Timeline and send
fail with a diagnostic while membership is unverified; recall keeps searching
history. While membership is unverified, queued group items wait and private
work continues.

### Failure and recovery

Every Request obligation ends with a visible terminal disposition, or remains
explicitly waiting or delivery-uncertain. Owner and endpoint tasks keep their
own pinned destinations. A normal empty turn is valid after an accepted tool
Reply completes the active task's obligation, while waiting for that task's
accepted child Requests, or when processing information with no reply obligation.
None of these cases posts a model-failure notice. An unanswered Request with no
pending dependency cannot disappear silently: an empty turn in that case produces
a correlated `failed` Reply with a short static reason. Model errors, length-limit
stops and aborts are failures, not successful answers. If a tool Reply already
completed an obligation, a later model failure does not send another terminal
reply for that completed obligation; it is diagnosed locally. Any different
active task still receives its own applicable failure disposition. In particular,
replying to older request A while handling request B does not excuse an empty
turn or model error on B. An explicit `blocked` Reply reports a dependency
problem, not a delivery retry.

Failures are not automatically retried as work. Existing transport retries
remain delivery retries of the same accepted message. Diagnostic codes and
detail are recorded locally and shown by `/status`; optional informational
output never creates a requirement to acknowledge a diagnostic.

Startup recovery reconciles received, queued, claimed, executing, waiting,
completed, send-planned, accepted and uncertain states from the forward-only
journals. Startup and delivery maintenance reconcile recorded terminal delivery
receipts into local task completion without sending again; a progress receipt
does not complete its waiting parent. An executing model turn interrupted by
restart is not replayed as though it never ran; it receives the existing interrupted-work disposition.
A waiting task, in contrast, remains resumable when a new dependency result
arrives. Recovery completes an accepted post's metadata and wake-ups without
sending Telegram text again, and never closes an obligation on an uncertain
send. An accepted tool Reply awaiting publication or local completion recovery
suppresses duplicate automatic output without declaring that recovery complete.
The task remains delivery-pending until its terminal metadata is reconciled. Duplicate admissions, terminal records and continuation scheduling are
idempotent by identity. No recovery step edits source history, clears queues,
reclassifies old acknowledgments as fresh Requests, or resends uncertain posts.

## Queue endpoint

Each configured agent listens on `127.0.0.1:<queuePort>`. The endpoint has no
token: it is reachable only from the local host, and the operating-system
account that runs the agents is their security boundary. Requests and
responses are JSON. `202` means delivery was durably admitted or recorded as
needing no work, such as a duplicate or a result for a locally abandoned
dependency. It never means a Request has completed. Senders retry delivery until
they receive it. Calls between agents have no deadline, so a slow agent is
waited for, and each peer is called on its own
so a stalled one holds up nothing else. An agent whose endpoint refuses
connections, because it is not running or its port is wrong, is reported once in
the private chat while delivery keeps retrying.

- `POST /queue` accepts work.
  - `{"kind": "group-message", "messageId": N}` from another agent: a wake-up
    for a journaled group message, verified and routed as described above.
  - `{"kind": "instruction", "text": "...", "reply": "private" | "group" | "none",
    "source": "label", "id": "optional idempotency key", "admission": "queue" | "idle"}`
    from local automation: an owner-authority instruction in the third dispatch
    order. The final reply goes to the private chat, the group, or nowhere. A started `reply: none` turn still shows a private activity card and typing. The card header is the instruction source and stays above the changing intent. Completion or cancellation clears the card and typing and sends no final reply. An idle refusal, or a skip before the turn starts, stays silent.
    Omitted `admission` means queue-and-wait. Optional `model` is `provider/model` and optional `thinking` is a known level. They are stored on the work item. At dispatch, an omitted choice uses the saved project default, not a forced provider. The effective pair is applied before the prompt and the prior chat selection is restored in process, without writing defaults. If that pair cannot be applied, the instruction fails with a visible reply and the current chat model is not substituted. `idle` refuses without a journal
    record or Telegram notice when a turn is active, work is already queued,
    a command is pending, or a private batch is still open. If higher-priority
    work arrives after that admission and before it starts, the instruction is
    terminally skipped with a `work_skipped` record. There is no timer and no
    Telegram notice. Repeating an `id` returns the original item instead of
    queuing a duplicate.
- `GET /models` lists the selectable `provider/model` IDs and the thinking levels `POST /queue` accepts for each. It uses the same public catalog and capability helper as `/model`. An empty session scope means every available model. The response has no credentials, endpoints, or provider authentication. If the host catalog cannot be read, or a session transition is open, the endpoint returns 503 instead of a guessed list.
- `POST /coordinate` carries coordination between agents:
  - `{"kind": "claimed", "messageId": N, "agent": "username"}`: the receiver
    confirms the claim in the shared journal before acting on it.
  - `{"kind": "roster", "agent": "username", "roster": "fingerprint",
    "groupLifecycleVersion": 1}`: the fingerprint covers the group, owner,
    every agent's bot ID and the election step. The receiver answers with its
    own fingerprint, lifecycle version and whether both are compatible.
- `GET /status` returns `idle` or `busy`, queue depth by tier, and whether the
  group is verified. It also reports local task identities, execution/waiting
  state, pending request/recipient identities and terminal dispositions without
  including task text or private destination details. `idle` describes the
  execution queue, not the absence of waiting obligations. `model` reports the
  current session's live `provider/model` string, not a saved default. It is
  `null` when there is no current model, the endpoint's session generation no
  longer matches, a session switch is in progress, or a host transition is open.
  `model` remains the current chat model. `thinking` is the current thinking level. `savedDefaultModel` is the persisted `provider/model` that a local instruction will run, or null when that selection cannot be verified. `savedDefaultThinking` is the persisted thinking level for that same selection. These are separate from the current chat selection. `ownerActivity` is
  a separate facts-only object. A successful response includes it:

  ```json
  {
    "ownerActivity": {
      "lastOwnerMessageAt": null,
      "lastAgentMessageAt": null
    }
  }
  ```

  Each field is an ISO timestamp or null. The fields are independent. Null
  means that direction has not been counted, not that the other direction is
  quiet and not that the fact was unreadable. Omitting the object, or putting
  a non-ISO value in either field, is outside this success shape. The producer
  does not emit an unavailable marker, an `active` flag, or a recency window,
  and it does not compare either timestamp with a clock. A consumer that wants
  a window supplies its own. No message text is included. This is not a busy
  flag and not a mail schedule.

  `lastOwnerMessageAt` is the latest accepted conversational update in the
  configured private chat. A command does not count. That includes every
  current ordinary command, `/model`, `/thinking`, an unknown slash command,
  and a command added later: ordinary and unknown commands are accepted with
  a command field, and local selectors are journaled as local. When the
  counted update has a Telegram message date, the timestamp is that date;
  otherwise it is the journal time. A queue instruction is not an owner
  message. Group messages do not count.

  `lastAgentMessageAt` is the latest private conversational reply Telegram
  accepted, including one chunk of a split reply and a plain send. The job is
  an accepted private conversational update, its inbound batch, or a work item
  whose reply destination is private. A command reply does not count. An
  automatic compaction notice and an ephemeral activity or tool-intent message
  are not replies and do not count. A reply that produced no message ID does
  not count, and neither does a group reply or peer traffic. The timestamp is
  the time that send was recorded. A conversational private send with no
  counted owner message sets only `lastAgentMessageAt`.

  If this handler answers while the transport bridge is absent, both fields are
  null. Two nulls do not prove that transport is healthy.

The endpoint starts with the transport and stops on shutdown. A port that
cannot be bound disables the endpoint with a diagnostic and leaves the
transport running.
