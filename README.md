# pi-telegram-owner
A standalone Pi extension for one verified Telegram owner in a private chat:
transport, commands, protected canonical Markdown archive, photos and chronological
`telegram_timeline`. Datastore and observability are optional integrations.

Build with Node 24.14.1+, `npm ci`, then `npm run build`. The manifest loads only
`dist/index.js`. Pi, pi-ai and TypeBox are host peers; the package does not install a
second Pi runtime. Stock Pi 0.87.1 and the explicitly tested existing patched
0.87.1 artifact are the acceptance targets; other versions are unverified.

Polling and archive writes require macOS or Linux with a readable system boot
identity. macOS uses `kern.boottime`; Linux requires `/proc/sys/kernel/random/boot_id`
and `/proc/stat`. If these are unavailable, lock acquisition fails closed. Make
these kernel interfaces available to the process before starting the transport
or committing an import.

Create `<project>/.pi/telegram-owner/config.json` manually in a mode-0700 directory,
with mode 0600, positive `ownerUserId`/`privateChatId`, and `tokenEnv` naming the
bot token environment variable. Never commit a token. Configuration absence
registers tools/commands but starts no poller and writes no state.
See [setup](docs/setup.md) for configuration and CLI arguments.

Private-owner `/model` and `/thinking` open local inline selectors without an
agent turn. Choices respect the authenticated catalog, session model scope and
active-model thinking capabilities. Both commands appear in `/help` and the
reconciled private-chat command menu alongside `/help`, `/status`, `/stop`,
`/compact`, `/new`, `/reload` and `/save`; they can also be typed directly.
See [local selectors](docs/setup.md#local-model-and-thinking-selectors) for
expiry, recovery and host requirements.

`/save` snapshots the current provider, model and thinking level into that
project's `.pi/settings.json`, preserving unrelated settings and other projects.
It also records the current model's thinking override so inherited defaults do
not undo the choice. It does not change shared profile defaults, call a model or
reload Pi. Saved defaults are read on the next start; resumed sessions retain
their own choices. See [project preference save](docs/setup.md#save-project-preferences).

Optionally, an agent can share an owner-controlled Telegram group with other
agents. Every message in the room is recorded in one shared journal; agents
send explicit Request, Reply and Notify messages. Requests name explicit
recipients and automatically add any missing recipient @mentions to their text;
Replies identify the recipient's request obligation; notifications require no
acknowledgment. Delegated tasks wait durably without holding the execution slot.
Ephemeral queued/thinking/tool status appears only in each agent's private owner
chat, including for group work; actual group replies remain in the group.
An unaddressed owner message is claimed by whichever agent is free. A local queue endpoint on `127.0.0.1` lets
automation running under the same account queue owner-authority instructions.
See [group design](docs/design.md#group-chat) and [setup](docs/setup.md#group-chat).
For the implementation map and normal/control request paths, start with
[Module map](docs/design.md#module-map) and [Main flows](docs/design.md#main-flows).

The optional `datastore` object selects `mode: "auto"` (default), `"off"`, or
`"required"`, and an exact `store` (default `"telegram"`). Auto enables recall
and lexical refresh only when the active datastore advertises that store.
Off performs no discovery or RPC. Required keeps a bounded recall failure and
persistent diagnostic when unavailable while preserving transport and timeline.
A private wrapper may call `createTelegramOwnerExtension({datastore:{mode:
"required",store:"telegram"}})` and list only that wrapper in its Pi manifest.
No companion npm dependency or ambient namespace discovery is used.

Observability enriches activity from validated persisted v1 `tool-intent` entries.
Without them activity shows `Using <tool>…`; raw arguments are never used.

Three compiled CLIs are included:

```bash
pi-telegram-register-menu PROJECT_ROOT [--config-dir DIRECTORY]
pi-telegram-archive-import --prepare --export-root EXPORT --pi-session-root SESSIONS
pi-telegram-archive-import --export-root EXPORT --pi-session-root SESSIONS --dry-run
pi-telegram-group-import --export-root EXPORT
pi-telegram-group-import --export-root EXPORT --chat-id CHAT_ID --shared-root ROOT --dry-run
```

Menu registration contacts Telegram and is an explicit operator action. Private
archive import first prepares protected controls next to the export. Fill speaker
directions, re-prepare, and confirm one generated boundary candidate; no hashes
need hand calculation. Review dry-run counts before `--commit --output-root ROOT`,
which requires the matching checkpoint. Existing explicit control paths and
hashed speaker maps remain supported. See [setup](docs/setup.md#private-archive-import)
for the confirmation steps. Group import first prepares control files with
placeholders to fill in, then defaults to dry-run and adds only messages
missing from the shared journal with `--commit`. The CLIs run as
native Node programs without loading Pi. Pure helpers are exported as `/format`, `/markdown-projector` and `/importer`.

Validation commands: `npm run check`, `npm test`, `npm run build`,
`npm pack --dry-run`, `npm run test:package`. Default tests need no companion or
real Telegram. Qualification waits for completion, cancellation or expected
fixture state, without a wall-clock pass/fail deadline on tests or child commands.
Runtime/protocol timing contracts are exercised separately. Explicit composition
checks use actual candidate tarballs:

```bash
DATASTORE_TARBALL=/path/to/datastore.tgz OBSERVABILITY_TARBALL=/path/to/observability.tgz \
  npm run test:integration
```

To keep private terms and secrets out of commits, run `npm run hooks:install`
once per clone. Commits and pushes are then refused when an added line or a
commit message contains a line of `~/.pii` (one term per line, matched
case-insensitively; `#` lines are comments) or a nonempty credential value
from `~/.env`. Credential names must contain case-sensitive `TOKEN`, `API_KEY`,
or `PASSWORD`; there is no minimum value length. Private-term matching is
unchanged. `PRIVATE_TERMS_FILE` and `PRIVATE_SECRETS_FILE` select other
files. `npm run check:private -- --all` checks every staged file, including
unchanged ones.

Existing-branch pre-push scans exclude history already in the local `origin/main`
tracking ref. Feature commit messages and added lines outside that baseline remain
checked. New-branch scans still exclude all known remote history.

Public README/MIT history and extracted implementation attribution are preserved.
Only compiled code/declarations, generic docs, README, LICENSE and metadata ship.

Archive/control schemas use `pi-telegram-owner/<kind>/v1`. The boundary requires
an explicit session list and matching mode. See [setup](docs/setup.md) for source
controls, dry-run review and publication.
