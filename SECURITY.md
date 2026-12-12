# SECURITY

This document defines the trust boundaries and handling rules for opchain.

If a future implementation conflicts with this file, the implementation is
wrong or this file must be updated in the same change.

## Status

The repository now implements the core security-sensitive runtime behavior:
fail-closed profile selection, explicit env-token opt-in, refusal of
secret-printing `op` commands without `--allow-reveal`, sanitized provider
and delegated `op` environments, redacted provider telemetry, stable
expiry-state validation, and all-or-nothing migration apply behavior. This
file remains the source of truth for token, telemetry, subprocess, and
state-file boundaries.

## Security goal

opchain is meant to reduce accidental leakage and accidental misuse.

It is not meant to provide hard isolation between identities that run under the
same macOS user account.

## Real trust boundary

The real remote-access trust boundary is the 1Password service-account token
scope.

The local tooling layer can improve safety, but it cannot grant stronger access
control than the token itself.

## What opchain should protect against well

- accidental token leakage through shell env, `ps`, shell history, or normal
  debugging
- accidental use of the wrong token for the wrong identity
- accidental secret leakage into LLM and agent context during `.env.op`
  workflows
- stale or forgotten expiring records

## What opchain does not protect against

- a malicious process running as the same macOS user
- a same-user agent that can execute arbitrary local commands
- hard separation between identities on one shared macOS login

If hard isolation is required, the identities need separate macOS users,
separate VMs, or separate machines.

## Mandatory security rules

### Ambient env token state is ignored by default

The CLI must not silently accept ambient token env vars.

The only allowed env override path is:

- the current invocation passes `--allow-env-token`
- the process reads `OPCHAIN_TOKEN_OVERRIDE`

Without `--allow-env-token`, env token state must not participate in provider
resolution.

Provider subprocess environments are sanitized so ambient opchain token values
and delegated `op` service-account tokens do not cross into provider children.

Delegated `op` processes get the same allowlist, except `op run`. It receives
the caller's environment minus every variable whose name starts with `OP_` or
`OPCHAIN_`: its program sees the caller's own variables, while nothing in the
caller's environment can redirect `op` or supply a token. The program still
starts without the service-account token unless `--pass-token` is given.

With `--supervise`, `op run` starts opchain's supervise child in the
program's place. Unless `--pass-token` is given, the child removes
`OP_SERVICE_ACCOUNT_TOKEN` from its own environment and sets
`OP_BIOMETRIC_UNLOCK_ENABLED=false` before it starts the program, as
`/usr/bin/env` does for a plain `op run`; with `--pass-token` the program
keeps the token, as under a plain `op run`. The child removes the token
after the Bun runtime has loaded any env file, whether a `.env` in the
working directory or one named in Bun's own options, so no such file can put
it back. The child holds the injected values in its environment for as long
as it runs and passes that environment to each start of the program, the
same values the program would hold under a plain `op run`. It never prints
an environment value or a program argument, and it runs before config and
Keychain access, so it can resolve no token. The compiled binary is also
built without `.env` and `bunfig.toml` autoloading, so the released opchain
adds nothing from a `.env` in the working directory to the program's
environment. Run from source, `bun run` loads that `.env` into opchain's own
environment, which `op run` passes on minus `OP_` and `OPCHAIN_` variables,
as for any variable the caller sets; the supervise child itself is started
with `bun --no-env-file`, though it still loads `bunfig.toml`. A preload
that file names runs in the child while the token is still in its
environment, before the child removes it. Run opchain from source only in a
working directory you trust.

### `auto` mode is fail-closed

`auto` is not a write detector.

It is a read-safe allowlist. Only explicitly allowlisted read-safe command
shapes may resolve automatically. Everything else must require explicit profile
selection.

### Secret-printing op commands are refused by default

The CLI must not run an `op` command that prints a secret value to stdout
unless the current invocation explicitly opts in.

Refused forms, detected from the `op` command line before any token
resolution, config loading, or child spawn:

- `op read`, `op inject`, and `op document get` without a valid out-file
  (`-o` / `--out-file` whose value is non-empty, not `-`, and does not
  resolve under `/dev/`)
- `op item get` with `--reveal`, `--otp`, or `--format json`
- `op item create` and `op item edit` with `--reveal` or `--format json`
- `op run --no-masking`
- `op signin` in every form, including `--raw` and `-f`
- `op service-account create`, `op connect token create`, and
  `op events-api create`
- any unknown dash token while the command path is still a prefix of one of
  the forms above (`unclassifiable-order`), which fails closed
- a `--` separator directly preceded by a dash flag that is not a known
  boolean flag (`unclassifiable-order`), because op hands a value flag the
  next token even when that token is `--`, so the separator never reaches
  op and the tokens after it are still parsed as flags

The only override is `--allow-reveal`, accepted before the identity or
between the identity and `op`. It additionally requires an interactive
stdin (a TTY); stdout may stay piped. The refusal message names the safe
alternative and never echoes an argument value.

### The relay route: `--value-fd <n>`

`opchain <identity> --read --value-fd <n> op read <reference>` is the one
unattended route that moves a secret value off stdout: opchain writes the
value to inherited descriptor `n` and prints nothing itself. It requires
`--read` on the same command line, and `--allow-reveal`, `--pass-token` or
`--supervise` alongside `--value-fd` is refused: the relay is the unattended route and
takes precedence over the interactive override.

Relay mode validates the command line independently of the guard above,
before token resolution, config loading, or child spawn:

- the op argv is exactly `read` plus one `op://` reference. Every out-file
  spelling (`-o`, `-o<attached>`, `--out-file`, `--out-file=<value>`, and
  the next-token spellings), every global flag, any `--` separator, any
  unknown dash token, zero or multiple references, any second command
  word, and any non-read path are refused as `opchain: relay: grammar`
- descriptor checks, fail-closed, in order: `descriptor-not-open` (the
  number does not parse as a non-negative integer or the descriptor is
  not open), `descriptor-standard` (0, 1, or 2), `descriptor-not-pipe` (a
  TTY, regular file, directory, or block device), and
  `descriptor-alias` (the descriptor names the same underlying pipe or
  socket endpoint as stdout or stderr, compared by `st_dev`/`st_ino`
  identity, so a duplicated pipe pointing at stdout is refused exactly
  like stdout itself)

Both child streams are captured privately and mirrored nowhere, on
success or on failure. Acceptance is a child exit 0 inside one overall
deadline (the documented op timeout, `OPCHAIN_OP_TIMEOUT_MS`), which
also covers token resolution and the descriptor write; only then are the
buffered bytes written byte-exact to the descriptor, which opchain never
closes. Every relay failure exits 1 and prints exactly one stable
identifier line on stderr, with no appended detail (permitted metadata
such as the descriptor number or deadline appears only on separately
prefixed `opchain debug: relay:` lines under `--debug`, which never match
the identifier pattern):

    opchain: relay: grammar
    opchain: relay: descriptor-not-open
    opchain: relay: descriptor-standard
    opchain: relay: descriptor-not-pipe
    opchain: relay: descriptor-alias
    opchain: relay: spawn
    opchain: relay: config
    opchain: relay: token
    opchain: relay: child-timeout
    opchain: relay: child-failed:<denied|notfound|unreachable|unknown>
    opchain: relay: write-failed
    opchain: relay: deadline

A child's nonzero exit is classified from its private stderr by ordered
rules - permission wording first (1Password hides inaccessible vaults
behind existence wording), then existence, then transport, else
`unknown` - and the matched text is never printed. The child's own exit
code is not propagated in relay mode. A write that fails or outlives the
deadline may have delivered a prefix; opchain stops, discards the rest,
and reports `write-failed` or `deadline`.

### The relay's process lifecycle is the caller's process group

The relay's `op` child and its token provider run in opchain's own
process group, never detached. The caller owns the group, with one
exact recipe: start opchain in its own process group (`Setpgid`), and
send `SIGKILL` to `-pgid` on cancellation and again after `Wait`
returns - before waiting for the inherited pipe's EOF - on every read,
success or failure. Nothing a read started can then outlive it,
including after a SIGKILL of opchain itself: a descendant may hold the
child's pipes past the child's own exit, and the group kill is what
reaps it. Opchain's internal deadline kills its direct child with
SIGTERM, then SIGKILL after a grace period, never signals an
already-exited child, and settles at the deadline even when a
pipe-holding descendant delays the child's close event.

Known limits of this guard, all within the same-user threat model below:

- the TTY gate is a speed bump, not a boundary: a same-user process can fake
  a pty (`script`, `expect`), which matches the existing threat model
- a value transformed inside masked `op run` (base64, a substring) still
  prints; opchain cannot detect transformations
- a child of `op run --pass-token` that calls `op` itself, and bare `op` invoked
  without opchain, bypass the guard entirely
- a plain `op run` starts its program through `/usr/bin/env -u
  OP_SERVICE_ACCOUNT_TOKEN OP_BIOMETRIC_UNLOCK_ENABLED=false`, and with
  `--supervise` the supervise child removes the token and sets that variable
  in its own environment, unless `--pass-token` is given, so the program does
  not inherit the service-account token, and an `op` call inside it fails
  instead of raising the 1Password app's CLI-access prompt; the program still
  receives the secret values from its env file
- an out-file path that is a symlink to a device is not detected; only
  lexical `/dev/` prefixes are checked
- command aliases are matched from a fixed list (`items`, `documents`, `sa`,
  `connect tokens`), so an alias a future op release adds may not be covered
- a same-user caller can deliberately create a pipe, relay a value through
  `--value-fd`, and read it: like the TTY gate, the relay route is a speed
  bump against accidents, not a boundary against a determined same-user
  process
- the `--value-fd` descriptor checks bind what opchain writes to - never
  its stdout or stderr endpoint (by number or duplicated endpoint), never
  a TTY, never a regular file - but cannot bind what the receiving peer
  does with the bytes after it reads them; that is the caller's side of
  the contract

Structure-only inspection goes through `item-structure`, which prints
labels, types, value presence, and value length - never a value.
`secrets inspect` splits its reference and asks `op item get` for the item
in its vault, then checks the field exists; it prints labels only. A failed
lookup is classified from op's private stderr by the relay's ordered rules,
with op's quoted names removed first so a name cannot decide the class, and
reported with a fixed message; op's text is never printed.

### Subprocess output is not telemetry

Debug mode must never capture or emit child stdout or stderr.

This matters because `op` can print secret values by design. If debug mode
mirrors child output, the tool defeats its own purpose.

Allowed telemetry:

- identity and profile selection
- provider attempts and outcomes
- reveal-guard decisions (`op.reveal.refused` / `op.reveal.allowed`) with
  identity, form id, and refusal reason only
- relay decisions (`op.reveal.fd_relay`) with identity, the form id
  (`read`), a byte count, and one outcome from the fixed set `written`,
  `refused:<check>`, `child-failed:<class>`, `child-timeout`,
  `write-failed`, `deadline`, `spawn`, `token`, `config`
- command classification
- exit code
- duration
- byte counts

Disallowed telemetry:

- token values
- resolved secret values
- raw subprocess env payloads
- child stdout
- child stderr
- full environment dumps
- unredacted sensitive arguments

### Token mutation commands must not use argv for secret input

`token set` must never accept the token value on the command line.

Allowed input modes:

- hidden TTY prompt
- `--stdin`

Disallowed input modes:

- `--value <token>`
- positional token arguments
- implicit reads from ambient env

This rule governs opchain's own command line. It does not accept the token on
opchain's argv. Internally, `token set` stores the token by invoking
`/usr/bin/security add-generic-password`, which has no stdin mode for the
password on this subcommand, so the token is passed on that `security` child's
argv. For the brief lifetime of that process the token is visible to other
processes running as the same macOS user. That exposure is in scope of the
threat model above: opchain does not defend against a malicious process
running as the same user. The resolve-and-inject path keeps tokens out of the
parent env, `ps`, shell history, and agent context; this same-user argv
exposure is limited to the `token set` write path.

### Expiry tracking uses canonical IDs

Persist expiry records by:

- vault UUID
- item UUID

Vault titles and item titles are display metadata only.

### Persisted state must be updated atomically

State writes must use:

- temp file in the same directory
- rename into place
- a lock strategy for concurrent writers

Before replacing expiry state, add, remove and scan compare their original
snapshot with the current file under the lock. A stale command exits 1 and
leaves the newer file intact. Metadata lookups run outside the lock.

## Token resolution

Tokens are resolved through `/usr/bin/security find-generic-password` against
the macOS Keychain, or from the `OPCHAIN_TOKEN_OVERRIDE` env var when
`--allow-env-token` is explicitly passed.

### Configured vault lists

The per-identity vaults list in config.toml records which vaults an identity
is meant to use. opchain shows it in identity list and does not enforce it.
The boundary is the 1Password service-account token scope.

## Human and agent guidance

Before changing token handling, telemetry, subprocess execution, or file-state
behavior:

1. read this file
2. read `MIGRATION.md` and `PACKAGING.md`
3. update all affected docs in the same change

If a proposed change weakens any rule above, call that out directly instead of
quietly redefining the boundary.
