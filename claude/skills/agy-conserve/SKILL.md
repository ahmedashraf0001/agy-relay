---
name: agy-conserve
description: >-
  Token-conservation workflow for Claude Code: offload heavy file reading, codebase exploration,
  scaffolding, boilerplate, bulk edits, tests, and browser/UI work to Antigravity (`agy`) via the
  `agy-relay` MCP server, enforce terse machine-density responses from subagents so neither side
  burns tokens on human prose, and track live subagent work on the relay dashboard. Use whenever
  working on a coding/research session in Claude Code to preserve Claude token budget.
---

# Claude Code Token Conservation via `agy-relay`

Claude tokens are the scarce budget; Antigravity (`agy`) runs on its own subscription. Keep Claude focused on **planning, architecture, judgment, and final git commits** while pushing reading, searching, typing, and test iteration into `agy-relay` subagents.

## 1. Golden Rules for Saving Claude Tokens

1. **Never read big files into Claude just to summarize or edit them.**
   Pass `targetFiles` and `cwd` to `agy_dispatch` and let Antigravity read them in its own context window.
2. **Keep subagent output strictly machine-terse (never human essays).**
   - `agy_dispatch` defaults to `responseStyle: "terse"` and `compact: true`. Keep both enabled so `agy` burns minimal output tokens (target <= 250 tokens: `DONE:`, `GATES:`, `RISKS:`) and returns a token-lean MCP payload to Claude.
   - For pure structured handoffs (diffs, file inventories, lint audits), pass `responseStyle: "json"` or an explicit `jsonSchema`.
   - Use `responseStyle: "human"` ONLY when the deliverable itself is human-facing documentation.
3. **Write shared facts ONCE to the Blackboard, not in every prompt.**
   Seed repo layout, conventions, and gate commands once via `agy_context_update` (`goal`, `architecture`, `conventions`, `pinFiles`). Every subsequent `agy_dispatch` automatically injects a budgeted projection — no re-pasting context!
4. **Always pass a short `label` (3-6 words)** on every `agy_dispatch` so the live Dashboard (`http://127.0.0.1:4788/`) clearly shows what each subagent is working on.
5. **Fan out independent tasks in parallel with `async: true`.**
   Launch 2-4 disjoint-file `agy_dispatch(..., { async: true })` jobs at once, then inspect compact results with `agy_run_status(runId)` (keep `verbose: false` unless debugging).
6. **Hard-blocking Orchestrator hook**: `~/.claude/settings.json` runs `<agy-relay>/bin/claude-hook.mjs`, which hard-blocks inline project edits, large reads (>=12 KB without `limit <= 120`), and >3 exploration calls/turn. Include `#inline` or `"do it yourself"` in a prompt to allow inline edits for one turn (or set `AGY_RELAY_HOOK_MODE=advisory|off`).

## 2. Model Selection & Orchestrator Mode Routing

**Default mindset: Orchestrator mode first.** Keep Claude Code in Orchestrator mode (planning, task decomposition, model/preset selection, diff review, final `git commit`). When a workstream spans multiple files, searches, and verification steps, prefer **`preset: "orchestrator"`** so Antigravity acts as a sub-orchestrator (fanning out its own reads/tools/subagents internally) and returns a single terse summary instead of multiple round-trips through Claude's context.

| Work Shape | Recommended Preset / Model | `agy_dispatch` Settings |
|---|---|---|
| **Multi-part feature / end-to-end sub-workstream (Recommended)** | **`orchestrator`** (`gemini-4-carbon`, `high`, `write`) | `preset: "orchestrator"`, `responseStyle: "terse"`, `compact: true` |
| Quick file lookup, grep, log scan, small summary | `quick` (`gemini-4-hydrogen`, `low`, `read-only`) | `preset: "quick"`, `mcps: "none"` |
| Multi-file exploration, architecture map, bug diagnosis | `scout` (`gemini-4-hydrogen`, `medium`, `read-only`) | `preset: "scout"`, `skills: "auto"`, `mcps: "none"` |
| Diff / PR / security review | `review` (`gemini-4-neon`, `medium`, `read-only`) | `preset: "review"`, `responseStyle: "terse"` or `"json"` |
| Single bounded implementation, refactor, test authoring | `implement` (`gemini-4-neon`, `medium`, `write`) | `preset: "implement"`, `mode: "write"`, `gates: [...]` |
| Frontend / UI / browser check / Figma | `ui-craft` (`gemini-4-neon`, `high`, `write`) | `preset: "ui-craft"`, `mcps: ["playwright"]` (or preset) |
| Deep single-thread engineering / hard debugging | `deep` (`gemini-4-carbon`, `high`, `write`) | `preset: "deep"`, `effort: "high"` |
| Architecture design / trade-off plan (no edits) | `architect` (`gemini-4-carbon`, `high`, `read-only`) | `preset: "architect"` |
| Judgment-heavy edit/review, or Gemini quota exhausted | `sonnet` (`claude-sonnet-5-5`, `medium`, `write`) | `preset: "sonnet"` |
| Hardest engineering when Carbon is not enough | `opus` (`claude-opus-5-5`, `high`, `write`) | `preset: "opus"` |
| Final architectural judgment, trade-offs, git commit | Keep in Claude (Orchestrator) | Inline (small reads + final gate verification + `git commit`) |

### Step-by-Step Relay Usage

1. **Seed shared context once**: call `agy_context_update` with `goal`, `architecture`, `conventions`, and `pinFiles` so you never repeat project context in future dispatches.
2. **Preview skills/MCPs if unsure**: call `agy_skills({ action: "match", task, targetFiles, cwd })` or `agy_mcps({ cwd })` before dispatching.
3. **Dispatch in Orchestrator mode**: call `agy_dispatch` with `preset: "orchestrator"` (or the smallest capable tier above), a short `label`, `targetFiles`, `doNotTouch`, `acceptance`, and `gates`. Keep `responseStyle: "terse"` and `compact: true`.
4. **Parallelize independent work**: launch disjoint-file tasks with `async: true`, monitor inside-work live at `http://127.0.0.1:4788/`, and fetch compact results with `agy_run_status(runId)`.
5. **Rework by conversation**: if gates fail or tweaks are needed, pass `conversationId` with a 2-3 line delta brief instead of re-explaining the whole task.

## 3. Token-Frugal Dispatch Pattern

```json
{
  "label": "Add pagination to orders API",
  "preset": "implement",
  "cwd": "/path/to/repo",
  "responseStyle": "terse",
  "compact": true,
  "maxResponseChars": 1800,
  "targetFiles": ["src/routes/orders.ts", "test/orders.test.ts"],
  "doNotTouch": ["src/db/schema.sql"],
  "acceptance": ["GET /orders supports ?limit&cursor", "Invalid cursor returns 400"],
  "gates": ["npm test"],
  "skills": { "mode": "auto", "maxSkills": 3, "tokenBudget": 3500, "injectionStyle": "auto" },
  "mcps": "none"
}
```

## 4. Keep Claude Clean When Reviewing Results

- Read only the compact `agy_dispatch` return (`status`, `tokens.estClaudeSaved`, `touchedFiles`, `response`).
- Do **not** call `agy_run_status(..., { verbose: true })` unless a run failed and you need raw stderr/artifacts.
- Point the user to the **Live Subagent Dashboard** returned in `dashboardUrl` (default `http://127.0.0.1:4788/`) whenever they want to watch every subagent's inside tool calls, active steps, MCP guard blocks, and live token savings visually.
- If rework is needed, pass `conversationId` from the prior run with a 2-3 line delta brief instead of starting from scratch.
