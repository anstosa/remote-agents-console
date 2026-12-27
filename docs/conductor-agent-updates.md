# Protected Conductor and automatic agent updates

Automatic host agent updates retain their existing idle, question, installer-lock,
version-verification and recovery checks. A live protected Codex Conductor is not
an ordinary restartable worker.

The protected provider can supply read-only evidence that its current physical
runtime and private resources are disjoint from a supported updater's mutation
footprint. The proof binds the selected holder, native process birth, authenticated
allocation, executable sources and mount backing. Only positive disjointness
excludes that holder from an update reservation. Missing, changed, overlapping or
unverifiable evidence keeps the update blocked. No private source paths enter the
public status response or durable automatic-update journal.

This evidence grants no launch, retirement or restart permission. Existing input
to a proved-disjoint holder remains available, but prospective replacements use
conservative launch-scope admission. A failed fresh observation revokes cached
scope evidence, including when the physical process birth has not changed.

## Qualified system-runtime projection

New Conductor runtimes use a read-only synthetic `/usr` containing the pinned
system executable, Python ABI/stdlib, loader, certificate and support paths. They
do not inherit the host's complete recursive `/usr` mount graph. The verifier
checks the actual source identities, direct filesystem backing and complete guest
mount table, including immediately before release. Unexpected nested or opaque
mounts refuse startup rather than becoming exceptions in the updater proof.

Existing holders keep their original signed mount graph. Deployment does not
restart them or grant them a new proof. An explicit live replacement first
qualifies the candidate while the predecessor remains active; changed turns,
questions, source generations or failed qualification preserve the predecessor.
The ordinary protected retirement and conversation-preserving handoff still own
the transition. The narrower runtime is not a promise to expose arbitrary
`/usr/local` or WSL interop resources; additional required resources need their own
qualification.

## Contained OMX preparation

An explicit administrative command prepares an offline dependency-closed candidate
in a separate managed root without changing the configured live OMX installation:

```sh
pnpm agent-update:prepare-omx \
  --root <dedicated-managed-root> \
  --candidate <acquired-candidate-directory> \
  --node <canonical-node-executable> \
  --minimum-version <stable-semver>
```

Use canonical host paths, not container aliases. The managed root and candidate
must be owner-private, directly backed directories. The candidate contains
`node_modules/oh-my-codex` and its offline dependency closure; optional `cache`
contains the acquired native runtime. Materialize without npm bin symlinks: links,
credential files, unsupported mounts and unexpected file kinds are rejected.
Preparation does not download dependencies or copy an existing account/profile.

The fixed host helper uses the existing installer lock and supervisor. Candidate
code runs with explicit HOME, CODEX_HOME and cache paths, no network or inherited
control descriptors, a read-only package tree, and only the private stage writable.
Setup uses plugin mode without MCP or hooks; this is deliberately not production
stock-worker qualification. A version check and contained native schema check are
required before bounded output is published to an inert `prepared` selector.
No host `current` selector or live CODEX_HOME is switched. An already enrolled
root is not a preparation destination.

The command reports its generated job ID before dispatch. Successful preparation
returns `activation_pending` and exit code 2, not a completed update. Observe an
original job without executing setup again:

```sh
pnpm agent-update:prepare-omx --observe --job <original-job-id>
```

Unconfirmed dispatch, late publication failure and missing or malformed receipts
remain `uncertain`; observation never replays the installer. Runtime limits include
a deadline, per-file output limits, kernel-enforced scratch size/count quotas and
final tree bounds. Acquisition and preparation remain explicit operator actions.

## Managed activation

`adapters.omx.updates.managedOmx` explicitly enrolls an existing managed installation:

```json
{
  "preparedRoot": "/srv/agent-candidates",
  "root": "/srv/agent-runtime",
  "node": "/usr/bin/node"
}
```

Replace these examples with canonical host paths. Roots must be separate,
owner-private and directly backed. Enrollment is not migration: no global
installation, credentials, profile or conversation history is copied. Participating
workers must already have qualified committed stock-native owners from this layout.

The live root requires `current -> releases/<24-hex-job>` and an immutable package
at `current/lib/node_modules/oh-my-codex/dist/cli/omx.js`. Configure that exact
adapter program, no shell setup, stable explicit `CODEX_HOME`, and
`XDG_CACHE_HOME=<root>/current/cache`. The profile must already enable plugin hooks
and the OMX plugin, with its marketplace pointed at the stable `current` package.
Launcher and cache evidence must resolve to the same immutable release. Workers pin
physical paths, not the movable selector. Drift is refused, not repaired by setup. The three legacy update-command fields
remain syntactically required but are not executed in managed mode.

Managed metadata requires host Python 3, libseccomp, private Linux user/mount
namespaces and Landlock ABI 6 or newer. The enrolled native profile must already
contain a canonical `.tmp` directory and UUID `installation_id`; probes shadow only
these noncredential transient endpoints with private copies. Unsupported capabilities
fail closed, without an uncontained fallback.

Every candidate execution also requires an administrator-provisioned cgroup v2
ancestor named `rac-managed-omx.slice`, owned by the launch account with the CPU,
memory and process controllers delegated and enabled. The host launchers must run
in a leaf beneath this ancestor. Runtime checks create and verify only their own
fresh child scope; they never configure ancestor controls or enroll a host.
Missing delegation refuses managed execution before candidate code runs.

Systemd-managed preparation and activation select this slice explicitly. For the
host bridge, install its opt-in resource placement before enrollment:

```sh
HOST_TMUX_MANAGED_OMX=1 bash scripts/install-host-tmux.sh
```

This does not move or retire an existing bridge. A running bridge outside the
required slice is refused and must remain available until its holders can be
explicitly retired. Unmanaged direct launchers must already run beneath the
provisioned ancestor. Default bridge installation and ordinary updater placement
retain their existing behavior.

Each candidate scope has a one-core CPU quota, 1,280 MiB memory ceiling, no swap
and at most 64 tasks. Preparation and activation rendering use private tmpfs
scratch capped at 512 MiB and 24,000 inodes; metadata uses 64 MiB and 4,096 inodes
with a 45-second lifetime. Only bounded validated output is copied back after the
candidate scope is proved empty. Confirmed unpublished failures release temporary
storage; uncertain cleanup or publication retains the original recovery evidence.

Automatic activation observes the prepared selection, defers busy/questioning or
unproved workers, takes the shared native fence and restart locks, verifies the
predecessor, and publishes the exact candidate under the installer lock. Cache
materialization remains contained. Only the immutable release, append-only versioned
plugin cache and selector change; credentials/history stay in place. Managed OMX
never falls back to raw shell version probes or updates. The protected provider must also prove
the entire managed root and stable profile physically disjoint from its authenticated
mounts and credential directory. A shared protected profile still blocks activation.

Changed plugin hashes require the existing automatic hook-trust opt-in. The trusted
plain Codex metadata broker independently verifies maintained declarations, durably
arms the exact config postimage, then uses native user-layer compare-and-swap to
edit selected trust-hash leaves. Host readback requires that full semantic config
and unchanged account/package proofs. Unrelated edits or ambiguous writes cannot
grant trust or permit blind replay. With automatic trust disabled, untrusted
releases stay pending; arbitrary config edits are not reconciliation receipts.

Publication is `activation_pending`, not success. Every original conversation needs
fresh matching native admission and a verified committed successor in the same
thread before completion. Failed admission, new questions, changed owners or missing
inventory preserve the predecessor or keep activation pending. Recovery observes
the original receipt, never republishes. Removed or changed enrollment cannot
discard an unsettled durable publication fence.

Deployment never silently enrolls existing
shared-profile global installations.

## Remaining scope limits

- Native mounts backed by opaque layers such as overlay, FUSE or 9p remain
  unknown. Different visible device numbers alone do not prove distinct backing
  storage. Legacy opaque WSL holders remain blocked until a newly qualified holder
  proves the replacement projection; other unproved mounts remain blocked too.
- The current direct-backing proof supports ext4, XFS and tmpfs. Unsupported
  backing is a scope limitation, not an agent-version ceiling.
- Updating the private Conductor runtime is separate work. It must use protected
  qualification, exact retirement and conversation-preserving handoff, not the
  ordinary worker update/restart route.

Consequently, enabling automatic updates does not promise immediate installation:
an unproved participating holder is still reported as unable to update safely.
