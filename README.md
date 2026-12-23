# aStack-guard

<img width="1344" height="756" alt="astack guard" src="https://github.com/user-attachments/assets/2c6c7d20-bb58-4157-8e9e-118223312932" />

A lightweight, cross-platform **Claude Code** plugin that stops long coding sessions from feeling like the model got "dumber."

Built in plain Node.js (`.mjs`) with unit tests, fail-open safety defaults, and zero bloat.

Read the bottom of the

---

## Why It Feels Like the Model Got "Dumber"

Every time a frontier model drops, the same cycle plays out:

1. **New model comes out** → everyone starts fresh sessions on clean tasks. Context is tiny, signal-to-noise is high, and the model looks brilliant.
2. **You point it at a real project** → weeks of diffs, terminal dumps, stacked instruction files, and session compactions pile up.
3. **The model starts slipping** → it forgets rules you gave it earlier, merges or pushes code without asking, rewrites files you didn't ask it to touch, and hands back broken scripts it never tested.
4. **"They nerfed it"** → it genuinely *feels* noticeably worse than it did in week 1.
5. **Next model drops** → everyone resets their sessions, gets a clean slate again, and assumes the snap-back in sharpness was entirely new model weights.

In reality, models almost never stealth-downgrade mid-week. What degrades is the **signal-to-noise ratio inside the session** and **how the model handles three predictable transitions**:
- Before and after **compaction** (loses track of constraints and live repo state)
- Before an **irreversible action** (acts on an assumption instead of asking)
- At **turn end** (declares victory before running a check)

Once a context window gets noisy, the model's strong training defaults ("I know best") override your specific instructions. It stops acting like *your* teammate and starts freelancing.

---

## Why a Plugin Instead of Just Another Prompt?

**Prompts and skills are advisory; hooks are deterministic.**

If you write *"never merge without asking"* or *"always test after editing"* in `CLAUDE.md`, Claude follows it while the context is clean. Once a session is 200k tokens deep and has compacted a few times, even the best prompt gets buried and ignored.

`claude-guard` uses Claude Code's native hook system so these checks run **outside** the AI's context window—as fast, deterministic Node.js scripts that execute in milliseconds and still hold firm even deep into a messy session.

---

## Check your setup and tidy up your repos first, don't expect this plugin to do miracles on its own.

**Checking and fixing your setup** :

> **Tip:** Run this in a fresh Claude Code session (and try `/insights` too for Anthropic's built-in 30-day overview).

```text
Audit all of my local Claude Code session transcripts in ~/.claude/projects/ (including any subagents/ folders).

Strict constraint: Do NOT read raw .jsonl files directly into context. Instead, write a temporary Node.js or Python script to parse the transcripts and output a compact, aggregated summary (counts, top recurring patterns, and 2-3 short example snippets per pattern—no raw log dumps).

Have the script extract and group the data by project and recency (last 7 days vs. older) across four signals:
1. Compaction & context bloat: Which sessions compacted, how many times, and where huge file reads or tool outputs spiked token usage.
2. Tool failures & retry loops: Failed edits, repeated failing commands, or loops where Claude chased the wrong root cause.
3. User redirections & friction: Turns where I had to correct Claude, say "no / stop / revert / I didn't ask for that," or restate an earlier constraint.
4. Silent overrides & shortcuts: Edits outside the requested scope, untested code handed back, or risky commands run without asking.

Analyze the distilled output and give me a blunt, evidence-backed report split into:
- Global patterns (2+ projects): Habits that follow me across repos.
- Project-specific outliers (1 project): Issues isolated to a single codebase.

Within each, separate:
- Where Claude failed: Recurring model or harness failure modes, with session IDs and brief examples.
- Where I failed: Recurring habits in my own prompts or workflow (vague scope, letting sessions drag on too long, missing constraints, unclear acceptance criteria).

For every recurring pattern, recommend the right fix in one of three buckets:
1. Deterministic hook (enforce outside the context window—best for hard rules Claude keeps ignoring)
2. CLAUDE.md / rule tweak (only when a hook can't catch it)
3. Workflow / prompt habit change (something I need to change in how I work)

Delete the temporary parser script when finished. Do not modify any project files, CLAUDE.md, or settings—just give me the report.
```

## Tidy up your repos

> **Tip:** Run this in a fresh Claude Code session before installing or testing `claude-guard` on a noisy codebase.

```text
Clean up this repo: remove dead code, unused files, and unused dependencies. Nothing that changes behavior.

Rules:
- Work on a new branch off the current one; don't touch the original, and don't push or merge.
- Run the build and tests before starting and after each change; undo any change that breaks them.
- Commit unused files, dead code, and unused dependencies separately.
- Anything that only looks unused (loaded at runtime by name, entry points, public exports, referenced only from config) — list it, don't delete it.
- Ask before installing any detection tool.

End with a report of what was removed and how to undo it.
```

**My other skills targets one of the sneakiest sources of context rot in AI-assisted repos: stale markdown work-records. (old specs, plans, handoffs, audits, and leftover superpowers ledgers)** :

https://github.com/Anasou7/aStack-docs-cleanup

## How the 6 Gates Fix It (In Plain English)

### v0.1.0 — The Three Core Transition Guards

#### 1. The Memory Saver (`PreCompact` + `SessionStart[compact]`)
- **The problem:** When a long session gets compressed (compacted) to save space, Claude loses track of your branch, modified files, recent decisions, and repo gotchas—and immediately starts acting lost.
- **The fix:** Right before compaction runs, `claude-guard` quietly takes a local snapshot of your live git branch, dirty files, recent commits, and active task. The instant compaction finishes, it hands that snapshot—plus your core invariants and the repo's `MISTAKES.md` (if present)—right back to Claude.
- **Safe for concurrent work:** Every snapshot is keyed by `session_id`, so if you run a main chat plus nested task sessions at the same time, they never overwrite each other's state.

#### 2. The Git Safety Check (`PreToolUse` on `Bash|PowerShell`)
- **The problem:** On vague approvals like *"Go, start Task 1,"* Claude can silently run `git merge`, `git push`, `git rebase`, or destructive resets because it thinks it's being helpful.
- **The fix:** Whenever Claude tries to run a risky or irreversible git command (`git merge`, `git push`, `git fetch` with a `src:dst` refspec, `git rebase`, `git reset --hard`, `git clean -f`, `git branch -D`, `git checkout -- .`, `git restore .`), the plugin intercepts it and pops up a normal confirmation prompt (`permissionDecision: "ask"`).
- **Zero friction on normal work:** Everyday commands (`git add`, `git commit`, dry-runs, plain `git fetch`, package installs) pass straight through without bothering you. When you *do* want to merge or push, it's just one click to approve.

#### 3. The "Did You Actually Test That?" Check (`Stop`)
- **The problem:** Late in a session, Claude starts editing code or shell scripts and immediately handing them back without running a check—leaving you to debug broken code.
- **The fix:** Before letting Claude finish its turn, the plugin checks the session transcript. If code or script files were modified in the current turn and no test, build, or script run happened after the last edit, it blocks the handback and forces Claude to verify its work first.
- **Smart enough to stay quiet:** Includes a `stop_hook_active` loop guard (so it can never trap a session in an infinite retry loop) and skips Q&A turns, plan-writing, doc-only edits, and sub-agent/child workflows.

---

### v0.2.0 — Context Hygiene & Scope Locks

#### 4. The Context Firewall (`PreToolUse` on `Read` & `Bash|PowerShell`)
- **The problem:** Nothing rots a session faster than dumping massive files straight into the main chat window. Reading a single 500+ line file or running an unbounded `cat` / `Get-Content` burns thousands of tokens and dilutes Claude's attention for the rest of the session.
- **The fix:** If Claude tries to read a file over **500 lines** without specifying an `offset`/`limit` range, the hook blocks it and tells Claude to use targeted line ranges or delegate the read to a sub-agent. It also flags unbounded `cat` / `Get-Content` calls on large files so Claude can't just bypass the rule via the shell.
- **No infinite loops:** Sub-agents are explicitly exempted so delegated reads don't get blocked by the same rule, and small or ranged reads pass right through.

#### 5. The Opt-In Protected-Files Lock (`PreToolUse` on `Edit|Write`)
- **The problem:** Even when you ask for a tiny fix, models love to "helpfully" clean up or refactor adjacent files you didn't want touched.
- **The fix:** Strictly opt-in. If a repo has a `.claude/locked-files.txt` (supports globs like `migrations/**` and `#` comments), any attempt by Claude to edit a matching file triggers a one-click confirmation prompt (`permissionDecision: "ask"`).
- **Zero overhead when unused:** If a repo doesn't have `.claude/locked-files.txt`, this gate does nothing.

---

### Code Search Routing (optional)

#### 6. The Search Router (`PreToolUse` on `Grep|Bash|PowerShell|Agent` and Serena's tools)
- **The problem:** Broad code searches fill the main chat with matches it needs only once. And when a code-aware tool like [Serena](https://github.com/oraios/serena) is available, Claude still tends to reach for plain text search.
- **The fix, in the main chat:** The first three multi-file searches for each message pass. The fourth is blocked once, and Claude is told to hand the question to a Haiku `Explore` subagent that searches in its own context.
- **The fix, inside `Explore`:** The first text search for something that looks like a code symbol is blocked once and pointed to Serena's symbol lookup.
- **Never a dead end:** Each block fires once and then lets the same search through, so work continues if Serena is down. Single-file searches and output filters such as `npm test | grep fail` don't count.
- **Off until you set it up:** This gate does nothing unless `~/.claude/agents/Explore.md` exists and lists a `serena` server. Delete that file to turn it off.

**Setup**

1. Install Serena: `uv tool install -p 3.13 serena-agent==2.1.0`, then run `serena init`.
2. **Don't skip this one.** In `~/.serena/serena_config.yml`, limit Serena to its lookup tools. The `tools:` line in `Explore.md` does not do this by itself: without the setting, the subagent also gets Serena's editing tools.
   ```yaml
   fixed_tools: [find_symbol, find_referencing_symbols, find_declaration, find_implementations, get_symbols_overview]
   ```
3. Copy `guard/setup/Explore.md` to `~/.claude/agents/Explore.md`. It replaces Claude Code's built-in `Explore` agent.
4. Start a new chat.

**Known limits:** Serena covers only a project's main language unless you enable others. In JavaScript and TypeScript projects without a `tsconfig.json` or `jsconfig.json`, its caller search can come back empty with no error. `Explore.md` tells the agent to confirm empty results with a text search.

Blocks, hand-offs and Serena calls are logged to `search-routing/log.jsonl` in the plugin's data folder, without search text or file paths.

---

## Design Principles

- **Cross-platform Node.js (`.mjs`):** No fragile bash/PowerShell scripts that break on Windows.
- **Fail-open by default:** If a hook ever hits an unexpected error, it lets you keep working instead of locking up your session.
- **Strictly additive:** Never modifies your project files, global `CLAUDE.md`, or other plugins.
- **Tested before enabling:** Ships with unit tests for every gate (`node --test`).
- **One-toggle rollback:** Disable anytime with a single line in `enabledPlugins` inside `settings.json`.

---

## What This Doesn't Fix

To be honest about the ceiling:
- **Provider-side inference tweaks:** If a lab changes quantization, speculative decoding, or load-balancing under peak traffic, no local plugin can change that.
- **Startup prompt bloat:** If you have dozens of unused skill packs loaded globally in projects that don't need them, pruning or scoping those per-project is a separate, quick win outside this plugin.

Everything else—the amnesia, the freelancing, the untested handbacks, the huge file dumps, and the uninvited refactors—is a harness problem, and `claude-guard` handles it at the door.

---

## Installation

1. Clone this repository into your local Claude plugins directory (e.g., `~/claude-local-plugins/` or `C:\Users\<you>\claude-local-plugins\`).
2. Run the unit tests to confirm everything passes on your machine:
   ```bash
   node --test
   ```
3. Register and enable `claude-guard` in your Claude Code `settings.json` under `enabledPlugins`.

---

## Configuration

`claude-guard` works out of the box with sensible defaults. You can optionally customize:
- **Global invariants** re-injected after compaction
- **Extra repo files** to re-inject if present (defaults to `MISTAKES.md`)
- **Protected files** per repo via `.claude/locked-files.txt` (v0.2.0+)
- **Child-process bypasses** so it stays out of the way of other plugins' sub-agent workflows

---

## Versioning

Follows [Semantic Versioning](https://semver.org/) (starting at `v0.1.0`). As Claude Code's harness and hook APIs evolve, updates are tagged per version so you can always roll back cleanly.

## License

MIT
