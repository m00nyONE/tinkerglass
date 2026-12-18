# Research: Lua apps as mods, run by a Lua runtime mod

Status: research, done. Decisions are in [plan.md](plan.md).

Question: can apps written in Lua 5.5 be **ordinary mods** (own repository, `mod.json`, menu
entries, settings, Home row, marketplace releases), each with a small native `loader.c` that hands
the scripts named in its `lua.json` to a separate **Lua runtime mod**, with no change to the platform
and Lua never inside the stock UI? Based on AGENTS.md, `docs/`, the SDK, `core.menu`, `core.link`,
`tgd`, the build and planner code at commit `15b351f`, and cross-compiles with this repository's
flags. Nothing was tried on the goggles.

## Short answer

| Part | Difficulty | Why |
|---|---|---|
| The runtime mod (Lua 5.5 plus hand-written bindings) | **moderate** | Lua builds inside a mod (measured); the work is the bindings, the sandbox and the limits, ~2 000 lines of C |
| A Lua app as an ordinary mod | **easy** | `loader.c` is the app mod's own program, so the mod has code and its menu entries run its own program: both platform rules hold. Measured: 6 096 bytes |
| Settings, Home row, data slots, toggles, launch over the control link for each app | **works as for any mod** | the environment `core.menu` sets names the app mod; the runtime acts for that mod |
| No platform change | **yes** | everything below uses what mods already have |
| Events between mods and from platform state | **moderate** | the platform has no event bus for mods; a broker program of the runtime mod, started on demand, can route declared events and watch state files (see "Events across processes") |
| Starting an app when an event fires | **not without help** | nothing starts a mod's program with the session |
| Lua inside `dji_glasses` | ruled out | not wanted; a script or interpreter fault would stall or end the stock UI |

Costs: building an app mod needs the NDK (for `loader.c`), locally or in CI; `lua.json` is the first
JSON file parsed on the goggles.

## Platform rules an app mod must satisfy, and how the loader does

| Rule (where) | How a Lua app mod satisfies it |
|---|---|
| A mod needs code: `build` must have `preload` or `bins` (`contract/mod.schema.json:55`) | `build.bins.<program>` compiled from `loader.c` |
| A menu entry's `run` names one of the mod's own `build.bins` (`host/core/src/mod/manifest.ts:207`); the planner writes `mods/<id>/bin/<run>` (`plan.ts:110`) | the entry runs the app mod's loader |
| Menu entries, settings, Home rows and data slots are static per mod | they are the app mod's own, declared in its `mod.json` |
| Every ELF may only need `libc`, `libdl`, `libm`, `liblog` (`build.ts:18`) | measured: the loader needs `libc`, `libdl` |
| `core.link` knows a running app by `/proc/<pid>/exe` (`device/core/link/link.c:151`) | the loader **stays the parent** of the runtime: the app's process is the loader, whose executable is the entry's program |
| `core.link`'s "ready" is `run/<mod>/ready` holding a pid whose executable is the entry's program (`link.c:192`, checked at `link.c:278`) | the runtime writes its parent's (the loader's) pid there |
| `tgd`'s `stop_apps` sends SIGTERM to every program under `/vendor` except `tgd`, the hub, the link and `tg-usbd` (`device/runtime/tgd/session.c:275`) | both the loader and the runtime are stopped on a reload or stop |
| Data and run folders exist for every installed mod (`contract/device.json` `tree.mod_dirs`) | the runtime uses the app mod's `data/<id>/` and `run/<id>/` from `TG_DATA_DIR`/`TG_RUN_DIR` |
| `requires` with a SemVer range is checked by the planner for every plan, a RAM try included (docs/mods.md) | the app mod requires the runtime mod; requirements are not selected automatically, so the install review asks for it |

## How the loader can hand over

| Model | Result | Verdict |
|---|---|---|
| `execve` the runtime in place | the process's executable becomes the runtime's: `core.link` no longer sees the app (launch reports it exited; status shows it stopped), and all Lua apps look like one program | no |
| **fork, exec the runtime, wait** (parent-death signal in the child, SIGTERM/SIGINT/SIGHUP forwarded, the child's exit status returned) | the app's process stays the loader; one extra process of ~6 KB code | **chosen** |
| `dlopen` a runtime library and call it in-process | one process; but a mod can build only executables and its preload, and a preload is loaded into `dji_glasses` | needs a new build target in the platform |
| Each app links Lua itself | no runtime mod; ~275 KB per app, bindings duplicated in every app | no |

The loader finds everything from its own path (`/proc/self/exe` =
`<version>/mods/<id>/bin/<program>`), not from `current`: during an in-place switch `current` already
points at the new version while the old one still runs (docs/architecture.md, "Updates while the mods
run"), so the runtime and manifest of the same version are used.

## Where the scripts live

- Installed as the app mod's `assets`: flattened to `mods/<id>/assets/<basename>` (`build.ts`, duplicate
  basenames are an error). So script names are flat (`main.lua`, `face.lua`) and `require "face"` maps
  to a file there. `lua.json` is an asset too.
- On `/vendor`, read-only, hash-checked by `tgd` at install, part of the mod's attested release.
  Nothing is uploaded or unpacked at run time.

## `lua.json` on the goggles

AGENTS.md: "Device-side formats: line-based only (`index`, `menu`, `config/*.conf`); `tgd` parses no
JSON". The device code parses no JSON today (`tgc_json_str` only writes it). `lua.json` is the Lua
runtime mod's own file, not a platform format, so the rule binds the platform, not the mod; but it is
the first JSON the goggles parse. Keeping it small helps: a strict subset (objects, strings,
integers, booleans), a size cap, a depth cap, unknown keys refused, and the same file validated on the
host against a JSON schema in the app's CI.

## What a mod program can use

| Interface | How | Documented for mods |
|---|---|---|
| `tg_ui.h` | `"use": ["ui"]` | yes |
| `tgc.h` (`tgc_cfg_get`/`tgc_cfg_set` schema-checked settings of any installed mod, `tgc_log`, atomic writes) | compiled in with `"use": ["ui"]` (`build.ts:296`); `analog`'s programs use it | **no** |
| `tg_status.h`, `tg_request.h`, `tg_hub.h`, `tg_popup.h`, `tg_palette.h` | headers | yes |
| `tg_contract.h`, the mod's own `gen/tg_<id>_contract.h` | generated by `./tg dev build` | yes |
| `tg.h`'s `tg_host` (menu and display services) | preload only | not for programs |

## Measurements

Cross-compiled on 2026-12-18 with NDK r30, `--target=aarch64-linux-android28` and the flags of
`host/cli/src/build.ts`. Host only.

| Build | Stripped | Warnings | `NEEDED` |
|---|---|---|---|
| Lua 5.5.1, all standard libraries, `-O2` | 274 760 B | 1 (bionic fortify, see below) | libm, libdl, libc |
| Lua 5.5.1, `-Os` | 234 696 B | 1 | same |
| `loader.c` prototype (path resolution, fork, exec, signal forwarding, wait) | 6 096 B | 0 | libdl, libc |
| empty `main` (baseline) | 3 384 B | | |

- The 5.5.1 warning is a 0-byte `memset` in `luai_makeseed` (`lauxlib.c`); defining `luai_makeseed`
  through a force-included header (`-include`, found via the unit's `include` dirs; Lua 5.5 has no
  `LUA_USER_H`) gives 0 warnings with the sources untouched.
- 5.5's embedding API: `lua_newstate(alloc, ud, seed)`; `luaL_openselectedlibs(L, load, preload)`
  opens exactly the chosen libraries; `LUA_COMPAT_GLOBAL=0` makes `global` reserved.
- The runtime program with `tg_ui` and bindings: roughly 400–450 KB, once (`core/bin/tinkerglass_settings`
  with `tg_ui` is 136 KB). Per app mod: ~6 KB per program plus its scripts.
- Goggles: Cortex-A55, four cores, kernel 5.4.123. Fast enough for UI logic, not for per-pixel work.

## Bindings by hand

Written in the runtime mod as ordinary Lua C functions, shaped for Lua (string keys like `"OK"`,
tables, 1-based indices, handles with `<close>`). The whitelist is the runtime's registration tables;
a snapshot test of every exposed name makes each change a visible diff. Rules: check every argument
before calling C (errors `longjmp`), scratch memory as Lua userdata, no raw path or fd reaches Lua, no
callbacks from C into Lua.

## Safety

- **I2 / I3**: no `preload` anywhere; Lua runs only in the runtime's process. A fault ends that app; the
  GUI lease goes with the process.
- **Rule 1 / I1**: no `io`/`os` in scripts; files only through bindings, inside the app mod's own
  `data/` and `run/` folders and its installed files.
- **I7**: status written only on change, writes to `data/` capped in size and rate, the ring log for
  logging.
- **Hangs**: `tg_ui` turns "BACK held" into `TG_UI_EXIT` only inside `tg_ui_key`
  (`device/lib/ui/ui.c:650`): the runtime limits how long a script may run without waiting.
- **Trust**: an app mod is published, attested and installed like any mod; its scripts are part of its
  release. The runtime mod is the one native piece with access to everything a mod program has.

## Events across processes

Lua apps run in separate processes, so events between them (and from the platform's state) need IPC.
What the platform offers and does not:

- **No event bus for mods.** The hub is the only broker and stays "core, not extensible"
  (docs/architecture.md, "Shared hardware"); the loader's `tg_mod_changed` reaches preloads only.
- **Nothing starts a mod with the session.** Mod programs start from a tap or a launch request
  (`core.menu`); `tgd` supervises only core programs (`cores_is_core`, `device/runtime/tgd/cores.c`).
  A broker of the runtime mod can therefore only start on demand, and "start my app when X happens"
  needs something running from the session's start: a preload stub or a platform feature.
- **A precedent for the socket.** The hub serves a `SOCK_SEQPACKET` socket in `run/hub/`, knows
  clients by `SO_PEERCRED` (`device/core/hub/hub.c:260`) and is allowed under the policy:
  `dji_services` creates socket files in `system_data_file` directories and connects to its own
  sockets. A broker in `run/lua/` is the same case.
- **Identity.** From `SO_PEERCRED`'s pid, `/proc/<pid>/exe` is `<version>/mods/<id>/bin/<program>`
  for a mod's program; for a runtime, its parent (the loader) has that path. No client has to be trusted
  to name itself.
- **State that can be watched without changing anything:**

  | What | File | Who writes it |
  |---|---|---|
  | each mod's Home status | `run/<mod>/<status file>`; which file is named in the installed `settings` file's `home` lines | the mods (`tg_status.h`), only on change |
  | toggle entries on or off | their `state` files; named in the installed `menu` file | the toggle programs |
  | a mod's settings | `config/<mod>.conf` | the one writer (`tgc_cfg_set`) |
  | a mod's data | `data/<mod>/` | uploads, the mod |
  | DJI's UI busy, the GUI lease | `run/display/ui_busy`, `run/display/gui_hidden` | `core.display` |
  | the shared palette | `run/ui/palette` | theme mods |
  | programs starting and ending | `/proc/*/exe` under `mods/*/bin/` | |

  The loader's own change watcher polls such stamps twice a second; a broker can do the same, only for
  what someone subscribed to. The `settings` and `menu` files are line-based but internal to the
  platform (written by `host/core/src/plan.ts`), so reading them is a dependency like `tgc`.
- **No flash writes needed**: retained values can live in the broker's memory; only the socket and a
  lock file are created per broker start.

## Testing external mods

External mods run their own tests (docs/dev.md). The runtime's host tests need platform sources (`tg_ui`
with `-DTG_HOST`, `TG_UI_KEYS`, `TG_UI_DUMP`; `tgc.c`; fonts), as `mods/pcdisplay/bridge/tests/run.sh`
does, from the platform commit its CI is pinned to; the loader's tests need Linux (`/proc`, `prctl`).

## Licensing

Lua is MIT; vendored with its licence in the runtime mod and shipped as an asset next to the program.

## Dropped designs

Both from 2026-12-18:

- **A core runtime (`core.lua`) with bindings generated from `TG_LUA(...)` annotations** read through
  clang's AST. Dropped: the platform would carry an interpreter, a generator and a public Lua API that
  every SDK change must respect. Learned: clang keeps `annotate` attributes on functions (also `static
  inline`), parameters, fields, structs and enums; `-ast-dump=json` omits the annotation's string, which
  can be read from the header at the attribute's `expansionLoc`.
- **One Lua mod with a launcher, apps bundled in its release or uploaded as an archive into its data
  slot.** Dropped: apps would have no menu rows, settings pages, Home rows or marketplace releases of
  their own, and uploaded apps would bypass the install transaction and attestation.
