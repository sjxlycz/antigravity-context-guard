---
name: context-guard
description: >-
  Monitor Google Antigravity conversation context usage across all local sessions,
  advise when to run /compact vs. start a new conversation, adjust context thresholds,
  and generate concise handoff summaries for migrating cleanly into a fresh chat.
---

# Context Guard Skill

Use this skill when the user asks about session context window occupancy, token usage, cache hit efficiency, which conversations need `/compact` or a fresh chat, or how to configure Context Guard thresholds.

## Available MCP Tools

1. **`context_guard_status`**
   - Lists all local Antigravity sessions with live context occupancy (`contextTokens / contextLimit`), native model window ratio, cache hit %, compaction count, and action level (`ok`, `watch`, `compact`, `new_chat`).
   - Pass `alertsOnly: true` when the user asks which sessions need action right now.
   - Pass `sortBy: "usage"` to rank the heaviest sessions first.

2. **`context_guard_session`**
   - Deep-dive breakdown for a specific `conversationId` (or the current conversation when omitted): token growth curve, peak single-step jump, average tokens per call, estimated calls remaining before threshold, and tailored advice.

3. **`context_guard_config`**
   - Reads or updates policy settings persisted in `~/.antigravity-context-guard/config.json`:
     - `enabled` (boolean): master switch
     - `budgetCap` (number): effective working ceiling in tokens (`256000` default; `0` = native model window)
     - `compactPct` (number): `/compact` reminder percentage (default `65`)
     - `newChatPct` (number): new-chat reminder percentage (default `85`)
     - `maxCompactions` (number): recommend a fresh chat after this many compactions (default `2`)
     - `chatNotice` (boolean): zero-token inline Markdown reminder via `PreInvocation`
     - `maskTitles` (boolean): privacy mode hiding prompt snippets

## Recommended Decision Guidelines

- **Recommend `/compact`** when the user is staying on the same task, context crossed `compactPct`, and `compactionCount < maxCompactions`.
- **Recommend starting a new conversation** when:
  - context crossed `newChatPct`, OR
  - the conversation was already compacted `>= maxCompactions` times and context is rising again (repeated compaction degrades fidelity), OR
  - the user is switching to a different task or module.
- When recommending a new conversation, offer a concise Markdown handoff summary (goal, completed edits with file paths, verification status, open items, next step) that the user can paste into the new chat.
