# Remote Agent Console setup

## Security boundary

This is a **single trusted operator** console: terminal and prompt access execute code as the Unix account running the server. It binds only to loopback; never expose it directly to the Internet. Loopback HTTP is supported for local evaluation only. Publish the console beyond the local machine only through an HTTPS reverse proxy or tunnel that preserves the configured Host and Origin.

### Browser control and reconnection

Only one authenticated browser controls a console at a time. Losing a connection,
letting a device sleep, or restarting RAC does not release that ownership: the
same browser reconnects automatically. If another browser takes control, the
previous browser must click **Take control** before it can use the console again.
Signing out releases control only when that browser still owns it.

RAC keeps the last controller in `.data/control-owner.json` under its server
checkout (`RAC_SERVER_CHECKOUT` when configured). The private record stores no
credentials or live connection lease. Keep it with the checkout's other runtime
state across deployments. On the first upgrade to this behavior, an existing
signed-in browser must take control once to establish the record. Invalid or
unreadable records prevent startup rather than silently forgetting ownership.

## Prerequisites

Linux with `/proc`, tmux 3.5 or newer, Node 22+ (Node 24 is supported), pnpm, a C/C++ build toolchain for the native `argon2` dependency, and an existing agent CLI (Codex by default). Configure each CLI the console launches under [`adapters`](#adapters).

```bash
pnpm install
cp config/remote-agent-console.example.json ~/remote-agent-console.json
# The starter configuration is valid scratch-only loopback HTTP.
node -e "require('argon2').hash('choose-a-long-password',{type:require('argon2').argon2id}).then(console.log)"
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
export RAC_PASSWORD_HASH='paste-the-argon2id-hash'
export RAC_SESSION_SECRET='paste-unique-32+-random-base64url-bytes'
export RAC_INSTANCE_STATUS_SECRET='paste-shared-32+-random-base64url-bytes'
export RAC_CONFIG="$HOME/remote-agent-console.json"
pnpm config:check "$RAC_CONFIG"
pnpm build
pnpm start
```

Open `http://127.0.0.1:8787`. Leave `projects` empty or omit it entirely to
launch scratch agents without configuring a repository. By default a scratch
agent starts in the console's home directory; set the top-level
`scratchDirectory` (an absolute path) to launch it elsewhere. The account home
the shell exports is unaffected — only the working directory changes. The
Scratch folder is also a Place: every pane under it that is outside a
configured Project (an Agent started by hand, a terminal) belongs to it, and its
notes and terminals are shared. With `scratchDirectory` unset that folder is the
home directory itself, so every such pane anywhere under it lands in the one
Scratch Place; set `scratchDirectory` to keep it narrow. A pane outside both the
Scratch folder and every Project is a Scratch Place of its own. A git repository
is the exception: an agent started by hand in an unconfigured repository, inside
the Scratch folder or anywhere else, gets its own tab as an **implicit Project**
(see [Projects](#projects)). Before
publishing the console, replace `publicOrigin` with its canonical HTTPS origin.

Set the top-level `editor` to a command line such as `"/usr/bin/nvim"` to add
an Editor button to the Workspace toolbar, beside Terminal. It opens a new
Console shell at the Place and runs the command in it once the shell is up;
quitting the editor ends the shell and closes its Terminal, even if your tmux
configuration sets `remain-on-exit`. The command runs in the operator's
interactive shell, never sandboxed, and is never sent to the browser.

The same `editor` adds an editor button to each file header in the Code panel
and in a guided review. It opens the working tree's copy of that file at the
selected line, or at the diff's first change when no line is selected (the
top of a file in the File view), by appending
`+LINE 'path'` to the command. vim, nvim, emacs, nano, micro and kakoune all
understand that form; an editor that wants another one (VS Code's `-g
path:LINE`, say) is not supported by the jump.

### Browser preferences

Settings marked **This browser** apply only to the current browser: **Name** on
the **This browser** page, plus **Terminal font**, **WebGL terminals**, **Theme**,
**Reduced motion**, and **Notification sounds** on **Interface**. These remain
drafts until **Save changes**. **Done** in the Rename dialog stages the name;
it does not save it. **Validate** does not apply preferences, and **Discard changes**
restores the currently applied values. Browser-only saves remain available when
installation files cannot load. When saving browser and file edits together,
failed file validation or saving leaves browser preferences unapplied.

Set **Flyout markers** on **Interface**, **Dynamic worktrees** on **Projects**,
**Default file action** on **Files**, and **Usage pace** and **Reply suggestions**
on **Agents**. These are application settings and take effect after restart; old
browser overrides no longer apply. When reply suggestions are enabled, an idle
Agent with a latest assistant response can show suggestions, including for
statements. The server generates and caches drafts when it observes the completed
response, even with no clients connected. Returning clients share that result
instead of starting another model request. The cache lasts until the response,
process, or account changes, or the server restarts. The row stays hidden without a usable source. It shows plain
**Generating suggestions...** text during generation and **No suggestions** only
when an attempted generation times out. Empty or failed results hide the row.
A stalled browser request stops loading after 35 seconds without automatically
retrying.
To set the default adapter, star a configured
agent on **Agents**, or choose **Use automatic** to use the first available adapter.

Settings lists start as compact item summaries. Use **Edit** to open an item's
fields; closing the editor keeps its staged changes. Arrow buttons reorder
ordered lists, the trash button removes an item, and **Add** opens a new item
for editing. These actions still use the global **Save changes** button.

Settings with a code-defined default always show their controls, even when omitted
from the config file. Viewing them does not write defaults into the file; editing
stages only the changed values and any default container needed to preserve its
other items. Boolean switches sit to the right of their label and description.
Restart guidance appears in the non-dismissable **Restart pending** toast after
saving, rather than on individual settings or pages. Successful saves show a
temporary **Saved** toast that dismisses after five seconds.
The restart screen shows whether RAC is preparing, checking settings,
restarting, reconnecting, or restoring its last working configuration. Once the
server starts restarting, the recovery countdown continues even while RAC is
offline. If the countdown runs out or automatic recovery fails, open **Manual
recovery** for instructions. A successful restart shows a dismissible notice
and checks for a newer UI in the browser that started it. The page reloads only
if the UI changed; if you have unsaved work, finish it and choose **Reload UI**.
After automatic recovery, saved settings stay pending so you can review them.

For Compose installations, the host first builds the RAC image while the current
service remains available, with a separate ten-minute build timeout. A failed
build leaves the running service untouched. Replacing RAC then arms a temporary
three-minute watchdog in the host settings worker, independent of the RAC process
and browser. The watchdog requires a new RAC boot with the expected settings and
a healthy local listener; the old running
process does not count as a successful restart. If RAC does not return in time,
the worker stops the forward restart commands and automatically runs the same
last-known-healthy recovery used by the host recovery command. Recovery retains
the saved settings so they can be corrected and retried. Cloudflare-only
operations do not arm the RAC watchdog.

To refresh an existing host settings watcher, first update the deployed checkout
to a revision containing the watcher fix. If the console updater is blocked,
fast-forward from the host with `git pull --ff-only`. Then run
`scripts/install-settings-applier.sh compose` from that checkout, or use
`scripts/install-settings-applier.sh systemd` for a native installation. Run
as the original service user with the same `XDG_STATE_HOME` and
`XDG_CONFIG_HOME` settings used for installation. Rebuilding the console
container alone does not refresh the host unit.

### Add Cloudflare remote access from Settings

Start RAC locally first, then open **Settings → Cloudflare**. Token onboarding is
available for Docker installations with the host settings applier installed.
It uses a remotely managed tunnel; no Cloudflare account API token is needed.
Native installations retain management of an already installed tunnel service.

1. Open the [Cloudflare dashboard](https://one.dash.cloudflare.com/), go to
   **Networking → Tunnels → Create Tunnel**, choose **Cloudflared** if asked,
   and name the tunnel.
2. In **Setup Environment / Install and Run**, copy **only the tunnel token**
   from the installation command. Do not execute the command: RAC runs its own
   connector. Paste the token into Settings and select **Start connector**.
   This leaves RAC at its existing address and does not remove a legacy tunnel.
3. After Cloudflare shows the connector online, select **Continue**. Add a
   **Published application** route under **Routes → Add route** (called
   **Public Hostname** in older dashboards).
4. Choose a hostname under your Cloudflare-managed domain. Copy the **Service
   URL** shown in RAC Settings; the default is `http://127.0.0.1:8787`. If the
   dashboard splits the fields, choose **HTTP** and enter `127.0.0.1:8787` in
   **URL**, using your configured RAC port. This loopback address works because
   the managed connector uses host networking. Save the route.
5. Enter the same hostname in RAC and select **Verify and use hostname**.
   Confirm the address change. RAC compares a fresh local and public health
   proof before changing `publicOrigin` or restarting itself. Verification
   failure leaves the existing public origin unchanged so the route can be
   corrected and retried.
6. Open the verified HTTPS address and sign in again. Keep the original page
   open until setup succeeds; the restart watchdog provides host recovery.

The panel includes **Copy setup instructions**, **Copy service URL**, and
**Copy hostname** buttons. Saved tokens are never sent back to the browser and
are mounted into the connector as private, read-only token files rather than
command-line arguments. Leave the token field blank to reuse a saved token.
Existing tunnels show their configured endpoint, connector **Up/Down** status,
and expandable **Configuration files**. Select **Replace tunnel** to reopen the
setup guide; opening it does not change the running tunnel. Existing file-managed
tunnel sources remain editable in that disclosure. Remotely managed routes stay
in Cloudflare rather than an invented local configuration file.
Installation checkout handover is blocked while a managed token connector is
active, rather than risk leaving its private credential in the old checkout.

Cloudflare Access must allow the unauthenticated `/healthz` route during this
verification; a redirect or Access login page is not a healthy RAC response.
Published application routes are Internet-facing, so retain RAC authentication
and configure any additional Access policy deliberately. See Cloudflare's
[setup guide](https://developers.cloudflare.com/tunnel/get-started/) and
[token-file documentation](https://developers.cloudflare.com/tunnel/reference/run-parameters/#token-file).

### Keyboard shortcuts

The web app's shortcuts work like tmux key tables. `root` is always active, and `C-b` switches to the `prefix` table for one key: `c` opens a Terminal, `1`–`9` and `0` go to a panel, `n`/`p`/`l` step through panels, `w` and `s` pick a Workspace, `z` expands the current panel, `x` closes it after a y/n question, `g` opens Lazygit, `:` opens the command palette and `?` lists every binding. Press `C-b` twice to send it to the focused terminal. A table waits 10 seconds for its key, and a floating indicator above the active split’s input controls shows shortcut attempts in purple and consumed bindings in green. Ordinary typing in prompts, notes, terminal output, and other fields stays hidden, as do modal and shortcut-recorder keystrokes. Leader keys remain visible while their table waits; the completed command appears alongside its leader and the whole sequence fades together. `Ctrl+?` or **Settings → Keyboard shortcuts → View active shortcuts** opens the bindings sheet, which groups every command’s shortcuts together. Global direct bindings have no table label; focus bindings show their condition and prefixed bindings show their prefix table. Disabled commands keep their description struck through and hide their keys and edit buttons. The sheet is read-only; **Edit in Settings** opens the server’s dedicated Keyboard shortcuts settings section. Simultaneous keys are separated by **+**, with each key in its own outline and familiar modifier labels: Ctrl, Alt, Shift, and Win on Windows, Cmd on macOS, or Super elsewhere.

In **Settings → Keyboard shortcuts**, select the pencil beside a binding, press the replacement keys and select **Apply shortcut** to stage the edit. **+ Add** stages another assignment; the red trash icon removes one. **Use prefix** chooses a direct shortcut or a leader table. For direct shortcuts, **Condition** chooses where the key applies; for prefixed shortcuts, select the leader table. **Disable**, **Enable**, **Reset** and **Reset all shortcuts** also stage config changes. Reset restores built-in assignments rather than browser preferences. Browser-reserved and unsafe typing keys remain rejected; the same chord can be used in different tables but cannot overwrite another command in the same table.

Condition tables apply without a leader:

| Condition | Key table | Applies when |
| --- | --- | --- |
| Text selected | `when:text-selected` | The focused field or surface has an actual selection. `Ctrl+C`, `Cmd+C`, and `Ctrl+Shift+C` copy selected Agent or Terminal output here; normal editor copy still belongs to the browser. |
| Prompt focused | `when:prompt` | The Agent's prompt text box owns the keyboard. Defaults include inserting a newline, saving the draft as a Note, and `Ctrl+C` to clear an unselected draft. |
| Terminal input focused | `when:terminal-input` | A dedicated Terminal's shell input owns the keyboard. This excludes its draft editor and Agent output. |
| Terminal selection mode | `when:terminal-selection` | A dedicated Terminal is in explicit or active selection mode, even before the selection contains text. |
| Terminal focused | `when:terminal` | Focus is anywhere within a dedicated Terminal panel, across its input, selection, draft, and chrome modes. |
| Agent focused | `when:agent` | Focus is within the Agent panel, including its prompt and output. |
| Browser focused | `when:browser` | Focus is in RAC's Browser panel controls. Keys inside the embedded site stay with that site. |
| Note editor focused | `when:note-editor` | The editable Note content text area owns the keyboard. |
| Code/diff focused | `when:code` | Focus is within Code comparison or the read-only File preview. |
| Files focused | `when:files` | Focus is within the Files panel. |

**Text selected** is the most specific condition. A specific focus or mode such as **Prompt
focused**, **Terminal input focused**, or **Terminal selection mode** runs before its broader
panel condition, with global `root` last. Agent output belongs to the Agent panel, not the
separate Terminal panels. An unbound or declined action falls through to the next applicable
table. A pending prefix or confirmation still has first priority.

Existing explicit `root` settings for a shortcut that moved to a condition still apply.
An old removal or replacement suppresses that scoped default unless the scoped key is
configured explicitly. Existing remap keys stay where they were configured.

The application config file’s `keys` field is the source of truth for this server. All shortcut changes use the top-right **Save changes** button together with other staged Settings edits; they never write browser-local shortcut preferences. **Discard changes** restores the saved file values, and failed validation or a revision conflict retains the draft. Keyboard changes require a server restart: the non-dismissable **Restart pending** notice supplies the explicit restart action, while the quick reference and active shortcuts continue to use the running server’s bindings until then. Legacy browser overrides are ignored and are not automatically promoted to server-wide settings. **Advanced key tables and terminal commands** edits the same file-backed keys, including exact terminal commands and protected credential values. The recorder preserves full unmasked terminal commands when moving them; masked commands must be edited through the advanced controls rather than copied from a redacted dashboard label. Native editor navigation and terminal/CLI keys are unchanged.

The top-level `keys` adds tables and bindings, replaces default bindings, and removes them with `null`:

```json
"keys": {
  "root":   { "C-b": { "table": "prefix" }, "C-g": { "table": "git" } },
  "prefix": { "x": null },
  "when:prompt": { "C-c": null, "C-M-k": "clear-prompt" },
  "git":    { "l": { "terminal": "lazygit", "reuse": true }, "d": { "terminal": "gh dash" } }
}
```

- Chords use tmux's syntax: `C-` (Ctrl), `M-` (Alt), `S-` (Shift) and `Super-` (Win on Windows, Cmd on macOS, Super elsewhere), then a character (`?`, `%`, `L`) or a named key (`Left`, `Space`, `F1`). A key matches the character typed, so an uppercase letter is the same as `S-` plus the lowercase letter.
- A binding is an action name such as `"next-panel"` (the command palette lists them), `{ "table": name }`, or `{ "terminal": command, "reuse"?: bool }`. A terminal binding opens a Terminal in the current Workspace that runs the command and closes when it exits. With `reuse`, the key focuses that Terminal while it runs instead of opening another. The browser sends only the binding's table and key; the command stays on the server.
- `navigate-left` and `navigate-right` work like christoomey/vim-tmux-navigator. When the focused Terminal is running vim, the key goes to vim. Otherwise they move to the previous or next panel, wrapping at the ends. For vim to hand back at its edge, configure it to write `ESC ] 7337 ; navigate ; left|right BEL` to its terminal when there is no split in that direction. Bind them in `root`, for example `"C-h": "navigate-left", "C-l": "navigate-right"`.
- A binding in `root` or a focus table needs `C-`, `M-` or `Super-`, or a function key, so it cannot steal ordinary typing. `Shift+Enter` is also allowed for **Insert a newline in the prompt** in `when:prompt`.
- The console refuses to start on a chord a browser keeps for itself (`C-t`, `C-n`, `C-w`, `C-q`, `C-S-t`, `C-S-n`, `C-S-w`, `C-Tab`, `C-S-Tab`, `C-PageUp`, `C-PageDown`, `C-S-p`, `C-S-u`, `C-]`), and on a binding to a table that does not exist.

When `remoteServers` connects multiple console instances, configure the same
separately generated `RAC_INSTANCE_STATUS_SECRET` on every peer. Keep each
instance's `RAC_SESSION_SECRET` unique: it signs browser sessions and must not
be reused as the federation credential. The status API exposes only the
server's published name and icon (its name and the hash of its artwork) plus
aggregate question, completed, idle, or unavailable attention; a second signed
peer endpoint returns that artwork. Each endpoint's signature is bound to it, and
both reject unsigned or stale peer requests. A peer whose artwork is not a
static SVG the viewer accepts shows the terminal icon there; its own Settings
marks that library icon **Peers show Terminal** (see [USAGE.md](../USAGE.md)).

To run the console and its managed tmux/Codex sessions in Docker instead, see
[the Docker Compose guide](docker.md).

## Adapters

Each agent CLI the console launches is configured once under `adapters`, keyed
by kind (`codex`, `omx`, `claude`, `pi`, `opencode`). The console launches a kind by
prepending its `program` to the adapter's own arguments and appending the
operator's, so a checkout never chooses a program — adapter configuration is
global:

```json
{
  "adapters": {
    "codex": { "program": "/usr/local/bin/codex" },
    "claude": { "program": "/usr/local/bin/claude", "args": ["--model", "opus"], "env": { "SOME_VAR": "1" } }
  }
}
```

An executable adapter entry takes `{ program, args?, env?, setup?, teardown?, updates? }`.
`program` must be an **absolute path to a real executable**, not a version-manager
shim that needs a shell. `args` (≤64) and `env` (names `^[A-Za-z_][A-Za-z0-9_]*$`) are the
operator's additions. Values are never shell-expanded — the console shell-quotes
them — so there are no placeholders, and `env` is not a place for secrets.
Configuring zero adapters — an empty or omitted block — is valid: the console
then only observes hand-started agents. Adding a kind whose program is missing
or not executable does not stop the server; that kind shows as unavailable in
**Global settings → Agents** with the reason, and every other kind still
launches. `pnpm config:check` reports the same non-fatal warning.

**Interface.** Under **Settings → Agents**, Claude, Codex, and OMX each offer
**Transcript** (`transport: "structured"`, the default) or **Terminal**
(`transport: "tmux"`) in their corresponding `adapters.<kind>` entry. The
setting applies to new launches after the console restarts; running agents and
Conductor hosts keep their own interface.

`setup` and `teardown` are optional shell-interpreted lifecycle commands for
host- or operator-specific shims. `setup` runs in the launched pane through the
same login shell as the agent, in the launch directory (the worktree for a
worktree launch, the home directory for Scratch), before the program; a non-zero
exit stops the agent from ever starting — the failure is visible in the pane.
`teardown` runs after the console stops a running agent of the kind (Turn off,
Restart), in the stopped agent's folder, best-effort: a failure is logged and
never blocks the stop. Unlike `setup`, `teardown` runs through the tmux server's
`sh` with the server's environment, not your login shell, so it does not see
profile-only `PATH` entries — keep it to absolute paths and plain commands. On
Restart both fire, so make the commands idempotent.

`updates` is an optional all-or-nothing object with three trusted shell commands:
`current` prints the installed version, `latest` prints the newest upstream
version, and `run` performs the update. The first non-empty output line from each
version command must be a valid semantic version. Global settings shows the
installed version, offers **Update** only when the upstream version has greater
semantic precedence, and aggregates any available agent update into a purple dot
on the settings gear. Checks are cached for 15 minutes; invalid or failed checks
do not expose shell output to the browser.

Browser updates run as background operations with short status-polling requests,
so a slow package installer does not have to hold a tunnel request open. Only one
agent installation runs at a time; retrying the same active update resumes its
status instead of launching another installer. If the console restarts and loses
the operation status, check the installed versions before retrying.

Use adapter launch settings to disable each CLI's own startup updater once this
surface is configured. Codex accepts
`"args": ["-c", "check_for_update_on_startup=false"]`; OMX should receive the
same Codex argument plus `"env": { "OMX_AUTO_UPDATE": "0" }`. The explicit
`updates.run` command remains available even though launch-time checks are off.

### OMX

OMX (oh-my-codex) is its own kind, configured under `adapters.omx` with the real
OMX executable — for a mise install that is `node_modules/.bin/omx` inside the
install, not the mise shim. Codex and OMX sit side by side, so some worktrees
can run plain Codex and others OMX: the Launch menu offers both, and the console
remembers which one each worktree used last. Terminal OMX launches use
`--direct` (OMX's direct policy, which runs the Codex TUI in the pane and
manages no HUD panes). `--direct` and `--tmux` are reserved, so a copy in `args`
is dropped with a boot warning. An OMX pane is badged OMX, the plain-Codex team
workers OMX spawns stay hidden from the dashboard, and a listed Codex Conversation
resumes under the kind the worktree last used (codex or omx).

**Transcript** uses the native app-server transport. RAC inspects the selected
launch context and verifies the initialized process, without a separate question
validation or test answer. A failed Transcript launch never falls back to
Terminal. Choose **Terminal** to launch the CLI in a tmux pane with RAC's
terminal prompt, question, and conversation controls. This does not unlock
managed input for legacy panes: those still accept direct terminal Input mode.
Restart an idle agent to resume its exact conversation in the configured
interface. If the destination cannot open that conversation, the original agent
stays open. Review and update-advisor panes retain their separate delivery paths.
After an OMX plugin update, Codex may mark its hooks as modified. Review and
trust the updated hooks in Codex's `/hooks` menu before retrying the launch or
restart. RAC never bypasses that trust review.

The Codex-only features — ChatGPT accounts, update advisor, the app-server
command catalog — still read `adapters.codex`; an OMX-only configuration does
without them. The review tour is not one of them: it runs on the agent
[`review.tour`](#reviews) names, so an OMX-only configuration can generate tours
with Claude. A `codex` entry whose program is actually OMX
(the pre-split configuration) still launches, but as the wrong kind; the console
warns at boot and in `pnpm config:check`.

### OMX on ZFS

The console stops agents by killing their pane, which leaves OMX's session
pointer (`<worktree>/.omx/state/session.json`) pointing at a dead session. OMX's
own recovery needs `renameat2(RENAME_NOREPLACE)`, which ZFS lacks, so every
following launch aborts with `session_pointer_unusable`. Configure the pointer
cleanup as the OMX adapter's lifecycle commands:

```json
{
  "adapters": {
    "codex": { "program": "/usr/local/bin/codex" },
    "omx": {
      "program": "/absolute/path/to/omx",
      "setup": "rm -f .omx/state/session.json",
      "teardown": "rm -f .omx/state/session.json"
    }
  }
}
```

`setup` alone is sufficient (it is the guaranteed pre-launch repair); `teardown`
keeps the checkout tidy between launches and, being keyed by kind, never fires
for a plain Codex stop. Relative paths in either command resolve against the
directory the command runs in — the worktree for `setup`, the stopped agent's
folder for `teardown`.

The program is launched from an interactive zsh shell by default. Set
`RAC_INTERACTIVE_SHELL` for container or direct sessions and
`RAC_HOST_INTERACTIVE_SHELL` for host-tmux sessions. Absolute zsh, bash, and
fish paths are supported; each loads the operator's normal configuration
(`.zshenv`/`.zshrc`, `.bashrc`, or `config.fish`) before starting the agent. The
operator `setup`/`teardown` commands use POSIX shell syntax. A configured
`newTask` command instead runs in the selected interactive shell, so its aliases
and functions are available; write the command using that shell’s syntax.

New console-created headless panes with default tmux styles receive the console theme's default foreground/background colors (Catppuccin Mocha for Dark, Latte for Light) before their shell or agent starts. This lets programs such as Codex query both terminal colors during startup instead of falling back to monochrome output or a gradient blended against the wrong background, and lets programs that ask tmux for the light/dark theme (`CSI ? 996 n`) see the console's choice. The console theme is the Light/Dark setting of the browser in control: it is sent when that browser takes control and on every toggle, and defaults to Dark until a browser sends it. A toggle also recolors the panes the console colored, so programs that enabled theme update reports (mode 2031), such as Neovim, follow it live. Panes with default or custom tmux styles, and sessions with an attached real terminal, are not restyled. Programs that read the colors only at startup keep them until they restart.
Set `RAC_HOST_PATH` to a complete PATH when host commands require executables
outside the host shell's normal startup environment.

When `adapters.codex` is configured it also becomes the Codex binary that
container-local or direct headless Review runs and ChatGPT account management
use; `RAC_CODEX_BIN` overrides it. Headless Claude Review runs likewise use
`adapters.claude.program`, overridden by `RAC_CLAUDE_BIN`. A host-tmux update advisor instead uses
`RAC_HOST_CODEX_BIN`, falling back to the host-side `adapters.codex.program`.
The advisor inherits `adapters.codex.args` and `adapters.codex.env`, including
account/profile selection, even with an executable override. Its approval,
sandbox, terminal, and working-directory flags replace conflicting adapter
flags so the review stays in the server checkout. `setup` runs only when the
advisor uses the configured executable.
The dedicated advisor disables Codex hooks for its invocation so new or changed
hooks cannot block startup with a trust dialog or run before the review's approval
boundary. Normal agent launches and saved hook trust settings are unchanged.
With neither applicable value set, the Codex-only feature reports unavailable
rather than spawning a bare `codex` from `PATH`. The **Global settings** flyout
shows the ChatGPT accounts section only when `adapters.codex` is configured.

The advisor is shared by every browser that takes control of the same RAC server.
Closing **Review update** leaves the advisor running. Reopen the review to
resume the same conversation for that revision. The browser starting the update
must still explicitly acknowledge the guidance. Advisor panes created by older
versions with abbreviated revision labels aren't reused for new reviews.

If the installed Codex supports `--no-daemon`, add it to `adapters.codex.args`
to keep Terminal Codex launches and the advisor off the shared background server.
This is useful after switching accounts when that server still holds the
previous login. Existing agents are not restarted by this setting.

Scratch defaults to the starred agent, or the first available agent when none
is starred or the starred agent is unavailable. Choosing another agent for a
Scratch launch does not change that default. Worktrees, directory Projects, and
ad-hoc folders still offer their last-used agent first.

### Claude Code

```json
{ "adapters": { "claude": { "program": "/usr/local/bin/claude" } } }
```

With Claude Code configured for Terminal, launching it from the console gives
accurate Attention state, Enter-submitted prompts, safe interrupts, and named
Conversations. The console never touches anything under `~/.claude`: on every launch
and resume it passes `--settings` pointing at a console-owned file it renders at
boot into `<RAC_ADAPTER_FILES_DIR ?? .data/adapters>/claude/hooks.json`. That file
**only adds hooks** — Claude merges hook entries across settings levels, so your
own settings are unchanged. The hooks map Claude's lifecycle events to the
console's Attention states by running `scripts/hooks/rac-attention`, which writes
the tmux pane options the console polls. Do not put `--settings`, `--continue`,
`--resume`, `--session-id`, `-p`/`--print`, `--bare`, or `--safe-mode` in
`adapters.claude.args`; the console composes those itself and drops them with a
boot warning.

**Terminal or Transcript.** `adapters.claude.transport` (Settings → Agents → Claude → Interface) chooses how new Claude launches are driven:

```json
{ "adapters": { "claude": { "program": "/usr/local/bin/claude", "transport": "tmux" } } }
```

- `tmux` (*Terminal*): Claude Code's own screen in a tmux pane, as described above.
- `structured` (*Transcript*, the default): the console runs Claude in print mode in a holder window of the Workspace session, as it runs Pi, and shows a transcript Panel:

  ```
  claude -p --input-format stream-json --output-format stream-json --verbose --replay-user-messages --permission-prompts host --permission-prompt-tool stdio --mcp-config '{"mcpServers":{"rac":{"type":"sdk","name":"rac"}}}' --settings '<inline JSON: console SessionStart handlers for the launch nonce and optional workspace URL context>' [--resume <id>] [--model <m> [--effort <e>]] [--permission-mode <mode>] <adapters.claude.args>
  ```

  You get steer, Inline questions (the model asks through the console's `ask_user` tool, which needs no permission; Claude's own `AskUserQuestion` is denied, since over the structured Transport it arrives as a permission request that answers none of its questions), tool permission requests that only you can grant from the console (one too long to show in full can only be denied), the model picker, and the Agent panel's Conversation selector. Terminal's `!` shell commands aren't available in Transcript.

  - **Steer.** A steer is sent as a user message while the Turn runs. The CLI folds it into the Turn at the next tool call, or runs it as a Turn of its own once the Turn ends; the console reads which from the CLI's echo of the message and its `command_lifecycle` lines. A steer left over when its Turn ends stays pending until the CLI runs it (it may run several, one Turn each); one the CLI drops, or one still waiting after a quiet minute with nothing running, is shown as unread. Cancelling a Turn does not withdraw a steer already sent: the CLI runs it after the interrupt (what the interrupt reports as still queued is not yet verified against a live CLI).
  - **Models.** With `allowedModels` (Claude aliases such as `opus` or `sonnet`) the picker offers those; without them, any model Claude lists. A model's Effort is a launch argument: choosing another the model supports restarts the Agent, on its Conversation once that has been saved, and is refused while a steer waits. Claude does not restore a Conversation's model on resume, so the console names the Agent's model whenever it starts its process again (resume, Restart, a Conversation switch); a Conversation resumed from the list by a new launch starts on the Launch menu's model, or Claude's default.
  - **Permissions and sandbox.** Claude's own sandbox and permission mode (`auto` included) come from your settings and `adapters.claude.args` exactly as in a pane, and the Launch menu's model, Effort and permission choices apply the same way. The permission choice is kept whenever the console starts the Agent's process again (a Restart from the Launch menu takes the menu's choice); after the console itself restarts, one that loosens the Agent (bypass) is not restored, while a restrictive one (plan, do not ask) is. The console does not sandbox Claude either way.
  - **Folder trust.** Print mode skips Claude's folder trust dialog and would load a folder's project settings, hooks and `.mcp.json` servers unasked. So before every structured launch the console reads Claude's own trust record for the launch's account (`.claude.json` in the `CLAUDE_CONFIG_DIR` of `adapters.claude.env`, else in the launch's home) by Claude's own key: inside git, the main worktree's top level, so a linked worktree of a trusted repository is trusted as in the TUI; elsewhere the real folder. Only that exact key counts, never a trusted folder above it. In a folder Claude does not trust yet it drops your `--mcp-config` and `--setting-sources` arguments, adds `--setting-sources user --strict-mcp-config`, and says so in the transcript: the folder's project and local settings and hooks are ignored, and only the console's own MCP server runs (none of yours, user-level or `--mcp-config`). Your user-level settings and hooks still apply, run with the folder as their working directory. Open Claude in Terminal mode there once and accept the trust prompt to lift this. The console never writes the trust record.
  - **Arguments.** Each structured launch drops from `adapters.claude.args` what it composes itself or what would break its protocol client: those listed above for a pane plus `--input-format`, `--output-format`, `--verbose`, `--replay-user-messages`, `--permission-prompts`, `--permission-prompt-tool`, `--tools`, `--include-partial-messages`, `--bg`/`--background`, `--no-session-persistence`, `--fork-session`, `-w`/`--worktree`, `--json-schema`, `--forward-subagent-text`, `--cloud`, `--teleport` and `--from-pr` (a boot warning names them). Short flags combined into one (`-pc`) are not taken apart, so write them separately. In a trusted folder your own `--mcp-config` servers still load beside the console's.
  - **Conversations.** A Conversation started over the structured Transport is listed under its first prompt until it is renamed (print mode writes no generated title); headless Review runs stay hidden. Continuing the latest Conversation resumes the newest one listed for the folder, or starts a new one.
  - **Host bridge.** Ordinary Claude agents can use either interface under the [host bridge](docker.md). A Transcript launch requires the host holder runtime and the same workspace path on both sides of the bridge. The separate Claude Conductor is not supported there.

The setting applies to new launches after a restart of the console; running Agents keep their Transport. Both read and write the same session files, so a Conversation moves to the configured one when a new launch resumes it, for example from the Conversation list or a Restart. Anthropic may bill print-mode (`-p`) use differently from interactive use, which is why both stay available (ADR 0021).

To get the same state and Conversation naming for Claude sessions you start **by hand**
(the console reads a hookless session as permanently *finished* and cannot name
it), add the same script as an optional dotfile hook in your own
`~/.claude/settings.json`, for example on `UserPromptSubmit`:

```json
{ "hooks": { "UserPromptSubmit": [ { "hooks": [ { "type": "command", "timeout": 5, "command": "/absolute/path/to/remoteagents/scripts/hooks/rac-attention working" } ] } ] } }
```

`rac-attention` exits 0 doing nothing unless it is inside a tmux pane and a tmux
binary resolves (`$RAC_TMUX_BIN`, else `tmux` on `PATH`), so it stays harmless in
shared dotfiles on hosts without the console.

To also render Claude's `AskUserQuestion` dialog as an Inline question (numbered
choice buttons the console answers with one tap), add a `PreToolUse` hook matching
`AskUserQuestion` that passes `--payload` — the flag makes `rac-attention` store the
hook's stdin (the question body) in the `@rac_question` pane option the console
reads (ADR 0006). A payload over 64 KiB is dropped, and any later report without
`--payload` clears it:

```json
{ "hooks": { "PreToolUse": [ { "matcher": "AskUserQuestion", "hooks": [ { "type": "command", "timeout": 5, "command": "/absolute/path/to/remoteagents/scripts/hooks/rac-attention question --payload" } ] } ] } }
```

**Known limitations.** A directory Claude has never opened shows its trust dialog
on first launch — the console never pre-accepts it, so UI-created worktrees hit it
once. A hookless session (see above) reads as *finished* and cannot be named from the console. Any
text already in the input box concatenates with a console paste. Under the
[host bridge](docker.md), set `RAC_HOST_REPOSITORY` to the host checkout path;
without it `claude` (and `pi`) show as unavailable, because the injected file paths
must be the ones the host-side agent sees. The console writes the rendered files
under `<RAC_HOST_REPOSITORY>/.data/adapters` (or `RAC_ADAPTER_FILES_DIR`); that
directory must resolve to the same bytes inside the container and on the host — a
bind mount at the same path, or an explicit shared `RAC_ADAPTER_FILES_DIR` — so the
host-side agent reads the file the container wrote.

**`adapters.claude.sandbox`** takes the same lists as `adapters.pi.sandbox` except `env`, and confines only a Claude Conductor (see [The Conductor](#the-conductor)). Your other Claude Agents run under your own Claude sandbox settings.

### Pi

`adapters.pi` enables Pi Agents. The console runs its own pinned Pi, so the entry
takes no `program` or `updates`, only `args`, `env`, `setup`, `teardown`,
`allowedModels` and `sandbox`. Pi is driven over its RPC mode rather than in a terminal (ADR 0017): a Pi Agent's Panel is a transcript, and its process runs under a small holder in a tagged window of the Workspace's tmux session, so a console deploy does not stop it. Docker's host bridge can run Pi using a matching host installation; see [Docker Pi setup](docker.md#pi-and-conductor-on-the-host-bridge).

**Allowed models** are the only models a Pi Agent may run on: one ordered list,
edited under **Global settings → Agents → Pi**, each entry an exact Pi
`provider/id` (no globs) with an optional default Effort (Pi's thinking level:
`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`):

```json
{ "adapters": { "pi": { "allowedModels": [
  { "model": "openai/gpt-5.6", "effort": "medium" },
  { "model": "openrouter/~anthropic/claude-opus-latest" }
] } } }
```

- The first entry is the default for a new Conversation. A launch passes the list
  as `--models` and the model as `--model`.
- The model chip in a Pi Agent's header switches between them while the Agent is
  idle, with an Effort control offering only the levels that model supports. A
  switch applies from the next prompt and is marked in the transcript.
- The launch menu and a Schedule can name a model and Effort for that launch or
  Schedule only; neither is remembered.
- The model belongs to the Conversation. Resuming or switching to one restores
  its model, unless that model is no longer allowed: then the Agent moves to the
  first entry and the transcript says so.
- When an entry matches no model Pi can reach (a typo, or a lapsed login), the
  Agent's transcript says so once it starts.
- With no entries, Pi uses its own default model (from your
  `~/.pi/agent/settings.json`; a Worktree's `.pi/settings.json` never loads), and
  the model picker is hidden.

**Named conversations.** A Pi Agent names, starts and switches Conversations in
place while it is idle, keeping its queued prompts. The Named list includes Pi
Conversations started in a Pi TUI by hand, once they have a name (`/name` in
the TUI); resuming one launches a Pi Agent on it. The console reads Pi's sessions
from `PI_CODING_AGENT_DIR` (else `~/.pi/agent`) in its own environment.

**Do not resume a Conversation by hand while a console Agent holds it.** Two Pi
processes writing one session file interleave their entries, and neither sees
the other's turns.

**Deploys, exits and the pin.** Each Pi runs under a holder in a tagged window of
its Workspace's tmux session, so restarting the console does not stop it: the
console reconnects and a Turn in flight completes.

- A Pi whose process exits is **Exited**. Its queue is kept and nothing is sent
  to it; its Panel shows Pi's stderr with Resume, Open holder window and Close.
  Resume, or sending it a prompt, relaunches it on the same Conversation and the
  queue drains in order. Close stops Pi and turns its queue into Notes.
- Only a live Pi blocks a Worktree's Remove; Remove closes an Exited one.
- The launch menu's Agent list shows the pinned Pi version and the latest one on
  npm, with no Update button: Pi updates when the console's pin is bumped. A Pi
  still running another version after a deploy restarts on the pinned one when it
  is next idle, on the same Conversation, keeping its queue.

**Logins.** RAC's Pi shares your `~/.pi/agent`, so log in once in a Pi you start yourself and the console's Pi uses it: `/login openai` (Sign in with ChatGPT; not the older `openai-codex` login) and `/login openrouter`. Keys then live in `~/.pi/agent/auth.json` rather than your environment, which is where they belong: a Sandboxed Agent's commands never see that file.

**What loads.** RAC's Pi loads only what the console vets. It starts with `-ne` (none of your own extensions or packages, and none of Pi's built-ins, so no server in your `mcp.json` starts), `--offline` (no package installs or tool downloads at startup; `grep` and `find` need `rg` and `fd` on your PATH or already in `~/.pi/agent/bin`), `--no-approve` (a Worktree's `.pi/settings.json`, `.pi/extensions` and `.pi/mcp.json` never load), and an explicit `--tools read,bash,edit,write,grep,find,ls,ask_user`. The console's own extension is always loaded. A Worktree's skills and prompt templates do load: the console passes `.pi/skills`, `.agents/skills` and `.pi/prompts` explicitly when they exist, and your global skills load as usual. To opt one of your own extensions back in, add it to `args`, for example `"args": ["-e", "/home/me/.pi/agent/extensions/approval-gate.ts"]`; it then runs unconfined inside Pi's process, so opt in only what you trust. Its tools stay hidden from the model until you name them too, with your own full list after it (the last `--tools` wins): `"--tools", "read,bash,edit,write,grep,find,ls,ask_user,my_tool"`.

**`!` commands.** The console offers none for Pi, and its extension refuses them. Use a Terminal.

**Sandbox.** Pi launches Sandboxed unless you choose **Without sandbox** for that one launch (ADR 0004). Pi itself runs on the host; only the model's tool calls are confined:

- `bash` runs each command through the sandbox runtime (`bubblewrap`, `socat` and `ripgrep` must be installed): it may write only the Agent's folder (its Worktree), what a commit writes in its git directory (see below) and a per-session temp directory; it reaches only the domains you allow; it cannot open Unix sockets, read Pi's credentials, or reach the console's own state (its private directory with the holder sockets, `.data`, `.env` and config file) or the tmux server.
- Commands may commit, in a main checkout or a linked Worktree, but write nothing that configures git, runs code through it or points it elsewhere: `config`, `config.worktree`, `hooks/`, `info/`, `modules/`, `commondir`, `worktrees/`, `remotes/`, `branches/`, and a linked Worktree's `.git` file and its own `commondir` and `gitdir`. A `.git` cannot be moved aside and replaced, and outside a repository a command cannot make one. In a linked Worktree the shared git directory's other files, `packed-refs` included, stay read-only.
- **A Sandboxed launch writes into a main checkout's `.git`:** when they are missing, it adds a `commondir` reading `.` (which git treats exactly as no `commondir`) and empty `hooks/`, `info/`, `modules/`, `worktrees/`, `remotes/` and `branches/` folders, so that each can be protected in place. Otherwise the sandbox would hold an empty placeholder there while each command runs, which stops git.
- The console runs its own git with overrides a Worktree's repository cannot undo (`safe.bareRepository=explicit`, `diff.ignoreSubmodules=dirty`, `fetch.recurseSubmodules=false`, `submodule.recurse=false`, `core.fsmonitor=false`, `core.hooksPath=/dev/null`), so nothing a command leaves in a Worktree runs through the console's git. As a consequence the console never looks inside submodules: their uncommitted changes do not count as uncommitted work, so a dirty submodule no longer blocks a pull request switch (the switch moves the branch and leaves the submodule as it is), though a change to a submodule's recorded commit still shows. Console-driven git runs no hooks, your own included: none runs when the console adds a Worktree or switches a branch. A bare repository Project must have a path ending in `.git`: the console names it to git explicitly by that path, and takes nothing else for a bare repository, whatever is in the folder.
- Before any git that writes (a pull request switch's stash, switch, reset or clean, adding or removing a Worktree, deleting a branch), the console checks that the checkout it means is the top of its own work tree, and refuses with an error otherwise. A command that breaks a checkout's `.git` cannot turn that git onto the repository around it.
- Two things stay yours to watch. An Agent working in the console's own checkout can edit `scripts/`, which the console's self-update runs on the host, so review the diff there before you update the console. And the console's git still reads your `~/.gitconfig`, so do not point an `include.path` or `includeIf` in it at a file inside a Place, where a command could write it.
- Nothing is writable in a folder that is your home directory or above it, or that holds a configured Project or the console's own checkout: a Scratch or directory Agent there can read but not write. Searching (`grep`, `find`, `ls`) from a folder that holds a denied path is refused, so search a subfolder.
- Files other tools run code from stay protected anywhere in the folder, for commands and file tools alike: shell rc files, `.gitconfig`, `.gitmodules`, `.mcp.json`, nested `.git`, `.vscode`, `.idea`, `.claude/settings*.json`, `.claude/commands` and `.claude/agents`, and the folder's `.pi`.
- The file tools (`read`, `write`, `edit`, `grep`, `find`, `ls`) follow the same rules, checked inside Pi: no reads of Pi's credentials and other Conversations (`auth.json`, `oauth.json`, `mcp-auth.json`, `models.json`, `mcp.json`, `sessions/`), of `~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.config/gh`, `~/.config/gcloud`, `~/.docker/config.json`, `~/.git-credentials`, `~/.netrc`, `~/.npmrc`, Claude's and Codex's credentials, of `/proc`, or of your `denyRead` paths, and writes only where commands may write, never into Pi's state directory. `read`, `write` and `edit` check the file they opened as well as the path they were given, so a command running beside them cannot swap a link under a check.
- Each command gets an allowlisted environment, not Pi's: `PATH`, `HOME`, `USER`, `SHELL`, `LANG`, `LC_*`, `TERM`, `TMPDIR`, the sandbox's proxy variables, and the names you list in `sandbox.env`. Provider keys and tokens in your environment never reach a command.
- If the sandbox cannot start, the launch fails with the reason (shown in the Agent's Panel) and nothing is dispatched to it. A Sandboxed Agent's status line says it is Sandboxed.

The lists come from a top-level `sandbox` block, shared, followed by `adapters.pi.sandbox`; both take `allowedDomains`, `deniedDomains` (host names or `*.host` patterns, no URLs; none allowed means no network), `allowWrite`, `denyWrite`, `denyRead` (absolute or `~/` paths) and `env` (variable names):

```json
{
  "sandbox": { "allowedDomains": ["registry.npmjs.org", "github.com", "*.github.com"], "denyRead": ["~/.ssh", "~/.aws"] },
  "adapters": { "pi": { "sandbox": { "allowWrite": ["~/.cache/pnpm"], "env": ["GH_TOKEN"] } } }
}
```

What is not confined: the Pi process itself (its provider traffic and its own state writes), and extensions you opt in with `-e`.

**A Pi you start by hand** in a Terminal stays a Terminal: the console never recognises or drives it.

### The Conductor

Edit its controls under **Global settings → Conductor**. Its on/off switch keeps
the configuration when disabled; save and restart RAC to apply the change. Kind
switches between Pi and Claude. For Pi, Model searches the API-backed
catalog for configured providers, independently of running agents, and choosing a
model not already allowed also adds it to Pi's Allowed models in the same save.
For Claude, Model offers Claude's Allowed models (Agents → Claude).
Effort's **Default** uses the model's configured effort rather than
an explicit override. Which tools it may call is its column of the caller
matrix on the MCP page.
Worker kinds chooses which kinds of Agent it may spawn: Pi alone by default, the
only kind that carries the console's sandbox guarantee.
Project is the ID of its configured non-Git directory Project—its home folder
and standing `AGENTS.md` guidance—not a limit on the projects it coordinates.

The Conductor is one always-running Pi or Claude Agent that can act on the console itself, through the console's MCP server (ADR 0018). It is the only Agent with that access. Configure it with a top-level `conductor` block:

```json
{
  "projects": [{ "id": "conductor", "label": "Conductor", "path": "/home/me/conductor" }],
  "adapters": { "pi": { "allowedModels": [{ "model": "openai/gpt-5.6", "effort": "medium" }] } },
  "conductor": { "kind": "pi", "project": "conductor", "model": "openai/gpt-5.6", "effort": "high", "maxWorkers": 4, "maxSelfStartedTurnsPerHour": 30, "scriptDeadlineMinutes": 10 }
}
```

- `enabled` defaults to `true` for existing configurations. Set it to `false` to turn Conductor off while preserving its home, model and column of the caller matrix.
- `kind` is `pi` or `claude` (see "A Claude Conductor" below). When enabled, that kind's adapter must be configured, and `model` must be one of its Allowed models (`adapters.<kind>.allowedModels`); `effort` is optional and must be one the kind takes. Changing kind starts a new Conversation: none carries over between kinds.
- `project` names a directory Project (a folder that is not a git checkout). It is the Conductor's working folder and the only place its commands may write, and its `AGENTS.md` is your standing guidance to it. Its tab sorts first. If that folder is missing, the console still starts: the Conductor stays off and you get one push saying why.
- What it may call is its column of the caller matrix (`mcp.tools`, the MCP settings page). By default it gets the console tools except the dangerous ones (`deactivate_agent`, `start_new_task`, `switch_branch`, `switch_pull_request`, `move_branch`, `move_pull_request`) and the GitHub reads (`get_github_overview`, `get_github_pull_request`), which you turn on there. It never gets `answer_agent_question`, `move_queued_prompt` or the `launch_*` tools, whatever the matrix says: one Agent never consents for you, and those launches are unsandboxed. A tool added to the console later stays closed to it until its manifest entry opens it.
- `spawnKinds` (default `["pi"]`) names the kinds its workers may be: `pi`, `claude` and `codex`, each one configured under `adapters`. **Only Pi workers carry the console's sandbox guarantee.** A Claude or Codex worker runs under your own configuration of that agent, which the console neither sandboxes nor checks (ADR 0018): before you add one, make sure its permissions and sandbox settings restrict a worker as you want, since text the Conductor reads can steer what it asks a worker to do.
- `maxWorkers` (default 4) caps the workers it has starting or live at once, of every kind.
- `maxSelfStartedTurnsPerHour` (default 30) caps the Turns it did not get from you: reports, Watch events and Schedule Runs aimed at it. The excess waits in its queue, behind any prompt of yours, and you get one push that it is throttled.
- `scriptDeadlineMinutes` (default 10): a code mode script that runs longer cancels its Turn, and its transcript says so. A Claude Conductor has no code mode, so this does not apply to it.

**Lifecycle.** The console launches an enabled Conductor when it starts and again whenever it exits, on the same Conversation, keeping its queue. After 3 exits in 10 minutes it stays Exited and you get a push; prompts to it keep queueing until you resume it. It is always Sandboxed (see Pi's sandbox above, and "A Claude Conductor" below). Its menu offers Restart, which starts its process again in place, and its Conversations menu offers New Conversation; there is no Close or Turn off in that menu. Use the Conductor settings switch to turn it off without losing its configuration; removing the `conductor` block also turns it off. Its model chip shows its configured model without a picker, and it loads no skills or prompt templates from its folder.

**Its MCP access.** At each start of its process the console mints a token, keeps only its hash, and hands it to the RAC Pi extension over Pi's RPC channel; the extension registers the console's `/mcp` (at your `publicOrigin`) with it. The token never enters a command's environment, never reaches the model and is redacted from Raw events. Commands cannot reach the endpoint anyway: the console's `publicOrigin` host and listener address are denied domains for every Pi's commands. The token stops working when the process exits or is restarted. A Claude Conductor gets no token: the console serves its tools itself, over Claude's own control protocol, and only after it has read Claude's effective settings back and confirmed its sandbox (see below).

- `/mcp` is served whenever a Conductor is configured, though the OAuth and voice parts remain off without `integrations.enabled`. Its column of the caller matrix alone decides which tools it may call.
- It acts without Davo's voice mode, has its own rate limit (120 calls a minute for each process, counted per MCP call, so one script cannot hammer the console), and never reaches another console through federation. Every call is in the integration audit log.
- It acts only within its scope: every configured Project, and any other Place while its Workspace exists. Worktrees and Agents elsewhere are not listed, and a call on one answers not found.
- Its commands share every Pi's network allowlist (`sandbox` and `adapters.pi.sandbox`; for a Claude Conductor, `sandbox` and `adapters.claude.sandbox`). Since it can read across your Projects, keep that list to what you would let it send data to. The denied console hosts are names and the listener address; a wildcard you allow that resolves to the same proxy can still reach `/mcp`, where only the token admits a caller.
- A Pi Conductor uses code mode to batch and filter console calls (a Claude Conductor calls the `mcp__rac__*` tools directly): a script calls them as `tools.mcp__rac__<tool>(args)`, and each result carries its data in `structuredContent`. Scripts get no `models` (no direct provider calls outside the Allowed models).

**The caller matrix.** The MCP settings page is one table of the console's tools, grouped by capability, with a column for each caller: ChatGPT, Davo, Conductor and Agents. Open a group to see its tools and each one's risk. A cell is on or off; a group cell shows mixed when some of its tools are on, and changing it sets them all. A grey, disabled cell is one the tool's manifest never allows that caller, and says so. A caller whose switch is off (ChatGPT's `integrations.enabled`, Davo's Voice switch, the Conductor's, and `agents.enabled`, which is off by default) keeps its column, greyed, with a link to the switch. Each column's **Only reads** allows every read that caller may make and turns off its writes. Only the cells you change are saved, in `mcp.tools`; turning one back to its default removes it. Turning off every Davo cell still allows audio chat with an empty MCP catalog.

**Agents' tools.** With `agents.enabled` on (Settings → MCP → Agents use console tools; restart RAC to apply), every structured Claude Agent and Pi Agent other than the Conductor gets the tools its column allows as `mcp__rac__<tool>`, and is told its own `worktree_id` and `agent_id`. Claude gets them on the console's own `rac` server, beside `ask_user`, answered over Claude's own protocol, so no token or endpoint is involved, and the inline settings allow each tool the Agents column can offer by name, so they never prompt. Pi's protocol carries no tool calls, so a Pi Agent gets a console token of its own at launch, given over its protocol as the Pi Conductor's is: the RAC extension registers the console's `/mcp` with it, the console keeps only its hash, and it stops working when the Agent closes or exits, or once Agents are switched off, while surviving a restart of RAC that keeps the Agent's process. A Sandboxed Pi Agent's commands get an allowlisted environment and cannot reach the console's addresses, so they never see or use the token; an unsandboxed one's could read it from Pi's process, which grants them only that Agent's column on its Worktree. A Pi Agent launched while Agents were off gets the tools at its next launch. Each Agent acts as itself on its own Place only: its Worktree's Stack (start, stop and restart, never build or migrate), status, pull request and review, Notes, and the shell buttons that name Agents in `runBy` (never a prompt button). The Conductor can prompt Agents and spawn workers, so a button that names Agents is one it can have run too. Notes are kept per Project, so it reads its Project's Notes and those shared to every Workspace, as the Conductor does, and may edit and delete only those it wrote until you save one. A call naming another Worktree answers not found, and calls never reach another console. Every call is decided afresh and audited, at most 120 a minute for each Agent's process, so a cell you turn off applies to the next call after the restart. A Claude Agent's tool list refreshes then too, a Pi Agent's when it is next launched. Terminal Claude and Codex Agents are not given the tools yet.

While talking to Davo, finish a complete request with **over**. Pauses do not send
the request: Davo collects the speech until that final cue, then acts or replies.
Muting or closing listening discards unfinished speech. Request and operation IDs
are generated and tracked by RAC; the operator is never asked to provide them.
Changes apply after saving and restarting RAC. Davo's voice lease and approval
checks remain independent of the matrix, which grants Voice no raw execution and
does not replace Conductor's sandbox.

**What it does with them.**

- **Prompting lets it drive your Claude and Codex Agents**, which run under their own sandboxing, not the console's (ADR 0018). The Conductor reads other Agents' answers, logs and files, so text it reads could steer what it prompts them to do, and through them what they do; a review it starts launches Claude or Codex reviewers likewise. For a hard line, turn its `queue_prompt` and review cells off in the caller matrix.
- `queue_prompt` sends a prompt to another Agent and returns its `prompt_id`. The prompt shows a "from Conductor" chip in that Agent's queue and history. When the Turn it started ends, the console queues a report back to the Conductor: the target, how it ended (completed, failed, interrupted, the Agent's process exited, the prompt never went out, or the Agent is gone), the answer up to 8 KiB, and how to read the rest. Reports survive a deploy. A report is not a dispatch, so it reports nothing itself. It may list, edit and remove only the prompts it queued (one it removes is not reported), and cancel only a Turn it dispatched.
- Questions from Agents it dispatched to still come to you. No `finished` push comes for a Turn the Conductor dispatched, or for a Turn of its own it started from a report, event or Run, unless that ends in a question.
- `spawn_agent` launches a worker in a Worktree within its scope, of a kind in `spawnKinds` (Pi unless it asks for another), optionally on an Allowed model of that kind. A Pi worker is Sandboxed; a Claude or Codex worker opens in a new window of the Worktree's Workspace, under your configuration of that agent, is answered once it is ready for a prompt (one that is not, such as Claude asking to trust the folder, is closed), and its questions come to you. Workers are ordinary Agents: with `agents.enabled` on they get the Agents column on their own Worktree, which never includes `spawn_agent`, so spawning is one level deep, and their header shows the Conductor as their origin. `close_agent` closes only its own workers; their queue becomes Notes.
- `create_worktree` creates a Worktree in a configured Project, as the Add dialog does: a new branch (from origin's default, fetched first, unless it names a `base`), an existing local or remote branch, or an open pull request that is not from a fork, optionally recording the Issue a branch is for. It is pinned and the Project's setup command runs before the tool answers, but nothing opens in it: the Conductor spawns its workers there. It refuses a fork's pull request before fetching it, because nothing guards a fork's code once it is checked out: a Stack started there, or a Claude or Codex worker, would run it unsandboxed.
- It may start, stop and restart a stack or one Stack process (never build or migrate), read a Stack process's log (`get_process_log`), and start a review, which is reported back ready or failed.
- It may create Notes in its scope. It may edit, delete and schedule only its own, which are marked "Conductor"; once you save one, it is yours. A Schedule it sets is aimed at itself.
- A Schedule may target the Conductor (the target picker offers it while one runs). A Run queues the Note's text to it as a labelled "scheduled run" and is recorded `delivered`; it launches no Agent.
- In its transcript, reports and Runs are labelled rows, and another Agent's answer inside a report is shown as plain text in a box marked untrusted.

**GitHub.** With its GitHub cells turned on in the caller matrix, it reads your GitHub queue from the console's GitHub cache, the same data the Overview and GitHub panel show:

- `get_github_overview`: your open pull requests, pull requests asking for your review and Issues assigned to you, with the reasons the panel shows a row may need you (someone else spoke last on a current unresolved review thread, failed checks, conflicts, changes requested on the current head, your review requested or re-requested), whether each is new to you, and the Worktrees holding each item (else its Project's main worktree). `lists`, `waiting_only`, `repository` and `limit` (20 a list by default, at most 50) narrow it.
- `get_github_pull_request`: one pull request's summary (state, head, mergeability, checks, linked Issues, Worktrees), each check, and its reviewers by default; `sections: ["discussion"]` adds its description, review threads (unresolved ones by default), review summaries and comments, a page of entries at a time with bounded text and a `cursor` for the next page. Comment text is shown to it as untrusted.
- It sees only the repositories of the configured Projects it may act on; an Implicit Project's repository is never listed, and a pull request elsewhere answers not found, as one GitHub does not have does. Credential-shaped text in what it reads is redacted, as in every integration answer. A Worktree it may act on shows as a destination whatever Project holds it; others are left out unannounced. Seeing a Worktree lets it do nothing more there than its other cells allow.
- `refresh` is `if_stale` by default: data over a minute old is read again first, once, sharing any read already running and GitHub's rate limits with the browser's poll, so it works with no browser open. `cached` answers from memory with no side effects, and `now` reads again unless the last read is under ten seconds old (while GitHub's budget runs low, only once the data is stale). The reads it starts are held to an allowance of ten, then one every 30 seconds; past it, it is answered from memory and told it was throttled. A read that just failed is not tried again for ten seconds. Each answer says how old the data is, what the call did about GitHub, and why a read failed (no token, a rate limit and until when, or GitHub failing); a list never read is `null`, not empty.
- Reading never marks anything seen for you: what is new on your Overview stays new until a browser shows it to you. A refresh does let an open Overview show what changed, and drops the seen marks of reasons that ended, as the poll does, so one that comes back is new again.
- By design it does not see replies on a pull request you already reviewed unless it asks for your review again: a new or repeated review request is the signal. Each answer lists what the reasons cannot show.

**Watches.** Nothing wakes the Conductor but you, reports, its Schedules and the Watches it sets itself. Each change a Watch sees reaches it once, as a queued prompt starting `[RAC event] Watch <id> #<n>`, and counts against `maxSelfStartedTurnsPerHour` like a report.

- `watch_pull_request` (a Worktree, which names the repository, and a number): its checks settling (all passed, or failed) on each new head, a new unresolved review thread, a merge conflict appearing, and it being merged or closed, which ends the Watch.
- `watch_process` (a Worktree and one of its Stack processes): each time the process exits, with its status and log path.
- `watch_review_requests` (a Worktree, naming its repository): a pull request requesting a review from your own `gh` user, first or again; a request to one of your teams does not count. The role prompt tells it to set this only when you ask.
- `watch_command` (a command and a description): the console runs the command in the Conductor's folder under its sandbox (its write scope, the network allowlist, the allowlisted environment), in a window of its Workspace under the holder. The lines it prints to stdout within 200 ms are one event, shown to it as untrusted output, and its exit is the last. More than 20 events in a minute stops it, with an event saying so, and so do 20 of its events waiting because the Conductor's queue is full. It keeps running across console restarts, and starts again after a reboot.
- The pull request and review-request Watches read GitHub once a minute with the console's GitHub token (`RAC_GITHUB_TOKEN`, else `gh`'s login). A Watch takes what it sees when it is set as its starting point; the tool answers that state, and only later changes are events.
- Watches belong to the Conductor, not its Conversation: they survive New Conversation, restarts, deploys and reboots. The console stores each with the last state it saw (`.data/watches.json`, or `RAC_WATCHES_FILE`), so a change during a deploy is told once the console is back, and nothing is told twice. Output a command printed after the console stopped and before it exited during the same deploy is lost; its exit is still told.
- `list_watches` and `unwatch` manage them; it may keep 50, at most 5 of them commands (each runs its own processes). One event keeps at most 64 KiB of a command's output and says how many more lines it skipped. The Conductor's header shows a Watches button with the count, listing each Watch with Remove, which also stops a command Watch's command. When the Conductor is turned off, its Watches go too.

**A Claude Conductor** (`"kind": "claude"`, ADR 0022) needs `adapters.claude` with `allowedModels`:

```json
{
  "adapters": { "claude": { "program": "/usr/local/bin/claude", "allowedModels": [{ "model": "claude-opus-5-5" }], "sandbox": { "allowedDomains": ["registry.npmjs.org"] } } },
  "conductor": { "kind": "claude", "project": "conductor", "model": "claude-opus-5-5", "effort": "high" }
}
```

- `model` must be one of `adapters.claude.allowedModels`, which also limits your own Claude launches to that list. Its workers default to Pi (`spawnKinds`), so without `adapters.pi` name them, e.g. `"spawnKinds": ["claude"]`.
- It always runs in print mode (`claude -p`, the Transcript interface), whatever `adapters.claude.transport` says; that setting chooses only your own Claude launches. The console refuses it under the Docker host bridge, where its confinement has not been proven.
- **It ignores your Claude configuration.** It loads no user, project or local settings, so none of your hooks, plugins, MCP servers, permission rules or sandbox lists, and only the built-in tools `Bash`, `Read`, `Edit`, `Write`, `Grep` and `Glob`. `adapters.claude.args` and the Launch menu's permission mode do not apply to it; `adapters.claude.env` still does, since it names the account.
- The console writes its whole settings inline: a sandbox that is on, fails closed and allows no unsandboxed command, taking its lists from the top-level `sandbox` block plus `adapters.claude.sandbox` (`allowedDomains`, `deniedDomains`, `allowWrite`, `denyWrite`, `denyRead`; no `env`, since its commands get the CLI's environment), with the same denied paths and console hosts as a Sandboxed Pi; and permissions that allow the console's tools and edits in its Project only. `adapters.claude.sandbox` confines only the Conductor: your other Claude Agents follow your own sandbox settings.
- Before it gets the console's tools, the console reads Claude's effective settings back and refuses unless its own are the only source, the sandbox is on, fails closed and allows no unsandboxed command, and file tools are blocked outside its working folders. A Claude update that breaks that check fails the Conductor's launch rather than running it unconfined.
- Anthropic may bill print-mode use differently from the terminal, and an always-running Conductor is the most exposed case. Setting `kind` back to `pi` is the way out.

**Why Pi or Claude.** The console can arm and confirm Pi's sandbox itself, and hold the token inside Pi's process where commands cannot read it; for structured Claude it writes every setting Claude loads and reads them back, and answers its tool calls over Claude's protocol, with no token at all. It cannot see whether a Claude you configure yourself, or Codex, has its sandbox on, and an Agent whose commands are unconfined could read another process's token from `/proc` or drive any pane. So only Pi and a console-confined Claude can be the Conductor, and by default it spawns only Sandboxed Pi workers. Adding `claude` or `codex` to `spawnKinds` is your judgment that your configuration of that agent confines its workers well enough; the console takes your word for it.

## Reviews

The guided **Review tour** and the opt-in AI **Code review** are both a *Review
run*: one prompt sent to one agent in the Worktree, which answers with JSON the
console validates (ADR 0010). Only `codex` and `claude` can run one. The optional
`review` section chooses how:

```json
{
  "review": {
    "agents": { "claude": { "mode": "interactive" }, "codex": { "mode": "headless" } },
    "tour": { "agent": "codex", "model": "gpt-5-codex", "effort": "low", "prompt": "…" },
    "defaultPreset": "correctness",
    "presets": [{ "id": "correctness", "label": "Correctness", "agent": "claude", "effort": "high", "prompt": "…" }]
  }
}
```

Every field is optional.

- `agents.<kind>.mode` is `headless` (the default) or `interactive`. A headless
  run is a child process with schema-constrained output: `codex exec --json
  --sandbox read-only`, or `claude -p --tools Read,Grep,Glob,Skill
  --setting-sources user --session-id <id>`. Each run keeps its conversation so an
  Ask can resume it (ADR 0013); neither CLI lists these where you resume
  conversations. Claude Review runs load only your user settings, never
  the reviewed Worktree's `.claude/settings*.json`, whose hooks and `env` would run
  whatever the tool limits say.
  Claude bills `-p` use separately from interactive use, which is why the mode is
  set per kind. An interactive run is a fresh, visible Agent of that kind in the
  Worktree's Workspace, named `🗺 Tour · <branch>` or `🔍 Review · <preset>`:
  - It launches in a new window of the Workspace session, never in an idle shell,
    with the same read-only restrictions added to that launch only. Codex gets
    `--sandbox read-only --ask-for-approval never`. Claude gets `--tools
    Read,Grep,Glob,Skill --strict-mcp-config --setting-sources user` and keeps the
    console's hooks settings.
    The run's `model` and `effort` are added too. Operator `adapters.<kind>.args`
    still apply, except the flags these replace or that would loosen them (for
    example `--sandbox`, `--model` or Codex's
    `--dangerously-bypass-approvals-and-sandbox`).
  - The prompt ends by asking for one JSON object as the final message. A prompt
    too long to paste is written to a private file under
    `/tmp/remote-agent-console-<uid>/review-runs/`, and the agent is asked to read
    it. That is why interactive runs are unavailable under the Docker host bridge.
  - The console reads the reply from the agent's own transcript (Codex's rollout,
    Claude's session JSONL). A reply that fails validation gets one correction
    prompt in the same conversation.
  - The pane closes when the run succeeds or is cancelled. It stays open when the
    agent asks a question (the run keeps waiting, and the operator answers in the
    pane), when the run times out, and when the reply fails validation twice. A
    pane left open behaves as an ordinary Agent from then on.
- **Ask reviewer** on a Finding in a guided review asks the Code review's own
  conversation a question, in that kind's mode (ADR 0013). Headless, it resumes the
  conversation (`claude -p --resume <id>`, `codex exec resume <id>` with
  `-c sandbox_mode="read-only"`). Interactive, it relaunches the conversation with the
  agent's own resume (`claude --resume <id>`, `codex resume <id>`) and the same
  read-only restrictions, in a pane labelled `💬 Ask · <preset>`. That pane is kept
  for follow-up questions and closes after 15 idle minutes, or when the tour is
  dismissed or regenerated. Threads are stored with the tour and cleared with it.
  - A question notifies as usual, but a finished run does not, because the
    tour's ready state covers it. A run never takes focus. The tour and review
    job polls name the run's Agent (`run: { agentId, needsInput }`) so the browser
    can open its pane.
  - The run's timeout counts from when the prompt is delivered.
  - A kind that is not configured or whose program is not executable reports its
    Review runs unavailable.
- `tour` names the agent, `model`, `effort` and `prompt` that narrate the tour.
  The agent defaults to `codex` when `adapters.codex` is configured, else
  `claude`; with neither the tour reports unavailable. Without a `prompt` the
  console uses its built-in narration guidance. The browser may pick another of
  the agent's effort levels for one tour.
- `presets` (≤20) are the Code review's **Review presets**: `{ id, label, agent,
  model?, effort?, prompt }`, with `id` 1–40 letters, digits, `_` or `-`, `label`
  ≤80 characters. With no presets, one built-in **Correctness** preset (bugs,
  regressions, edge cases and security, not style) runs on the tour's agent.
  `defaultPreset` defaults to the first preset.
- `effort` must be one of the agent's levels: Codex accepts `minimal`, `low`,
  `medium`, `high`, `xhigh` (passed as `-c model_reasoning_effort=…`); Claude
  accepts `low`, `medium`, `high`, `xhigh`, `max` (`--effort`). Without one the
  CLI's own default applies. `model` is passed as `-m` / `--model`.
- A `prompt` (≤8000 characters) says what to look for. The console always
  appends the change list, the output shape and the rules its parser enforces,
  so a custom prompt cannot break the result. A Claude run may invoke the
  operator's skills (user `~/.claude/skills` and the Worktree's project
  `.claude/skills`), so a prompt can name one ("follow the security-review
  skill"). Edit, Write, Bash and MCP stay off, so only a skill that reads works;
  one that runs a command or edits fails at that step.

A tour or preset naming an agent that is not configured under `adapters`, an
effort that agent does not accept, a duplicate preset id or an unknown
`defaultPreset` fails config validation. A Review run never modifies the
Worktree.

A Code review runs only with a tour, on the same Comparison: started beside a
new tour, or added to the current stored tour. Each Worktree has one Code
review job at a time; a newer one, a new tour or dismissing the tour replaces
it. A run times out after 15 minutes. Its Findings (≤100 anchored to hunk
lines, plus general ones) are stored beside the tours in
`<RAC_REVIEW_TOURS_FILE without .json>.code-reviews.json` (by default
`.data/review-tours.code-reviews.json`) and shown with the tour that has the
same branch and Comparison fingerprint.

## Projects

A **Project** is a git repository the console manages. Configure each one once
under `projects`; its **Worktrees** are discovered from `git worktree list` and
are never declared, so a checkout created in a terminal appears on the dashboard
within a tick — no config edit or restart.

A repository does not need to be configured to work in it. When an agent or
Console shell runs in an unconfigured git checkout (one started by hand in
tmux, for example), the console treats the repository as an **implicit
Project** and the checkout gets a tab as one of its Worktrees, with the Code
panel, review tour, conversations and branch flyout. An implicit Project has no
stack commands, preview or Project buttons, and is not listed in the launcher.
It lasts while a tmux session runs in one of its Worktrees or one of them is
pinned; its Main worktree starts unpinned. It cannot be a Schedule target and
is left out of branch cleanup. To give it commands or a preview,
add a `projects[]` entry with its `path` and no `id`: the derived id matches, so
its notes and pins carry over. A session already marked as a Scratch Place keeps
that mark. See ADR 0014.

```json
{
  "projects": [
    {
      "id": "example",
      "label": "Example",
      "defaultBranch": "main",
      "path": "/home/me/code/example",
      "worktreesDirectory": "../example-worktrees",
      "commands": { "setup": "pnpm install", "start": "docker compose up -d", "status": "test -n running" },
      "newTask": "detach && new {taskId}",
      "push": { "label": "Finish and PR", "prompt": "$finish" },
      "port": 3000,
      "hostname": "app.example.com"
    }
  ]
}
```

- `id` — `[A-Za-z0-9_-]{1,80}`, the key for Project-wide state (`agent` and
  `scratch` are reserved). Optional: when omitted, the id is derived from the
  repository (the Main worktree's folder name and a short hash), the same id the
  repository has as an implicit Project, so its notes and pins carry over. A
  Project with no `id` whose `path` is missing is skipped with a boot warning.
  `label` defaults to `id`, or to the folder name when `id` is omitted.
- `path` — **any checkout of the repository** (a Linked worktree or a bare
  repository included; a bare repository's path must end in `.git`). Its identity is the realpath of the common git
  directory, so two Projects pointing at the same repository are refused as
  duplicates. A `path` that is missing or not a git checkout at boot loads the
  Project as unavailable with a boot warning rather than stopping the server.
- `worktreesDirectory` — where the console will create new Worktrees; the
  default is a `../<basename>-worktrees` sibling of the Main worktree, and a
  relative path resolves against it. Absolute paths are allowed.
- `defaultBranch` — optional fallback branch for the branch flyout's **All PR**
  comparison, shared by the Code panel and commit list. The comparison uses the
  current branch's `branch.<name>.gh-merge-base` first, then the PR's base,
  the source branch recorded in Git's reflog, this configured branch, and finally
  `main`. Missing or unresolvable bases fall through in that order. Operational
  Git failures stop fallback to lower-priority branches. Remote refs and
  local-only branches are supported.
- `worktreeOrder` — optional checkout paths in display order, for example
  `[".", "../review", "../research"]`. Relative paths resolve against the
  configured Project `path`; symlinks resolve to the checkout's real path.
  Listed checkouts appear first in launch rows and tabs, independent of labels
  or branches. Missing paths are ignored. Unlisted checkouts retain the default
  Main-first, branch-name order, with detached checkouts last.
- `commands` (`start`/`stop`/`build`/`restart`/`migrate`/`status`/`setup`/`processes`) provides
  default stack commands; `newTask` and `push` are Project-wide. `newTask` adds a **New Task** action, uses
  `{taskId}` for an 8-character URL-safe random ID, and is enabled only when the
  Worktree is clean and fully pushed. `push` overrides the default
  **Commit/Push** action (which queues `review, commit, and push`).
  A `newTask` command can set `branch.<new-branch>.gh-merge-base` after creating
  the branch to keep its comparison and GitHub CLI pull-request target aligned;
  creating a branch with `--no-track` does not set that preference.
- `commands.setup` runs **once, when the console creates a Worktree**, in the new
  checkout and before any agent launches — the place to install dependencies or
  link secrets so a fresh checkout can build (for example `pnpm install`). It runs
  to completion; a non-zero exit reports a setup error and skips the agent launch
  (the Worktree still stands with its idle shell) rather than starting an agent
  into a half-prepared checkout. A successful run leaves nothing behind; a failed
  run keeps its combined output under `.data/stack-logs` (its path is logged) for
  inspection. Like the other `commands` it is operator-trust shell, so it is never
  surfaced to the browser.
- `commands.processes` declares one or more **Stack processes**: foreground
  commands that run until they are killed, such as
  `{ "api": "pnpm --filter api dev", "web": "pnpm --filter web dev" }`, for a
  stack with no daemon to hand off to. A process may instead be written
  `{ "command": "pnpm --filter api dev", "dependsOn": ["sync"] }`, naming the
  processes of the same map it needs started first; the string form is
  shorthand for `{ "command": … }`. Config validation refuses a `dependsOn`
  naming an undeclared process, the process itself, or a cycle. The stack
  menu's Start runs each in the background, dependencies first and otherwise
  in the order written, as a window named for the process in the
  Worktree's Workspace session (the tmux session holding its Agents and
  Terminals, created the way a launch creates one when there is none yet), with
  the same socket, login shell, host `PATH`, and Worktree root as the other
  `commands`; a process already running is left alone. The stack badge reads
  running, stopped, "`n` of `m` running", or exited (naming each process that
  exited, with its code) straight from those windows — no `status` command.
  Stop stops the processes in the reverse of that start order, dependants
  first: each is sent Ctrl+C, given up to
  about 10 seconds to exit, then its window is closed either way (a window that
  is the last in its session takes that session with it); Restart stops them
  all the same way, keeping their windows, and reruns each command in start
  order in its own pane, so a Terminal open on it stays attached. A step that
  fails ends the Start, Stop or Restart there and reports it failed; processes already
  started keep running. The stack menu lists the processes as rows, in the
  order written, each with its state; with several, clicking a row expands it
  (one at a time) to its notices, its own Start, Stop and Restart, what it
  needs and what needs it here, and what it uses elsewhere (below), and a lone
  process's row shows already expanded. A process's own actions act on it
  alone and leave the rest
  running, except that Start (and a Restart's rerun) first starts every process
  it transitively depends on that is not already running; a running dependency
  is left alone, and stopping a process leaves its dependants running (the MCP
  `run_stack_action` tool takes the same choice as an optional `process`).
  `dependsOn` orders starts only: nothing waits for a dependency to be ready, so
  a command that needs one to be listening checks for it itself. One action runs per
  Worktree at a time, whether it is on the whole stack or one process. Each
  process belongs to tmux, so it keeps running across a console restart and is found again by the tags on its window, and its pane
  scrolls back as far as that session's `history-limit`. A row's "Show
  output", and the menu's "Open Stack panel", open the **Stack panel**, a Panel
  beside the agent (and a ⋮ row on a phone) that lists the processes on its
  left and shows the selected one's actions, what it needs, what needs it and
  what it uses on its right, above that history, kept refreshing; while the
  process runs, its "Open as Terminal" opens its pane as a live Terminal panel, where
  dev-server hotkeys such as Vite's `r` work. Its header starts, stops and
  restarts the whole stack, and the browser remembers it open per Worktree.
  The pane is also in the Place's
  Terminal switcher, named for the process. A process's output is also
  written to `rac/processes/<name>.log` in the Worktree's own git directory
  (`.git/` for the Main worktree, `.git/worktrees/<id>/` for a Linked one), so
  an agent that reaches neither tmux nor the console reads it from its
  checkout: `cat "$(git rev-parse --git-path rac/processes/<name>.log)"`. The
  file is replaced with an empty one each time the process starts (a Start of
  a process already running leaves it alone), so it holds everything since
  then; it keeps the pane's raw bytes, terminal controls included, is never
  capped or rotated, is readable by the operator's user only, never shows in
  `git status`, and goes with a Linked worktree when that is removed. A
  symlink in its place is replaced, never written through. When the console
  cannot set the log up (git cannot name the git directory, or `rac/processes`
  cannot be made or is a symlink), the process still starts without it and the
  console logs why; a file the host cannot create goes unreported.
  A process can report **Process notices** to the console: every Start
  exports `RAC_PROCESS_NOTICES`, the host path of
  `rac/processes/<name>.notices.json` beside the log, after removing that
  file, and a Stop removes it too, so a notice lasts until the process next
  starts or stops. The process writes a JSON array to it:
  `[{ "level": "warning", "message": "static is not running", "worktree": "/code/static", "process": "static" }]`.
  `level` is `warning` (the default) or `info`; `message` is plain text of at
  most 500 characters; `worktree` (optional) is the absolute path of a
  checkout of any configured Project, and `process` (optional, needs
  `worktree`) a Stack process that checkout declares. The notices show in the
  process's part of the stack menu, and a `warning` puts a marker on the stack
  badge whose tooltip lists them. A notice naming a declared process hides
  while that process runs and shows again when it stops or exits. A notice
  naming a checkout offers **Open**, which switches to that Worktree (in a
  new tab if it has none) with its stack menu open, and one naming a declared
  process that is not running offers **Start**, which sends that Worktree's
  own Start for the process (starting its `dependsOn` too) while the current
  menu stays open. Only the
  operator's click starts it; the console never does on its own. The console
  rereads the file only when it changes; a file over 64 KB, not valid JSON,
  or not matching that shape is ignored whole and logged, and only the first
  20 notices are read. One-shot commands get no notices file. An agent in the
  checkout can write that file as well as the process can, so a notice is
  plain text the console shows, never markup, and is only as trustworthy as
  whatever can write the Worktree's git directory.
  A process can also report the processes it **uses** in other Worktrees:
  every Start exports `RAC_PROCESS_USES`, the host path of
  `rac/processes/<name>.uses.json`, after removing that file, but a Stop
  leaves it, so a stopped process still shows what it used last time. The
  process writes a JSON array to it:
  `[{ "worktree": "/code/static", "process": "static" }]`, where `worktree` is
  the absolute path (at most 4096 characters) of a checkout of any configured
  Project and `process` a Stack process that checkout declares, named as the
  config names one; the file is read, and refused, as the notices file is. Each one shows, labelled `<Project> / <Worktree>`, with its
  live state there, under its user's row and in an "Other worktrees" row of
  its own, which lists what uses each and counts those that are down, and the
  Stack panel lists them too, with each one's output read from its own
  Worktree. A used process counts as **down** only when it is not running and
  a process here that uses it is running or starting; then its user's row,
  the Other worktrees row and the stack badge warn. Start, Stop and Open on a
  used process act on its own Worktree (Open switches to it, with its stack
  menu open; a refused Start or Stop says why), and only on the operator's click: stopping a used process stops
  nothing here, and the console never starts or stops one on its own. One
  whose checkout the console does not know, or that its Worktree does not
  declare, shows by its path alone, with nothing to act on. A tool that
  reports uses has no need of "is not running" notices, which the down rule
  covers.
  "Show last command output" is the
  latest `build` or `migrate` run. Remove stops every running process before it
  removes the checkout, and its confirmation lists them. A process name is
  letters, digits, `_` and `-`, and the map holds up to 20 processes. The
  processes derive the `start`, `stop`, and `restart` actions, so `processes`
  cannot sit beside `start`, `stop`, `restart`, or `status`; `build`,
  `migrate`, and `setup` stay available beside them. There is no separate
  working-directory setting: to run from a subdirectory, write
  `{ "dev": "cd web && pnpm dev" }`. [Writing a stack helper](stack-helpers.md)
  sets out what these commands are given and what the console expects of them,
  for a program that runs a stack on the console's behalf.
- Preview configuration selects one of two mutually exclusive modes. `port` +
  `hostname` (both or neither) provide `https://<hostname>` proxied to
  `127.0.0.1:<port>`. Alternatively, `externalUrl` names an existing canonical
  HTTPS origin such as `https://app.example.com`; Remote Agents opens or embeds
  that origin directly and does not proxy it. Omit all three fields for no
  preview. Direct previews require the external site to permit framing; their
  mobile control changes viewport size only, without user-agent emulation.
  Proxied previews request fresh responses and send `Cache-Control: no-store`
  for pages, assets, API responses, redirects, and errors. This also
  applies when the proxied preview is opened in its own tab. It does not purge
  existing browser cache entries or change application service-worker caches;
  direct external previews retain the external site's cache policy.
- `worktreeOverrides` — optional runtime settings for individual discovered
  checkouts. Each entry's `path` resolves relative to the configured Project
  `path` (or may be absolute); symlinks resolve to the checkout's real path.
  Duplicate resolved selectors are rejected. Entries do not create or discover
  checkouts and do not change Project grouping, labels, or saved state.
  Omitted fields inherit the Project defaults. `commands` replaces the **entire**
  command set rather than merging actions, so UI-only worktrees do not inherit
  full-stack migration commands. Use `commands: {}` for no stack controls.
  With no preview fields, an override inherits the entire Project preview mode.
  Set `externalUrl` to an HTTPS origin to replace it with a direct preview, or
  set `hostname` and `port` to replace it with a proxied preview. Set
  `externalUrl` to `null`, or both `hostname` and `port` to `null`, to disable
  it. Direct and proxied fields cannot be mixed. Commands still run in the
  selected worktree's own directory.

### Application URLs in agent responses

When a workspace has a proxied preview (`hostname` and `port`), new agent
processes receive its tunnel origin as session/system instructions for application
links. Worktree overrides, including disablement, take precedence over Project
defaults; directory Projects also use their configured tunnel. Scratch and direct
`externalUrl` previews add no guidance. Paths, query strings, fragments, unrelated
external links, and local command/check addresses retain their own meaning.

This is startup context, not a footer added to each query. Submitted prompts,
attachments, queues, and prompt history are unchanged. Claude uses its additive
session hook settings; Pi uses an independent system-prompt section. Codex and
OMX use additive session-start and subagent-start hooks without replacing existing
operator instructions or OMX's instruction file.

Codex's native hook trust check still applies. On first use, review the RAC
**Session flags** hooks on the **Hooks need review** screen and trust them only
if approved. Continuing without trusting, or disabling hooks, leaves that guidance
inactive. RAC never prewrites trust state or enables a security bypass. Hook
definitions remain stable when a workspace's tunnel URL changes. Explicit
event-array CLI hook overrides are extended; opaque parent/quoted hook overrides
are refused rather than silently replacing operator hooks. See the
[Codex hooks documentation](https://developers.openai.com/codex/hooks).

Already-running and reattached agents retain their current startup context. A
new launch or process-backed resume/restart loads the latest tunnel settings.
No live agent is automatically restarted, and
previous responses are not rewritten. The console's own public origin is never
substituted for an unrelated workspace application.

### Temporary previews

Agents can share short-lived static pages and downloads without exposing a host
port or changing the Cloudflare Tunnel. Start the temporary server on loopback,
then register its port from the Remote Agents checkout:

```bash
python3 -m http.server 8899 --bind 127.0.0.1 --directory /tmp/result
pnpm preview:share 8899 --ttl 4h
```

The helper verifies that the loopback listener is live, writes a private
registration under `<RAC_TEMP_PREVIEWS_DIR ?? .data/temp-previews>`, and prints
an expiring URL under the configured `publicOrigin`. The viewer must already be
signed in to Remote Agents. Preview content receives a sandboxed browser origin,
and RAC session cookies, authorization headers, CSRF tokens, and upstream
cookies are not exposed to the temporary server.

Temporary previews are path-prefixed. Use relative links and asset URLs in
generated HTML. They are intended for static review artifacts and downloads,
not development servers that require root-relative assets or WebSockets. The
default lifetime is four hours; `--ttl` accepts minutes, hours, or days up to
seven days, such as `30m`, `4h`, or `1d`.

For example, add these entries to a Project to give a sibling checkout an
independent UI stack, run another as a foreground dev server, and keep a
research checkout stack-free:

```json
{
  "worktreeOverrides": [
    {
      "path": "../example-feature",
      "hostname": "feature.example.com",
      "port": 4000,
      "commands": {
        "start": "docker compose up -d ui",
        "stop": "docker compose stop ui",
        "status": "test -n \"$(docker compose ps --status running --services ui)\""
      }
    },
    { "path": "../example-web", "commands": { "processes": { "dev": "cd web && pnpm dev" } } },
    { "path": "../example-research", "hostname": null, "port": null, "commands": {} }
  ]
}
```

The `../example-web` entry swaps the Project's commands for a Stack process run
from the checkout's `web` subdirectory — replacing `commands` replaces
`processes` too.

The legacy `worktrees[]` migration preserves differing stack settings in these
overrides. Already-migrated installations can restore them from the saved
`.pre-projects.bak` configuration without rerunning the data migration. Keep
installation-specific hostnames and commands in the ignored local configuration.

The console launches an agent in a Worktree by Adapter kind (see
[Adapters](#adapters)); a Project never names a program. Every `git worktree
list` checkout appears automatically: the Main worktree is git's first entry, a
bare entry is never a Worktree, a Stale (git-prunable) checkout is hidden, a
git-locked one is flagged, and a detached HEAD is labelled by its short SHA.
Use **Rename worktree** from a launch row or agent menu to replace that generated
Project/branch label with a stable operator name such as `Dave`. The alias is
stored in `.data/worktrees.json` under the console's own checkout
(`RAC_SERVER_CHECKOUT`, `/workspace` in Docker), follows the worktree path across
launches, and does not rename the branch or directory. Set `RAC_WORKTREES_FILE`
to keep using an existing file stored elsewhere. **Use branch name** clears the
alias and restores the generated label.

### Creating Worktrees

The `+` launcher lists one section per Project. Each header carries a **New worktree…** control that opens a dialog with three sources:

- **New branch** — a branch name plus a base picked from the Project's branches, pre-selected to its default branch (`origin/HEAD` when the remote publishes one, else the checkout's current branch). A branch another Worktree already holds is still offered here — the default branch usually is one. The console creates the branch with `git worktree add --no-track -b <name> <path> <base>`.
- **Existing branch** — the same picker over the branches that can still be checked out: local branches checked out nowhere plus remote-only branches (marked); git creates the tracking branch for the latter.
- **Pull request** — the Project's open pull requests, yours first and others' folded below, shown when the Project has a GitHub origin. A pull request a Worktree already holds offers only a link to that Worktree. The dialog sends only the number; the server resolves the pull request from its own list, fetches its head into a pinned ref, and refuses it if the head changed on GitHub since it was listed (reopen the dialog and try again).

The git flyout's **PRs** and **Branches** rows also carry a **New worktree** action beside **Checkout**. It opens the same dialog with that pull request or branch preselected, and works while the current Worktree has uncommitted changes, when **Checkout** is disabled. It is offered wherever the launcher offers **New worktree…**.

A branch's checkout is created under the Project's `worktreesDirectory` at a leaf named for the branch (`/` flattened to `-`); you never type a path. A pull request's checkout is always named `pr-<number>`, and its label reads `<Project> · pr-<number>` whatever branch it holds. A pull request whose head branch lives on origin is checked out on that branch, tracking `origin/<branch>`. A fork pull request's head lives in another repository, so it is checked out on a console-owned branch, `rac/pr/<number>/<first 12 of its head SHA>`, with no upstream. A pull request counts as held by its `pr-<number>` Worktree and, for a fork, by any checkout of an earlier `rac/pr/<number>/…` head.

The console pins the new Worktree so it keeps its tab, runs the Project's [`commands.setup`](#projects) (when configured) to prepare the checkout, then opens what you chose under **Open** (the dialog remembers the last choice per Project):

- **Agent** (the default) — an idle shell plus the Project's last-used kind.
- **Review** — no shell or agent; the Worktree's tab opens with the guided review start sheet.
- **Terminal** — the idle shell only.
- **Nothing** — no shell or agent; the pin keeps its tab.

Setup runs in every mode, to completion, before anything opens, and gates the agent: the dialog shows that it is preparing the Worktree while it runs, and a setup failure under Agent leaves the Worktree with its idle shell but launches no agent. The Worktree is created even if setup or the launch fails; the error is reported and the tab stands. Refusals (an existing branch name, an unresolvable base, a branch already checked out elsewhere, a pull request that is held, closed, or changed, or a target path that exists) are reported before git creates the checkout.

**Fork pull requests run no setup and no agent.** Their code comes from outside the repository, so a Worktree created from one opens only **Terminal** or **Nothing**, and setup never runs in it. The dialog marks fork pull requests **Fork** (as the git flyout does), disables Agent and Review when one is selected, and falls back to Terminal; the server enforces this itself from the resolved pull request and refuses an Agent request with a 409. Review stays disabled too, since a review's run reads the fork's code with an agent. Checking a fork pull request out into the current Worktree from the git flyout is not affected: an Agent already running there keeps running, now in the fork's code.

### Removing Worktrees

**Remove** appears on an idle Worktree's power menu and beside its launcher row.
It is hidden on the Main worktree and disabled on a git-locked one. It is refused
(a clear message, never a forced removal) while an Agent or a stack command runs
in that Worktree. The dialog shows fresh facts read at that moment — the number
of uncommitted changes, whether the branch is pushed and merged, and how far it
is ahead of or behind its upstream:

- A tree with uncommitted changes can only be removed after you tick **Discard
  uncommitted changes**; git is then run with `--force` (never `-f -f`). An
  unpushed branch is only a warning, never a block.
- **Also delete branch `<name>`** is off by default and absent on a detached
  HEAD. When the branch is neither pushed nor merged the dialog warns that
  deleting it discards its commits for good, but the tick stays yours to make.
  It force-deletes the branch after the checkout is removed; if that delete
  fails, the removal still stands and the failure is reported.

A Worktree whose pull request has merged or closed shows a **PR merged · Remove** or **PR closed · Remove** chip on its launcher row, from the console's GitHub data (read again when it is over a minute old). It only opens the Remove dialog above, with all its safeguards. The checkout's branch must still be checked out there and sit at the pull request's final head, or behind it (as when the author pushed more commits after the Worktree was created); a lookup failure offers nothing. For a fork pull request's `rac/pr/<number>/…` branch, the Remove dialog counts commits the fetched `refs/rac/pull/<number>` contains as pushed, since GitHub holds them.

Removing a Worktree kills its idle shell, removes the checkout, and deletes its
console records (pin, last-used kind, review tour). It never
touches the Project-scoped notes and console-named conversations its siblings
share.

The active agent's **More → Branches** list also offers **Delete**. Its confirm
reloads the same safety facts before deletion: a checked-out branch is blocked
(and reports any uncommitted changes), while a branch that is neither pushed nor
merged requires **Delete unpushed work**. The hourly Cleanup list includes inactive
local branches whose PRs were merged or closed without merging. It also recognizes
Git ancestry, squash/rebase merges, and PRs targeting release branches. Closed,
unmerged PR branches are labeled separately with a warning and start unchecked;
select one explicitly to discard its unmerged work. Unchecked items are dismissed.
PR-based cleanup requires the local tip to exactly match the merged or closed PR's
head and no open PR for that same repository and branch. New local commits,
checked-out branches, and the default branch remain protected. Cleanup rechecks
GitHub evidence and local branch state before deleting; lookup failures never
authorize deletion, and a merged selection cannot silently become permission to
discard closed, unmerged work. GitHub authentication uses the same token as PR
discovery. Closed PR evidence alone never counts as merged in the manual
branch-deletion dialog.

The hourly watcher adds hidden live agent panes, including orphaned OMX workers,
to **More → Cleanup** after more than 24 hours of observed inactivity. It does
not close them automatically. Select a task and click **Cleanup** to close it;
RAC rechecks visibility, activity, process identity, and pending input before
closing the pane. The observation clock restarts when RAC restarts. Older tmux
versions use window-wide activity, so output from another pane in the window
also postpones the suggestion.

### Pruning stale Worktrees

A checkout whose directory is gone (git calls it *prunable*) is hidden rather
than shown, and a console record left behind by a checkout git no longer lists is
kept, never deleted on its own. When either exists, the Project header shows
**N stale · Prune**. Prune is explicit and per Project: it runs `git worktree
prune` and deletes the orphaned console records, listing every stale path in the
confirm first. Under the Docker bridge a host checkout the container does not
mount can *look* stale from inside the container — the confirm warns you, so
prune only what you know is truly gone.

### Shared conversations and notes

Console-named conversations and sticky notes belong to the
**Project** and are shared automatically across all of its Worktrees, so related
checkouts see the same named Conversations and use the same notes with no
configuration. Queued prompts and prompt history belong to the agent they were
sent to; when an agent exits, its queued prompts are saved as notes. Scratch
agents derive their own persistence group from the scratch workspace, so scratch
agents opened in the same directory share entries across restarts; resuming a
Conversation requires a configured Project (scratch agents can name and list
their Conversations but cannot resume them).

Open a note's **More note actions** menu and enable **Show in all workspaces**
to make that same note available across Projects and Scratch. Edits, attachments,
and deletion affect the original note everywhere; sharing does not copy the note
or change its Schedule's target. Turn the option off to keep the note only in its
original Project or Scratch group. Doing so from another Workspace closes it
there after saving any draft. Shared notes, including empty ones, are retained
when closed.

Use the lock button beside **Delete** in a note's header to protect it from
deletion. Its icon is open when unlocked and closed when locked.
Locked notes hide the header's delete button and show a disabled lock
in place of Delete in the sticky flyout. Open the note and unlock it before
deleting it. Locking does not prevent editing, renaming, attachments, or running
the note; even an empty locked note is retained when closed. Protection is saved
with the note and enforced by the server.

**Settings → Notes** can auto-delete unlocked notes after you send them,
queue them, or choose **Launch and run**. This server-wide setting is off by
default. The note is removed only after the prompt is sent or accepted into the
queue, and **Undo** restores it without cancelling the prompt. Lock a note to keep
it, including a shared note you want to keep available in every workspace.
Scheduled runs do not auto-delete notes.

Notes have no attachment-count limit; attachments may total 25 MB per note. Use
the paperclip beside **Send** (also beside existing attachments), drop files onto a note, or
paste an image into it. Click a filename to preview text or a PNG, JPEG, GIF, or
WebP image. Text previews show the first 256 KB; image previews support files up
to 5 MB. Other binary files remain attached but cannot be previewed. Files are saved
independently of text autosave and remain attached when the note is sent,
queued, launched, or run on a schedule. Notes containing only attachments are
kept when closed. Ctrl/Cmd+S in the prompt composer saves both its text and files
as one note; queued prompts saved as notes also retain their files. The notes
store allows 100 MB of attachment data across all projects and scratch groups.
Notes and queued prompts each also have a 200 MB serialized attachment budget,
including filenames and encoded file data.

Saved prompts have been retired in favour of Notes. On the first boot after
upgrading, any saved prompts are carried into Notes automatically and the source
file is renamed to a `*.migrated-to-notes.bak` sibling, so a second boot does
nothing; anything that could not be carried over is named in the boot log.
New migrations preserve valid attachments. Earlier migrations kept only their
filenames in note text; those backups remain untouched and are not replayed
automatically into notes that may since have been edited or deleted.

### Migrating project Push buttons

The first boot with a `projects[]` configuration adds root `buttons` defaults
and converts legacy `projects[].push` actions without changing their prompt
bytes. This stage rewrites only the application config and creates a private
`*.pre-buttons.bak` sibling. Existing backups are never overwritten; retain a
fresh private pre-update copy for rollback.

The updater accepts this known migration only when its boot evidence binds the
exact original and migrated config hashes and the live file still matches.
Concurrent config edits are refused. A crash after config replacement but before
boot evidence is published requires manual recovery. To roll back to an older
version, restore both compatible code and the fresh pre-update config before
restarting; older versions reject root `buttons`.

### Migrating from `worktrees[]`

Upgrading from a `worktrees[]` configuration is automatic: **start the console
once.** On the first boot it detects the legacy shape (a `worktrees` array, or a
`command`/`newAgentCommand`/`launch`/`resumeCommand` key) and, in one eager pass
driven by the config, rewrites the config to `projects[]` + `adapters.codex` and
re-keys every `.data` store to the Projects model (notes by Project; saved
prompts, queued prompts, history, review tours, pins and labels by Worktree). A
legacy `bookmarks.json` is retired on first boot instead of re-keyed — its
entries are logged once and the file set aside as `.retired` — because
Conversations replace bookmarks (ADR 0007). Distinct legacy `worktrees[]` labels
are preserved as Worktree aliases when several entries collapse into one Project.
Each rewritten file — the config included — gets a sibling `*.pre-projects.bak`
holding the original, so the change is revertable; an existing backup is never
overwritten. The boot log prints one report of what changed. A config already in
the new shape runs nothing and reads no data file, so the migration is a
one-time event.

Preview the plan before you restart with the dry run, which writes nothing:

```sh
pnpm config:check "$RAC_CONFIG"        # prints the migration plan for a legacy file
```

If the config lives somewhere the server cannot write at boot — a read-only
systemd or Docker deployment — run the migration once yourself, as a user who can
write it, then restart:

```sh
pnpm config:migrate "$RAC_CONFIG"      # migrates in place without booting
```

The migration **refuses to boot** with every problem listed and nothing written
when anything is ambiguous or unwritable — a bare program name that resolves to a
shell alias or is not on `PATH`, worktree entries that disagree on the launch
binary, a `launch` template placeholder, both `worktrees` and `projects` present,
a corrupt `.data` file, or a target the server cannot write. Fix an unwritable
target by mounting it read-write under Docker, by moving the config somewhere
writable and pointing `RAC_CONFIG` at it, or by running `pnpm config:migrate` as
above. To undo a
migration, restore each `*.pre-projects.bak` over its file and restart.

The default server listener is `127.0.0.1:8787`; `/healthz` is loopback-only and reveals only `{ "ok": true }`. Do not put passwords, prompts, session cookies, CSRF tokens, or WebSocket tickets in configuration or logs.

## Browser capabilities

### Managed preview permissions

Proxied Project previews opened in the console's Browser panel can request
location and foreground notifications through RAC. The preview must ask through
its usual `navigator.geolocation` or `Notification` APIs; RAC displays a consent
request identifying the preview origin before using the console's browser
permission. An existing browser grant to RAC does not automatically approve a
preview. The choices are **Allow once**, **allow always**, and **deny**.
Allow once covers only the current request. Allow always remembers approval for
that exact project origin and capability across reloads and future visits in
this RAC browser profile. Location and notification approvals are separate;
other origins do not inherit them. An ungranted choice may leave an inert
ordering token in browser storage; that token alone is neither approval nor
persistent denial. Browser storage must be available to save approval; a failed
save allows only the current request and displays an error.
If older approval cannot be cleared or verified, RAC stops the operation and
asks you to clear RAC site data instead.

Locations are returned only to the requesting preview. Notifications belong to
RAC's origin and identify the preview that requested them. Loading another
document, reloading, closing the Browser panel, or leaving the managed origin
stops active watches and attempts to close owned notifications, but remembered
approvals remain. **Reset preview permissions** in the Browser panel clears both
saved capabilities for that project origin, stops that panel's active resources,
and reloads its preview after confirmation because unsaved preview changes may
be lost. Choosing Allow once also clears any older remembered
approval for that capability. Deny blocks the capability for the current document
and clears older remembered approval. Later choices and resets supersede pending
native notification permission answers, including answers in other RAC tabs.
Superseded notification requests cannot gain permission or display a notification.
Reset and deny do not change RAC's native browser permissions.
The parent accepts requests only from that Browser panel's frame and configured
project origin. Only the direct managed frame opts into the permission shim;
nested project frames and ordinary non-RAC embeddings keep their native APIs.
The managed frame name is a compatibility marker, not permission authority.
Project code that changes `window.name` disables forwarding on later documents.

Direct external previews and sandboxed temporary previews do not receive this
bridge. Opening a preview in its own tab continues to use its native browser
permissions. The bridge does not share service-worker registrations, push
subscriptions, or background notification permissions with project apps, and it
does not change their native `navigator.permissions` results. Browser and device
support still apply; use HTTPS for remote access.

Notification forwarding supports bounded titles, bodies, tags, `silent`, and
`requireInteraction` options. Icons, actions, and app-controlled notification
data are not forwarded. A cancelled or timed-out broker request is an operation
error, not a permission decision.
When a mobile browser requires RAC's existing service worker to display a
notification, clicking it opens RAC instead of forwarding a click event to the
preview. Dismissed notices are reconciled on later notification requests.
Closing worker-backed notifications during revocation is best-effort: browser
API failures can leave a notification visible until it is dismissed.

The injected APIs provide compatibility forwarding, not a sandbox for a
project's own browser permissions. Project-controlled CSP or immutable browser
APIs can prevent forwarding; native permissions previously granted directly to
the project remain separate from RAC's grants. A saved notification approval
cannot override a revoked native notification permission: RAC asks for consent again
and requests native permission only from an explicit click. The child facade's
`Notification.permission` is restored asynchronously during its handshake and
may initially be `default` in the first project script task. Remembered approval
follows the origin if different project content later uses the same origin.

### Console alerts

The server generates alerts and delivers them through the one server-wide channel
selected in **Settings → Notifications**. Choose **Browser push** or connect
**Join** directly with an account API key and explicit device IDs. The Join
notification group controls how alerts are displayed. Save changes and restart
RAC to apply the new channel or connection. **Send test notification** exercises
the channel currently active on the server. An installation with retired Apprise
settings shows **Disabled** until you save a supported channel and restart.
[Notification delivery](notifications.md) covers enrollment, upgrading receiving
browsers, retained notification history, Join artwork, click targets, and the
limits of best-effort Join dismissal.

With browser push selected, the console can be installed as a browser app. Select
**Enable alerts** to grant notification access; mobile browsers require that
permission request to come from a tap. Alerts cover agent questions and completed prompts,
completed guided reviews, cleanup targets, configured agent updates, and
Remote Agent Console commits waiting on `origin/main`. Agent-update alerts open
the launcher; console-update alerts open the reviewed update screen. Voice input is
shown only in browsers that implement the Web Speech API; microphone access is
restricted by the console's permissions policy and is never required to use
the prompt field.

Server alerts, including agent and RAC update availability, do not require an open
console page. Browser push needs enrollment in each receiving browser, while
Join sends to the individual device IDs saved in Settings. For iOS, install the
console to the Home Screen and use iOS 16.4 or later before enabling alerts.

With browser push selected, RAC generates its Web Push (VAPID) signing keys at
startup or enrollment. Join uses the configured Join API key.
The private key is stored with owner-only permissions in `push-vapid.json`,
next to `RAC_PUSH_SUBSCRIPTIONS_FILE` (by default `.data/push-subscriptions.json`).
Compose keeps both files in the mounted checkout's `.data` directory so restarts
and image rebuilds retain the same identity. Back up both files together; losing
the signing keys requires recreating browser push subscriptions. No external key
generator or account is required, and these keys are not configurable in Settings.
An existing complete `RAC_VAPID_PUBLIC_KEY` / `RAC_VAPID_PRIVATE_KEY` pair is
imported once to preserve subscriptions; after that the stored identity wins.
An invalid stored identity or incomplete legacy pair disables push rather than
silently replacing keys. Fix the stored file or legacy pair and retry.

If a worktree has a GitHub `origin` remote and the host has GitHub CLI
credentials (or `RAC_GITHUB_TOKEN`), the console can show a link to its open
pull request. The console reads GitHub once a minute while a browser shows it,
and not at all while every browser is hidden; a pull request status asked for
by an Agent, the cleanup scan and the launcher read just what they need when
the data is over a minute old. The
GitHub button's badge counts the pull requests holding something you have not
been shown yet on any device; what you have been shown is kept in
`.data/github-seen.json` under the console's checkout, the only GitHub data
the console writes to disk. The
same credentials let a guided review of an All PR tour post its notes and
comments to that pull request as your draft review (GitHub shows it as
Pending), which you then finish on GitHub; that needs a token allowed to write
pull request reviews, and the commented files must be committed and pushed.
See ADR 0011.

## Operational checks

Run `pnpm lint && pnpm typecheck && pnpm test && pnpm build`. On a disposable Linux host, start Codex in tmux and confirm it appears; start an ordinary shell/HUD pane and confirm it does not. Verify the configured active worktree is not duplicated, prompt Tab/newline/Ctrl+Enter behavior, and explicitly confirm the session-scoped terminal warning before using terminal access.

### First worktree conversation

In **Global settings → Agents**, **Resume conversation for first worktree
agent** defaults to On. Opening the first agent on a worktree resumes the latest
conversation if it is resumable, or starts fresh when none is available. OMX
starts fresh if the latest shared Codex conversation is not OMX-owned. Turn it Off to
always start a new conversation for that launch. Additional agents and task runs
start fresh; explicit resume and restart actions are unchanged. The setting
applies across worktrees on that RAC server after saving and restarting RAC.

The equivalent application configuration is:

```json
{ "agents": { "resumeFirstConversation": false } }
```
