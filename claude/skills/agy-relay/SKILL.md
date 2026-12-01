---
name: agy-relay
description: >-
  Delegate work from Claude Code to Google Antigravity (agy) via the `agy-relay` MCP server with
  flexible model presets, reasoning effort (low..max), hybrid Claude skill injection, per-run MCP
  scoping, and a bidirectional structured shared context blackboard. Use whenever delegating
  research, review, UI craft, scaffolding, or implementation work to Antigravity through MCP tools.
---

# Antigravity Relay (`agy-relay` MCP)

Use the `agy-relay` MCP tools to treat Google Antigravity (`agy`) as a first-class configurable subagent while keeping shared architecture, decisions, and skills synchronized.

## 1. Choose a Preset (or override model/effort/mode)

Call `agy_presets` (`action: "list"`) or `agy_models` if unsure what is available. Built-in presets:

| Preset | Default Model Family | Effort | Mode | Best For |
|---|---|---|---|---|
| `quick` | `gemini-4-hydrogen` | `low` | `read-only` | Fast lookups, summaries, simple checks |
| `scout` (default) | `gemini-4-hydrogen` | `medium` | `read-only` | Codebase exploration, diagnosis, second opinions |
| `review` | `gemini-4-neon` | `medium` | `read-only` | Thorough diff review, bug & security audits |
| `implement` | `gemini-4-neon` | `medium` | `write` | Bounded features, scaffolding, refactors, tests |
| `ui-craft` | `gemini-4-neon` | `high` | `write` | Frontend/UI/animations (enables `playwright` & `figma` MCPs + UI skills) |
| `deep` | `gemini-4-carbon` | `high` | `write` | Complex multi-file engineering |
| `architect` | `gemini-4-carbon` | `high` | `read-only` | Deep design trade-offs & architectural planning |
| `orchestrator` *(recommended for multi-part work)* | `gemini-4-carbon` | `high` | `write` | Sub-orchestrator mode: coordinates multi-file workstreams & internal Antigravity subagents, returning one terse verified summary |
| `sonnet` | `claude-sonnet-5-5` | `medium` | `write` | Claude Sonnet via agy (separate quota from Gemini): judgment-heavy edits and reviews |
| `opus` | `claude-opus-5-5` | `high` | `write` | Claude Opus via agy (separate quota): hardest engineering and architecture |
nEvery Gemini preset lists its Claude-in-agy equivalent first in `fallbackChain` (Sonnet for hydrogen/neon presets, Opus for carbon presets), because Gemini quota is account-wide and Claude-in-agy has its own quota.

Safety rule: if neither `preset` nor `mode` is set, the relay defaults to `read-only`. Pass `mode: "write"` (or pick a write preset like `implement`, `ui-craft`, `deep`, `orchestrator`) only when edits are intended. Never ask Antigravity to `git commit` or `git push` — Claude Code verifies gates and commits.

> **Claude Code Hook Enforced**: `~/.claude/settings.json` runs `<agy-relay>/bin/claude-hook.mjs` on `UserPromptSubmit` and `PreToolUse` (`Read|Grep|Glob|Edit|Write|NotebookEdit`). It **hard-blocks** (`permissionDecision: "deny"`) inline project edits, large reads (>=12 KB without `limit <= 120`), and >3 exploration calls per turn so Claude stays in Orchestrator mode. Include `#inline` or `"do it yourself"` in a prompt to allow inline work for that turn, or set `AGY_RELAY_HOOK_MODE=advisory|off`.

## 2. Keep Structured Shared Context Current

Before dispatching multi-step work on a repo, seed or update the shared blackboard via `agy_context_update`:
- `goal`: current milestone objective
- `architecture`: key module boundaries / patterns
- `conventions`: exact test/lint/build commands and coding rules
- `addDecisions`: architectural decisions & rationale
- `pinFiles`: critical file paths (with optional `lines: "1-80"` and `note`)

Antigravity automatically receives a token-budgeted projection of this blackboard and can write back `decisions`, `findings`, and `pinnedFiles` during or at the end of its run. Inspect updates afterward with `agy_context_get`.

## 3. Control Skill Injection & MCP Scoping

- **Skills** (`skills` parameter):
  - Default `"auto"`: indexes `~/.claude/skills` + repo `.claude/skills` + `.agents/skills`, scores relevance against `task` + `targetFiles`, and injects top matches within `tokenBudget`.
  - Preview routing first with `agy_skills` (`action: "match"`, `task`, `targetFiles`, `cwd`).
  - Override explicitly: `skills: ["design-taste-frontend", "test-driven-development"]`, or `{ mode: "auto", include: [...], exclude: [...], tokenBudget: 6000, injectionStyle: "auto"|"full"|"summary" }`, or `"stage"` (mounts `.agents/skills/` natively), or `"none"`.
- **MCP Servers** (`mcps` parameter):
  - Inspect available servers across Antigravity, Claude Code, and workspace `.mcp.json` with `agy_mcps`.
  - Default per preset (`"none"` for most, `["playwright", "figma"]` for `ui-craft`). Disallowed global MCPs are **hard-blocked** per run by a staged Antigravity `PreToolUse` hook (no global config mutation; blocked attempts are audited in `blockedMcpCalls`).
  - Pass `mcps: ["playwright"]` or `{ mode: "allow", allow: ["playwright"], allowTools: { playwright: ["browser_navigate", "browser_snapshot"] } }` to scope servers and tools via the `relay_hub` bridge (which works in both `read-only` sandbox and `write` modes).

## 4. Dispatch, Token Conservation, Dashboard & Verification

1. **Conserve tokens by default**: `agy_dispatch` defaults to `responseStyle: "terse"` (machine-dense output so Antigravity does not burn tokens on human prose) and `compact: true` (lean MCP return payload with `tokens.estClaudeSaved` and `dashboardUrl`). Pass `responseStyle: "json"` for minified JSON-only output, or `"human"` only for human-facing docs. See the companion `agy-conserve` skill for full token-budget routing rules.
2. **Always include a short `label`** (3-6 words) so the live dashboard (`http://127.0.0.1:4788/` or the `dashboardUrl` field) shows each subagent's task and real-time inside tool steps clearly.
3. **Sync vs async dispatch**: call `agy_dispatch` directly for short tasks, or pass `async: true` for long/parallel runs -> poll `agy_run_status` (default compact; pass `verbose: true` only when debugging), list via `agy_run_list`, or abort via `agy_run_cancel`.
4. **Multi-turn rework**: pass `conversationId` from the prior run's result to send a focused delta brief in the same Antigravity session.
5. **Structured output**: pass `jsonSchema` to enforce a typed JSON contract in `structuredOutput`.
6. **Always verify**: inspect `touchedFiles`, check `readOnlyViolation` on read-only runs, and re-run project gates before landing changes.
