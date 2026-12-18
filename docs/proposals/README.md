# Proposals

Research, plans and design notes for features that are **not implemented** (or only partly).
Nothing here describes how tinkerglass works today; for that see [architecture.md](../architecture.md),
[mods.md](../mods.md), [safety.md](../safety.md) and [dev.md](../dev.md).

| Topic | Status | Documents |
|---|---|---|
| Lua apps as mods, with a Lua runtime mod | planned | [research](lua-runtime/research.md), [plan](lua-runtime/plan.md) |

## Structure

- One folder per topic, lowercase with hyphens: `docs/proposals/<topic>/`.
- Fixed file names, as needed: `research.md` (what is possible, measurements, options),
  `plan.md` (decisions, design, phases), `notes.md` (anything else).
- Each file starts with a status line under its title, and the table above repeats it:
  `research`, `planned`, `in progress`, `done`, `dropped`.
- Say what was measured or tried, and on what (host, hardware, firmware); say what was not.

## Lifecycle

1. A proposal starts as `research` or `planned` here.
2. While it is built (`in progress`), the plan is kept current with what changed.
3. When it ships, what stays true moves into the regular docs (architecture.md for decisions,
   mods.md for mod authors, safety.md for invariants and validation, dev.md for commands). The
   proposal is then marked `done`, with a line naming where its content went, or removed.
4. A proposal that is not pursued is marked `dropped`, with the reason, so the research is not
   repeated.
