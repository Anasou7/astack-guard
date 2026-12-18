# claude-local-plugins (`astack-guard`)

Zero-dependency Node.js (`.mjs`) Claude Code plugin providing deterministic harness guardrails without modifying global `CLAUDE.md`, project repositories, or other plugins.

## Guards (v0.2.0)

| Guard | Hook Event | Behavior |
| :--- | :--- | :--- |
| **A. Anti-Amnesia** | `PreCompact` + `SessionStart` (`compact`) | Atomically saves a `session_id`-isolated local snapshot (git state + recent human prompts + edited files) before compaction and re-injects it after compaction alongside compact global invariants and repo `MISTAKES.md` (if present). |
| **B. Gated-Action Confirmation** | `PreToolUse` (`Bash\|PowerShell`) | Intercepts gated/destructive commands (`git merge`, `git push`, `git fetch` with `src:dst` refspec, `git rebase`, `git reset --hard`, `git clean -f`, `git branch -D`, `git checkout -- .`, `git restore .`, deploy/migration/destructive deletes) and returns `"permissionDecision": "ask"` for one-click approval. |
| **C. Verification-After-Edit** | `Stop` | Blocks handback once when code or script files were modified in the current turn with no test, build, syntax check, or script run after the last edit. Includes `stop_hook_active` loop protection and skips Q&A, plan-writing, and doc-only turns. |
| **D. Opt-In Protected Files** | `PreToolUse` (`Edit\|Write\|MultiEdit\|NotebookEdit`) | Dormant unless a repo contains `.claude/locked-files.txt`. Matches gitignore-style globs (plus self-protecting `.claude/locked-files.txt`) and returns `"permissionDecision": "ask"` for one-click approval on both main and subagent edits. |
| **E. Context Hygiene** | `PreToolUse` (`Read\|Bash\|PowerShell`) | Denies unbounded `Read` calls and unbounded `cat`/`Get-Content` calls on `> 500`-line text files, guiding Claude to use `offset`/`limit`, bounded pipes (`head`/`tail`/`grep`/`Select-Object`/`-TotalCount`), or a read-only subagent. Automatically exempts delegated subagents. |

### Opt-In Protected Files Example (`.claude/locked-files.txt`)

```gitignore
# Protect applied migrations and production config
migrations/**
!migrations/README.md
config/prod.json
*.lock
```

## Safety Properties

* **Nested-session isolation:** Snapshots are stored per session at `<CLAUDE_PLUGIN_DATA>/snapshots/snapshot-<session_id>.json` via atomic temp-file rename.
* **Council isolation:** All hooks exit silently when `COUNCIL_CHILD=1`.
* **Fail-open:** Unexpected errors log a single line to `stderr` and exit `0` with empty `stdout` so a hook can never freeze a session.
* **No shell spawning:** All `git` subprocess calls run via `execFileSync` with `shell: false`.

## Requirements

* Node.js 24+ (zero external dependencies)

## Running Tests

Use the quoted glob form on Node 24:

```powershell
node --test "guard/test/*.test.mjs"
```

## Installing & Enabling (Local Marketplace)

Register this directory as a local marketplace and install the plugin when ready:

```powershell
claude plugin marketplace add "C:\Users\itssi\claude-local-plugins"
claude plugin install astack-guard@local-guards
```

Toggle off/on later via `enabledPlugins["astack-guard@local-guards"]` in `~/.claude/settings.json`.
