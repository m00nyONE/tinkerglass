# Research: a Lua runtime in tinkerglass core

Status: research, done. Its open decisions are settled in [plan.md](plan.md) (Lua 5.5, outside
the stock UI, a whitelist generated from annotations), which overrides the recommendations below
where they differ.

Question: can tinkerglass get a Lua runtime in its core, how hard is it, and what has to be taken
into account? Based on AGENTS.md, all of `docs/`, the SDK, loader, core modules, build and planner
code at commit `15b351f`, and a cross-compile of Lua with this repository's own flags. Nothing here
was tried on the goggles.

## Short answer

| Part | Difficulty | Why |
|---|---|---|
| Compiling the Lua interpreter for the goggles | **easy** | measured: Lua 5.4.9 builds unmodified with the exact flags of `./tg dev build`, 0 warnings, ~250 KB, only `libc`/`libm`/`libdl` (all allowed) |
| `"use": ["lua"]` for C programs (a C mod embeds scripts) | **easy** | same mechanism as `ui`/`nanopb`/`usbvideo`; a day or two with tests and docs |
| **Script-only app mods** (no C, no NDK for the mod author) run by a core interpreter in their own process | **moderate** | the interpreter is small; the work is platform plumbing (manifest, planner, pack, validation) and designing a stable `tg` Lua API (UI, status, config, hub, an event loop). Roughly 2–4 weeks including host tests and docs |
| Lua **inside `dji_glasses`** (hooks, callbacks on the UI thread) | **hard, not recommended now** | runs next to the stock UI: a GC pause, a loop or an interpreter bug stalls or kills it; the health check, breadcrumbs and "Suspected: <mod>" all assume one `.so` per mod; real hooks (`open`, `buzzer_play`, GOT slots) need C anyway |

Recommendation: a first-party `core.lua` **app runtime outside the stock UI**, matching the
architecture's "data for settings, code for apps" rule (docs/architecture.md, "UI on the goggles").
Keep hooks in C.

## Measurements

Cross-compiled on 2026-12-18 with Android NDK r30, `--target=aarch64-linux-android28` and the
flags of `host/cli/src/build.ts` (`-O2 -g0 -Wall -Wextra -std=gnu11 -ffunction-sections
-fdata-sections -fstack-protector-strong -D_FORTIFY_SOURCE=2`, `--gc-sections`, `-z relro,-z now`,
PIE, `llvm-strip --strip-all`). A test program creates a state, opens the libraries and runs a
file. Host-only; not run on the goggles.

| Build | Stripped size | Warnings | `NEEDED` | TEXTREL |
|---|---|---|---|---|
| Lua 5.4.9, all standard libraries, `-O2` | 258 512 B | 0 | libm, libdl, libc | none |
| Lua 5.4.9, all standard libraries, `-Os` | 221 048 B | 0 | same | none |
| Lua 5.4.9 without `io`, `os`, `package`, `debug`, `-O2` | 221 864 B | 0 | libm, libc | none |
| Lua 5.5.1, all standard libraries, `-O2` | 274 760 B | 1 (bionic fortify false positive on a 0-byte `memset` in `lauxlib.c`) | libm, libdl, libc | none |
| Lua 5.5.1, `-Os` | 234 696 B | 1 | same | none |
| empty `main` with the same flags (baseline) | 3 384 B | | | |

The compiler part (lexer, parser, code generator, dump/undump) is ~58 KB of text: shipping only
precompiled bytecode would save little and is unsafe (Lua does not verify bytecode).

For scale, from the latest local bundle (`out/tinkerglass-0.5.0-dev-15b351f.zip`):
`core/bin/tinkerglass_settings` (with `tg_ui`) is 136 KB, `bin/tgd` 110 KB, `core/display.so`
55 KB. A Lua interpreter with `tg_ui` would be roughly 350–400 KB (estimate: Lua plus part of
`tinkerglass_settings`), the largest core file and over 10 % of the 3 MiB `BUDGET_BYTES`
(`host/cli/src/build.ts:21`).

Hardware context from the docs: Cortex-A55, four cores, kernel 5.4.123, aarch64 bionic (API 28).

## Where Lua could run

| Option | Process / domain | What it can do | Failure impact | Fit |
|---|---|---|---|---|
| A. Library for C programs (`"use": ["lua"]`) | the mod's own program | whatever the C author binds | that program | fine, but each user links its own ~250 KB copy (`withLibs` compiles library sources into every unit, `build.ts:292`) and authors still need the NDK |
| **B. Core interpreter app (`core.lua`, `core/bin/tinkerglass_lua`)** running mod scripts | own process, `dji_services`, started by `core.menu` like any app | apps on `tg_ui`, toggles/services, status for Home and pills, config, hub (IMU), launch requests | that script's process only; the stock UI is untouched | **best fit**: same place as every other app (docs/architecture.md, "Processes and SELinux domains") |
| C. Lua preloaded into `dji_glasses` (`core.lua` as a preload hosting mod scripts) | the stock UI | menu callbacks, `tg_mod_changed`, `ui_post` | a crash or hang ends the session (fallback to stock), suspect names `core.lua`, not the script's mod | poor: conflicts with "no blocking on UI threads", the per-module breadcrumb and suspect naming, and the C-only nature of hooks |

Option B gives what makes a scripting runtime worth it: mods without C and without the NDK,
readable source in the release archive, and a crash that never takes the stock UI down.

## What has to change (option B)

| Where | Change |
|---|---|
| `device/lib/lua/` | vendored Lua sources and its MIT `LICENSE` (as `device/lib/nanopb` does with its licence); a `luaconf` choice (`LUA_USE_POSIX`, no `LUA_USE_DLOPEN`) |
| `device/lib/lua/tg_lua.c` (new) | the `tg` Lua module: bindings to `tgc_log`, `tgc_cfg_*`, `tg_status.h`, `tg_request.h`, `tg_hub.h`, `tg_ui.h`; restricted `io`; allocator and instruction limits |
| `device/core/lua/` (new core module `core.lua`) | `mod.json` with one bin `tinkerglass_lua` using `ui` and `lua`; `main.c`: read `TG_MOD_ID`/`TG_RUN_DIR`/… from the environment `core.menu` sets, set `package.path` to the mod's installed files only, run the script, map errors to the log and the mod's status |
| `host/core/src/mod/manifest.ts` | `BuildUnit.use` gains `"lua"` (line 50); a way to declare scripts, e.g. `build.scripts: { "<name>": { "main": "app.lua", "src": ["*.lua"] } }`; `menu[].run` may name a script (today it must name a `build.bins` entry, line 207) |
| `contract/mod.schema.json` | `use` enum (line 189); `build.anyOf` (line 55) must also accept a scripts-only mod; `menu.run` description |
| `host/core/src/plan.ts` `menuText` | for a script entry write `core/bin/tinkerglass_lua` as the run column and the script path as the first arg (today `${root}/bin/${e.run}`, line 110). `core.menu` then needs no change: it already execs a path with args and the mod's environment (`device/core/menu/menu.c:217`) |
| `host/cli/src/build.ts` | `withLibs` for `lua`; install scripts as files (mode 0644, label `file`); ship the Lua licence next to the runtime, as the font licence is (line 283); a syntax check of every script at build and pack time (see "Validation" below) |
| `./tg dev pack` / release reader | packing a scripts-only mod without the NDK; reusable `mod-build.yaml` can skip the NDK for such mods |
| `contract/device.json` `limits` | every new number: heap cap, instruction budget per slice, max script size, write rate for `tg.data`; paths (e.g. a dev script location) under `paths`/`files`. AGENTS.md: values live in `contract/`, not in code |
| `docs/` | mods.md: "Scripts" section; architecture.md: a decision entry (options table above); safety.md: new rows, all "not yet validated" until tried; CHANGELOG.md: new `core.lua` version and SDK minor |
| tests | host build (`-DTG_HOST`) of `tinkerglass_lua` driven with `TG_UI_KEYS` and `TG_UI_DUMP` (as `device/core/settings/test`), limits (heap, budget, BACK watchdog), restricted `io`, planner/manifest tests in `host/core/test` |

Scripts-only mods would declare `"requires": { "core.lua": "^1.0.0" }`: the Lua API's version is
`core.lua`'s, and the planner already enforces `requires` ranges (docs/mods.md, "Version
compatibility"). Script mods are then not tied to the C SDK ABI.

## API sketch

Small, synchronous, in the repository's terms; names are proposals.

```lua
local tg = require "tg"                       -- the only module besides Lua's safe libraries

tg.log.info("ready")                          -- tgc_log, component = mod id, rate-limited
local vol = tg.config.get("volume")           -- schema-checked value or default (tgc_cfg_get)
tg.config.set{ volume = 30 }                  -- the one writer (tgc_cfg_set), merged under its lock
tg.status.set{ tone = "green", value = "On", detail = "3 peers" }   -- tg_status_self + store, only on change
tg.launch("other_mod.0", { "--x" })           -- tg_request.h launch request

local ui = tg.ui.open()                       -- or tg.ui.popup(); nil when the lease is unavailable
local items = { { kind = "toggle", label = "Enabled", value = "On" }, { kind = "action", label = "Run" } }
local sel = 1
while true do
  ui:pane{ title = "My app", items = items, sel = sel, hint = "BACK  close" }
  ui:present()
  local ev = tg.wait{ ui = ui, timeout = 500 } -- keys, hub samples, timers, config changes: one poll loop
  if ev.key == "EXIT" or ev.key == "BACK" then break end
  if ev.key == "DOWN" then sel = tg.ui.move(items, sel, 1) end
end
ui:close()
```

Not exposed: `os.execute`, `io.popen`, `package.loadlib`/C modules (they would bypass the ELF
dependency check, `ALLOWED_NEEDED` in `build.ts:18`), most of `debug`, per-pixel canvas access
(see Performance).

## What to take into consideration

### Safety invariants (docs/safety.md)

- **Rule 1 / I1 (never write `/system`, only `tgd` writes `/vendor`).** A C mod can write anywhere
  the session can. A Lua runtime can do better: `io` limited to `run/<id>/` and `data/<id>/`
  (resolved paths, `O_NOFOLLOW`, no symlinks, as `tree.c` refuses them). That would make script mods
  the first kind of mod that cannot damage the goggles by accident. Decide whether an escape hatch
  ("unsafe" capability) exists at all; every one weakens this.
- **I2 / I3.** Option B keeps every script out of `dji_glasses` and DJI's daemons; a crash ends that
  app only. Option C would put Lua in the UI process and make every Lua bug a session failure.
- **I7 (bounded flash writes).** `run/` is on flash. `tg.status.set` must write only on change
  (as `tg_status_store` callers do); `tg.log` goes through the rate-limited ring log; writes to
  `data/` need a size and rate cap from the contract. A script in a loop must not be able to wear
  the flash.
- **I10 (MCU stream).** Scripts reach the IMU only as hub clients (`tg_hub.h`); the hub stays
  "core, not extensible" (docs/architecture.md, "Shared hardware"). Lua must not become a way to add
  providers or send bus messages.
- **Rule 2.** No binding may run DJI's self-test scripts or write PWM/OMC/sensor registers; with no
  `os.execute` this holds by construction.

### Hangs and the user's way out

`tg_ui` turns "BACK held 1.5 s" into `TG_UI_EXIT` only inside `tg_ui_key` (`device/lib/ui/ui.c:650`).
A C app stuck in a loop never sees it and keeps the GUI lease: the stock UI stays hidden until the
process dies. The Lua host can close that gap: a watchdog thread reads the input device for a held
BACK (and a `SIGTERM`), sets a flag, and a `lua_sethook` count hook raises an error at the next
instruction slice, so `ui:close()` runs and the lease is released. The same hook enforces a CPU
budget per slice so a runaway script is stopped and logged rather than burning a core.

### Memory and performance

- A custom `lua_Alloc` with a heap cap from the contract; on exhaustion the script errors, the app
  exits, the log says why.
- PUC Lua on a Cortex-A55 is fine for UI logic, state machines and text; it is far too slow for
  per-pixel work on a 1920×1080 canvas (2 M pixels per frame). Expose drawing primitives (`pane`,
  `rect`, `text`, image blits, `tg_ui_dialog`/`dropdown`/`detail`), not `tg_ui_pixels`.
- Lua's GC is incremental/generational; allocate little per frame. Keep `tg.wait` blocking in
  `poll`, never a busy loop (battery, and analog uses most of the CPU when it runs).

### One event loop

A Lua state is single-threaded. An app that wants keys, IMU samples and timers at once needs one
`poll` over the input fds, the hub socket and a timer. `tg_ui.h` does not expose its input fds
today, so either `tg_ui` gains an fd/poll API (an SDK addition with a CHANGELOG entry) or the
interpreter alternates short timeouts (wasteful). This is the main piece of real design work.

### Process model and lifecycle

- `core.menu` already starts apps with fork/exec, `setsid`, no `LD_PRELOAD`, stdio on `/dev/null`
  and `TG_*` variables (`menu.c:217`): the interpreter gets all it needs from there. `print` must go
  to the log, since stdout is `/dev/null`.
- `kind: "toggle"` entries (services such as `network`) rely on the program writing and removing
  its `state` pid file; `tg.status`/a `tg.service` helper should do it so script services behave the
  same.
- Exec the interpreter with the script as an argument; don't rely on `#!` lines: the scripts would
  need the exec label and mode 0755, and SELinux transitions through an interpreter differ by kernel
  version (5.4 here). Sessions are permissive (I8), but the design should not depend on it.

### Failure reporting

Out of process, a Lua error is a log line plus a red status on the mod's Home row/page
(`tone=red`, `detail=<file>:<line>: <message>`), and the console's Logs already shows the mod's
lines. No change to the health check: apps are not part of it. (In option C every script would have
to leave its own breadcrumb and the crash handler would have to name the running script's mod, or
"Reinstall without it" would point at a core module that cannot be removed.)

### Validation and the dev loop

- Ship source, not bytecode. Syntax-check scripts at `./tg dev build`/`pack` time. Options: a host
  build of the Lua parser (needs a C compiler, which Windows users may lack; the container exists),
  or Lua compiled to WebAssembly run from Node (a new dependency), or only on the goggles at start
  (late feedback). Pick one; a wrong choice makes Windows builds fail or errors appear only on
  hardware.
- Preview on the PC: `tg_ui` already renders on the host (`-DTG_HOST`, `TG_UI_KEYS`, `TG_UI_DUMP`),
  so a host `tinkerglass_lua` could render a script's screens to PNGs without goggles (e.g. a
  `tg dev lua preview <script>` command).
- On the goggles, `tg dev push` works unchanged (scripts are files). For quicker iteration a dev-only
  path could run a script from `run/<id>/` through a launch request without a new install; it must
  be opt-in and never used by release builds.
- Apps built on `tg_ui_pane` get `tg ui go/set/expect` support for free (the state file is written by
  `tg_ui`), so agents can drive and check Lua apps the same way as the console.

### Compatibility and versioning

The `tg` Lua module becomes a public contract. Version it as `core.lua` (SemVer, CHANGELOG), keep
additions backwards-compatible, and have scripts declare the range they need in `requires`. Lua
5.4 → 5.5 changes semantics in small ways (e.g. 5.5's `global` declarations); pinning one Lua
version per `core.lua` major avoids breaking published scripts.

### Size budget

~250 KB for the interpreter (once, in `core.lua`), plus `tg_lua.c`. Every scripts-only mod then
costs only its source files. Do not offer `use: ["lua"]` as the main path: each C program that uses
it links its own copy, and a shared `liblua.so` is not possible without changing the
`ALLOWED_NEEDED` rule and the loader namespace questions that come with it.

### Trust and the marketplace

Script mods still need the same trust as native ones (attestations, `trusted_maintainers`;
docs/mods.md): the runtime can limit file access, but a script can still drive the UI, launch apps
and read what the session reads. A plus: release archives contain readable source, which makes a
maintainer's review and "Trusted by maintainers" vouching much easier than for binaries. The install
review should say "script, sandboxed `io`" vs "native code" honestly.

### Licensing

Lua is MIT, compatible with AGPL-3.0-or-later. Keep the licence file in `device/lib/lua/` and ship
it in the bundle next to the runtime (as the font licence `OFL.txt` is).

### Which Lua

| Choice | For | Against |
|---|---|---|
| **Lua 5.4.9** (recommended) | mature, clean build with our flags (0 warnings), wide tooling (LuaLS type annotations, editors) | none significant |
| Lua 5.5.1 | `global` declarations catch typos; less memory for arrays | young; one fortify false-positive warning; tooling catching up |
| LuaJIT | fast | Lua 5.1 semantics; JIT needs executable memory (`execmem`, a problem under enforcing SELinux); its build runs host tools (`minilua`, `buildvm`), which `./tg dev build` (NDK only, also on Windows) has no step for |

## Alternatives to Lua (not measured)

| Runtime | Note |
|---|---|
| QuickJS(-ng) | JavaScript, familiar to the people writing the web panels; several times Lua's size |
| MicroPython | Python familiarity; bigger and less made for embedding next to a C toolkit |
| wasm3 / WAMR | any language compiled to WebAssembly, a real sandbox; authors need a compiler again, which removes the main win |
| Berry, mruby | small, but small communities |

Lua remains the smallest, simplest to embed and best documented for this purpose.

## Suggested plan

| Phase | Content | Effort (rough) |
|---|---|---|
| 0 | vendor Lua 5.4.9 in `device/lib/lua`, `"use": ["lua"]`, licence in the bundle, host test | 1–2 days |
| 1 | `core.lua` with `tinkerglass_lua`; `tg` module: log, config, paths, status, `tg_ui` pane/dialog/dropdown/message/keys; script entries in manifest, schema, planner, pack; restricted `io`; heap and instruction limits; host preview tests; docs and CHANGELOG | 1–2 weeks |
| 2 | `tg.wait` event loop (`tg_ui` fd API), hub (IMU), launch requests, toggle services, BACK watchdog, build-time syntax check, dev-run path | 1–2 weeks |
| 3 | hardware validation: an app, a toggle service and an IMU client on fw 01.00.1600, recorded in safety.md | 1–2 days with goggles |
| later, only with a clear need | Lua inside `dji_glasses` on a dedicated thread (never the UI thread; `ui_post` for Embedded Wizard; per-script breadcrumb and suspect) | weeks, safety-relevant |

## Open decisions

1. Goal: script-only mods for people without C/NDK (option B), or only scripting inside C mods
   (option A)?
2. Sandbox: `io` limited to the mod's own `run/` and `data/` with no escape hatch, or a declared
   "unsafe" capability?
3. Lua 5.4 or 5.5?
4. Syntax check at build time: host parser, WebAssembly in Node, or on the goggles only?
