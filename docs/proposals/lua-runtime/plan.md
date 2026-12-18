# Plan: a Lua runtime for mods

Status: planned. Nothing of it is implemented.

Goal: mods written in Lua 5.5, run by a small core runtime **outside the stock UI**, with access only
to library functions the C code explicitly marks for Lua. The bindings are generated from those marks,
so nothing unmarked can reach a script. Background, measurements and alternatives:
[research.md](research.md).

## Decisions

| # | Decision | Why |
|---|---|---|
| D1 | **Lua 5.5.1**, vendored unmodified in `device/lib/lua` | requested; `global` declarations catch typos; measured: builds with our flags, 275 KB stripped (`-O2`) |
| D2 | **Its own process**: one core program `core/bin/tinkerglass_lua` (module `core.lua`) runs a mod's script; `core.menu` starts it like any app | a script error, hang or interpreter bug ends that app, never `dji_glasses` (safety.md I2, I3); no change to the health check or suspect naming |
| D3 | **Whitelist by annotation**: `TG_LUA(...)` marks on C declarations in a fixed list of headers; a generator writes all bindings | one place says what Lua may call; an unmarked function has no binding at all; the committed generated files show every change to the surface in review |
| D4 | **Generator reads clang's AST** (the NDK's clang, `-ast-dump=json`), not a hand-written C parser | exact types after typedefs, struct fields, enum constants, doc comments; prototype below |
| D5 | **Strict sandbox**: no `io`, `os`, `package.loadlib`, `debug`, `string.dump`, binary chunks; `require` only finds the mod's own scripts | Lua's own libraries would bypass the whitelist |
| D6 | **No raw fds or paths cross into Lua**: handles (userdata) for resources, paths only relative to the mod's own folders, the mod's id injected, never passed | a whitelisted `tgc_write_str(path, …)` would otherwise write anywhere (Rule 1) |
| D7 | Scripts are installed as source and checked at build/pack time; no bytecode | Lua does not verify bytecode |
| D8 | Not in scope: Lua inside `dji_glasses`, hooks, hub providers, native Lua C modules, LuaJIT | D2; hooks stay C; the hub stays "core, not extensible" |

## Prototype results (2026-12-18, NDK r30, host only)

- `__attribute__((annotate(...)))` behind a macro is kept by clang on functions, `static inline`
  functions (most of `tg_hub.h`, `tg_status.h`), parameters, struct fields, structs and enums;
  unmarked declarations carry none.
- `-ast-dump=json` gives each declaration's exact types but **not the annotation's string**. The
  attribute's `expansionLoc` points at the macro call in the header, so the generator reads
  `TG_LUA("…")` from the source text there. (The text dump `-ast-dump` shows the strings too.)
- `-fparse-all-comments` attaches the comment above a declaration as `FullComment`: the generator can
  copy C documentation into the Lua stubs.
- Lua 5.5.1's only warning under `-D_FORTIFY_SOURCE=2` (`lauxlib.c`, 0-byte `memset` in
  `luai_makeseed`) disappears when `luai_makeseed` is defined through `-include` (Lua 5.5 has no
  `LUA_USER_H`): 0 warnings, sources untouched.
- Lua 5.5 embedding API differences that matter: `lua_newstate(alloc, ud, seed)` takes a seed;
  `luaL_openselectedlibs(L, load_mask, preload_mask)` opens exactly the libraries we allow.

## Layout

```
device/lib/lua/                 Lua 5.5.1 src/*.{c,h} minus lua.c, luac.c (unmodified), LICENSE (MIT),
                                README.md (version, URL, sha256 of the tarball)
device/lib/lua/tg_luaconf.h     force-included: luai_makeseed() from getrandom()
device/sdk/tg_lua_api.h         the annotation macros (empty outside the generator's scan)
device/sdk/lua/tg.d.lua         GENERATED: LuaLS stubs, the documented Lua surface for mod authors
device/core/lua/mod.json        core.lua; bins.tinkerglass_lua, "use": ["ui", "lua"]
device/core/lua/main.c          entry: environment, arguments, exit codes
device/core/lua/runtime.{c,h}   state, allocator cap, busy limit, sandbox, require, handles, errors,
                                the argument helpers generated code calls (tgl_check_*)
device/core/lua/api/*.{c,h}     annotated wrappers where a C function is not safe or not bindable as is
device/core/lua/exports.txt     the headers the generator scans, one per line
device/core/lua/gen/            GENERATED: tg_lua_bind.c (never edit)
device/core/lua/test/           host tests (runtime, sandbox, limits, generated bindings)
host/cli/src/luagen.ts          the generator
mods/template_lua/              starting point for Lua mods (alpha, like mods/template)
```

## Annotations

`device/sdk/tg_lua_api.h`:

```c
/* Marks what core.lua exposes to Lua mods (docs/lua.md). Empty in every build; the binding
 * generator compiles the headers in device/core/lua/exports.txt with -DTG_LUA_SCAN and reads them. */
#ifdef TG_LUA_SCAN
#define TG_LUA(spec)     __attribute__((annotate("tg_lua")))
#define TG_LUA_ARG(spec) __attribute__((annotate("tg_lua_arg")))
#else
#define TG_LUA(spec)
#define TG_LUA_ARG(spec)
#endif
```

Normal builds are byte-identical with or without marks. `spec` is one string literal: a Lua name,
then space-separated flags.

| Mark on | Spec | Effect |
|---|---|---|
| function | `"<module>.<name> [flags]"` | `tg.<module>.<name>(…)`; if the first parameter is a handle, also the method `h:<name>(…)` |
| enum | `"<module>.<table>"` | constants as `tg.<module>.<table>.<NAME>` (common prefix stripped: `TG_UI_UP` → `tg.ui.key.UP`); parameters of that enum type are checked against its constants |
| struct typedef | `"<module>.<Type>"` | a Lua table converts to and from it, field by field; missing fields are zero/NULL |
| parameter or struct field | `TG_LUA_ARG("<spec>")` | see below |

Function flags:

| Flag | Meaning |
|---|---|
| `new=<class>` | returns a handle of `<class>` (an opaque pointer); `NULL` → `nil, message` |
| `free=<class>` | the destructor: also `__close` and `__gc`; the handle is invalid afterwards (later calls raise "closed") |
| `err=neg` / `err=null` / `err=nonzero` | failure convention → `nil, strerror(errno)` instead of the raw value |
| `wait=<param>` | `<param>` is a timeout in ms: the call is made in slices of `limits.lua_wait_slice_ms`, checking the stop flag between slices, so a SIGTERM or the busy limit is never stuck behind it; `-1` means "until something arrives or the app is stopped" |

Parameter specs:

| Spec | Lua side | C side |
|---|---|---|
| `self` | not passed | the running mod's id (`const char *`) |
| `path=data` / `path=run` / `path=files` | a relative path | validated (`tgc_valid_relpath`), joined under `data/<id>/`, `run/<id>/` or the mod's installed files; `files` only on read functions (review) |
| `out=<len>` | returned as a string | a scratch buffer of `limits.lua_out_bytes`; `<len>` is filled in, not passed |
| `len=<ptr>` | not passed | the byte length of the string or array `<ptr>` |
| `array=<count>` | a sequence (of numbers, strings or tables of an annotated struct) | a scratch array, `<count>` filled in; at most `limits.lua_array_max` |
| `ret` | an extra return value | a pointer to a scalar or annotated struct the function fills |
| `opt=<literal>` | may be omitted or `nil` | the default |
| `index` | 1-based | 0-based (`n - 1`; negative values pass unchanged); as a function flag it applies to the return value |
| `keep` | | the callee keeps the pointer: the Lua value is anchored in the first parameter's handle (uservalue) as long as the handle lives |

Example, in `device/lib/ui/tg_ui.h` (the C API itself is unchanged):

```c
#include "tg_lua_api.h"
enum TG_LUA("ui.key") tg_ui_key { TG_UI_NONE = 0, TG_UI_UP, /* … */ };
TG_LUA("ui.open new=ui")  tg_ui *tg_ui_open(const char *app);
TG_LUA("ui.close free=ui") void tg_ui_close(tg_ui *ui);
TG_LUA("ui.key wait=timeout_ms") int tg_ui_key(tg_ui *ui, TG_LUA_ARG("opt=-1") int timeout_ms);
TG_LUA("ui.text") int tg_ui_text(tg_ui *ui, int font, int x, int y, const char *s, uint32_t argb);
typedef struct TG_LUA("ui.Screen") {
    TG_LUA_ARG("array=ntabs") const tg_ui_tab *tabs; int ntabs, tab;
    /* … */
    TG_LUA_ARG("array=n") const tg_ui_item *items; int n;
    TG_LUA_ARG("index") int sel;
} tg_ui_screen;
```

And a scoped core function, in `device/runtime/common/tgc.h`:

```c
TG_LUA("config.get err=neg")
int tgc_cfg_get(TG_LUA_ARG("self") const char *mod, const char *key,
                TG_LUA_ARG("out=n") char *out, size_t n);
```

`tg.config.get("volume")` → the schema-checked value of this mod's setting; a script cannot name
another mod.

### Type mapping

Anything not in this table fails generation, naming the header, line and parameter.

| C | Lua | Check |
|---|---|---|
| `bool` | boolean | |
| `int`, `long`, `int8_t`…`int64_t`, `uint8_t`…`uint32_t`, `size_t` | integer | range of the C type (`uint32_t` colors: 0…0xFFFFFFFF) |
| `float`, `double` | number | |
| annotated enum | integer | one of its constants |
| `const char *` | string | no embedded NUL; borrowed for the call |
| `const void *` + `len=` | string (bytes) | |
| `char *` + `out=` | string (returned) | |
| `const char *const *` + `array=` | sequence of strings | |
| `const T *` / `T` (annotated struct) | table | recursively; nested structs by value; `array=` fields |
| `T *` + `ret` | extra result | |
| opaque `X *` of a `new=` class | userdata of that class | class tag, not closed |
| return `const char *` | string (copied) | |
| function pointers, `void *`, varargs, unannotated structs, other pointers | **refused** | |

## The generator (`host/cli/src/luagen.ts`)

1. Read `device/core/lua/exports.txt`. Search `device/` for `TG_LUA(` and `TG_LUA_ARG(` outside those
   headers (and `tg_lua_api.h` itself): any hit fails the build, so a mark cannot be added somewhere
   the generator does not look.
2. For each header: the NDK's clang (`toolchain()` in `build.ts`) with
   `--target=aarch64-linux-android28 -fsyntax-only -fparse-all-comments -DTG_LUA_SCAN -I…`
   `-Xclang -ast-dump=json`. Keep declarations whose location is in that header.
3. Read each mark's spec from the source text at the attribute's `expansionLoc`; parse and validate
   it (known flags, referenced parameters exist, names `[a-z][a-z0-9_]*`, unique Lua names, every
   handle class has one `new=` and one `free=`).
4. Map types with the table above (`desugaredQualType` for typedefs such as `uint32_t`, `size_t`).
5. Emit, sorted by Lua name so the output is stable:
   - `device/core/lua/gen/tg_lua_bind.c`: one `lua_CFunction` per function (check every argument
     first, then call, then push results: nothing raises while C holds a resource), struct and
     array converters, enum tables, class metatables, and `tgl_open_bindings(L)`;
   - `device/sdk/lua/tg.d.lua`: LuaLS `---@meta` stubs with the C comments, `---@param`/`---@return`
     types and classes: the readable list of everything Lua can call.
6. Write only on change, like `gen()`; `--check` reports staleness. `./tg dev build` runs it (it
   already requires the NDK); CI's `git diff --exit-code` line gains `device/core/lua/gen` and
   `device/sdk/lua`. Without an NDK the committed files are used.

Generated code calls runtime helpers (`tgl_check_int(L, i, min, max)`, `tgl_check_handle`,
`tgl_scratch(L, bytes)`, `tgl_self(L)`, `tgl_path(L, kind, rel)`), written and tested once by hand.
Scratch memory is Lua userdata, so an error (`longjmp`) leaks nothing.

## The runtime (`core.lua`)

**Start.** A menu entry of a script program becomes, in the version's `menu` file,
run `core/bin/tinkerglass_lua` and args `mods/<id>/lua/<main> [entry args]` (written by the
planner; `core.menu` needs no change). `main.c` checks that the path lies under `mods/$TG_MOD_ID/lua/`
(the id `core.menu` sets), names the process after the mod (`PR_SET_NAME`), routes `print` to the log
and runs the script.

**State.** `lua_newstate` with:

- an allocator capped at `limits.lua_heap_bytes` (failure → "out of memory" error, app exits);
- a seed from `getrandom`;
- `luaL_openselectedlibs` with base, coroutine, math, string, table, utf8 only; then remove
  `dofile`, `loadfile`, `string.dump`, and wrap `load` to text chunks only;
- `require`: one searcher, module names `[a-z0-9_.]`, files only from the mod's `lua/` folder;
  `require "tg"` gives the generated bindings plus the hand-written `tg.wait` (phase 5);
- `LUA_COMPAT_GLOBAL=0`: `global` is a reserved word (no existing scripts to stay compatible with).

**Limits.** A count hook every `limits.lua_hook_instructions` checks:

- the stop flag (SIGTERM from a reload or `tgd stop`, also set from `tg_ui`'s handler) → error,
  `<close>` handlers run, the UI lease is released;
- the busy limit: more than `limits.lua_busy_ms` since the script last entered a waiting call
  (`wait=` functions, `tg.wait`, `tg.time.sleep`) → error "busy for N ms". This is what keeps
  "hold BACK to exit" working: `tg_ui` sees BACK only while the app waits for a key
  (`device/lib/ui/ui.c:650`); a script must come back to a wait at least every `lua_busy_ms`.

**Errors.** An uncaught error: `<file>:<line>: <message>` and a traceback to the log
(`tgc_log`, component = mod id), `tone=red` and the message in the mod's status file if it declares
`home`, exit code 1.

**Identity of a running app.** Today `core.link` finds an app by `/proc/<pid>/exe` alone
(`device/core/link/link.c:151`, `find_pid`). Every Lua app has the same executable, so the identity
becomes "executable, and for `tinkerglass_lua` its first argument" in a shared helper in `tgc.c`,
used by `core.link`. `tgd`'s `stop_apps` needs nothing: it stops every program under `/vendor` that is
not `tgd`, a supervised core or `tg-usbd`, which includes `tinkerglass_lua`.

## API, version 1

What gets marked first. "Wrapper" means a new annotated function in `device/core/lua/api/`, used where
the existing C function takes a raw path, fd or varargs, or needs a rule only Lua needs.

| Lua | Source | Notes |
|---|---|---|
| `tg.log.info/warn/error(msg)` | wrapper over `tgc_log` | varargs are not bindable; `%s` only |
| `tg.config.get(key)` | `tgc_cfg_get` marked directly (`self`, `out=`) | schema-checked or default |
| `tg.config.set(key, value)` | wrapper over `tgc_cfg_set` | the one writer, merged under its lock |
| `tg.status.set{tone=, value=, detail=, short=, tag=, glyph=, level=}`, `tg.status.clear()` | wrapper + struct `tgl_status` | `tg_status_self` lines first; written only when the text changed (I7) |
| `tg.files.read(path)` | `tgc_read` marked (`path=files`, `out=`) | the mod's installed files |
| `tg.data.read/write/remove(path, …)`, `tg.run.*` | wrappers | `data/<id>/`, `run/<id>/`; size cap `lua_file_bytes`, write rate cap `lua_writes_per_min` (I7) |
| `tg.time.ms()`, `tg.time.sleep(ms)` | wrappers | monotonic; sleep is a wait |
| `tg.app.launch(entry, args)`, `tg.app.launched_by()` | wrappers over `tg_request.h` | writer `lua-<pid>-<n>` |
| `tg.ui.*`: `open`, `open_popup`, `open_popup_at`, `close`, `present`, `key`, `key_sounds`, `gradient`, `rect`, `outline`, `text`, `text_width`, `line_height`, `message`, `pane`, `dropdown`, `detail`, `dialog`, `move`, `load_palette`; enums `key`, `font`, `item`; `DOT_*` | `tg_ui.h` marked directly | not marked: `tg_ui_pixels` (per-pixel Lua is too slow and needs no binding), `tg_ui_open_canvas` (later, with overlay publishing) |
| phase 5: `tg.hub.open()` → `hub:subscribe(topic)`, `hub:recv(timeout)` → `{yaw, pitch, roll, seq}`, `hub:close()` | wrappers over `tg_hub.h` | a handle owns the fd; IMU only |
| phase 5: `tg.toggle.running()`, `tg.toggle.stop()`, `tg.toggle.claim()` | wrappers | the `kind: "toggle"` pid-file protocol (docs/mods.md) |
| phase 5: `tg.wait{ ui=, hub=, timeout= }` | hand-written in `runtime.c` | one `poll` over keys, hub and a timer; returns the first event |

Not marked, ever: `tgc_power_request`, `tgc_write_*`, `tgc_rm_rf`, `tgc_copy_file`, anything taking an
absolute path, fd or callback, and anything in `tgd`. A new mark is an API addition: reviewed as such,
listed in CHANGELOG under `core.lua`.

`tg.wait` needs `tg_ui`'s input fds: a new SDK function in `tg_ui.h` (e.g. `tg_ui_pollfds` and a
non-blocking key read), SDK minor bump.

## Mods written in Lua

```
tinkerglass-mod-hello/
  mod.json
  lua/main.lua
  lua/view.lua
```

```json
{
  "schema": 3, "id": "hello", "name": "Hello", "version": "1.0.0", "sdk": "^1.5.0",
  "summary": "A Lua example.", "license": "MIT",
  "platforms": { "zv902": "1.0.1600" },
  "requires": { "core.lua": "^1.0.0" },
  "build": { "scripts": { "hello": { "main": "lua/main.lua", "src": ["lua/*.lua"] } } },
  "menu": [{ "label": "Hello", "run": "hello" }],
  "config": { "name": { "type": "string", "label": "Name", "default": "pilot" } },
  "home": { "glyph": "settings", "idle": "Idle" }
}
```

```lua
local tg <const> = require "tg"
local view <const> = require "view"

local ui <close> = assert(tg.ui.open_popup("hello"))
local items = { { kind = tg.ui.item.ACTION, label = "Hello, " .. tg.config.get("name") } }
local sel = 1                                  -- Lua indices; `index` converts (n is filled from items)
repeat
  ui:pane{ head = { title = "Hello" }, items = items, sel = sel, focus = 1 }
  ui:present()
  local k = ui:key(1000)
  if k == tg.ui.key.OK then tg.status.set{ tone = "green", value = "Greeted" } end
until k == tg.ui.key.BACK or k == tg.ui.key.EXIT
```

Manifest and planner changes:

| Where | Change |
|---|---|
| `contract/mod.schema.json`, `host/core/src/mod/manifest.ts` | `build.scripts: { <name>: { main, src } }`; `build.anyOf` accepts it; names unique across `bins` and `scripts`; `menu.run` may name either; `src` only `.lua` under `lua/`, valid relative paths, at most `limits.lua_script_bytes` each; a mod with `scripts` must `require` `core.lua`; `use` enum gains `lua`, accepted only for `core.*` modules |
| `host/core/src/plan.ts` | install each script at `mods/<id>/lua/…` (mode 0644, label `file`); `menuText` writes the runtime and the script path for script entries |
| `host/cli/src/build.ts` | `withLibs` for `lua` (sources from `device/lib/lua`, `-DLUA_USE_POSIX -DLUA_COMPAT_GLOBAL=0 -include tg_luaconf.h`); run the generator; syntax-check scripts; copy `device/lib/lua/LICENSE` into the bundle as the font licence is |
| `./tg dev pack` | a mod with only scripts packs without the NDK; the reusable `mod-build.yaml` skips the NDK for it |
| web app | the install review and mod cards say "Lua (sandboxed)" or "native code" |
| `contract/device.json` | `files.lua` (`core/bin/tinkerglass_lua`), `files.lua_dir` (`lua`), and `limits`: `lua_heap_bytes`, `lua_hook_instructions`, `lua_busy_ms`, `lua_wait_slice_ms`, `lua_out_bytes`, `lua_array_max`, `lua_script_bytes`, `lua_file_bytes`, `lua_writes_per_min` (starting values from host tests, then measured on hardware) |

Syntax check: `tinkerglass_lua --check <files>` built for the host (`-DTG_HOST`) from the same
sources, run by `./tg dev build`, `./tg dev pack` and CI. Where no host C compiler exists (Windows
without the container) it is skipped with a notice, as `pnpm test` skips C tests; CI always runs it.

## Developer workflow

| Step | Command |
|---|---|
| Editor types | point LuaLS at `device/sdk/lua/tg.d.lua` (documented `.luarc.json` snippet) |
| Check | `./tg dev lua check --dir=<mod>` |
| Preview without goggles | `./tg dev lua run --dir=<mod> <program> --keys=DOWN,OK --dump=frames/`: the host runtime renders `tg_ui` frames to PNG (`TG_UI_KEYS`, `TG_UI_DUMP`, host PNG encoder) |
| On the goggles | `./tg dev push <id>`, `./tg dev open <entry>`, `./tg logs --mod=<id>`, `./tg ui go/set/expect` (works unchanged: `tg_ui` writes the UI state) |
| Pack and publish | `./tg dev pack --dir=<mod>`; same release, trust and attestation path as native mods |

## Tests

| Where | What |
|---|---|
| `host/cli/test/luagen.test.ts` | fixture headers for every row of the type table and every flag; refusals (unsupported type, unknown flag, missing `out=` length, duplicate names, a mark outside `exports.txt`, handle without `free=`); stable output; needs a clang (NDK's, else the system's), skipped otherwise |
| `device/core/lua/test` (host build, `-DTG_HOST`, `TG_ROOT`) | the generated bindings against fake `tgc`/`tg_ui` state: frames rendered from a script; `config.get/set` through the schema; status written only on change; `path=` refusals (`..`, absolute, symlink); sandbox (`io`, `os`, `debug`, `package.loadlib`, `string.dump`, binary `load` absent; an unmarked SDK function is unreachable, e.g. `tg.ui.pixels == nil`); heap cap; busy limit; SIGTERM ends a busy script and releases the lease; `require` stays inside `lua/`; error → log + red status |
| `host/core/test` | manifest validation of `scripts`; planner file entries and menu lines; `requires core.lua` enforced; pack of a scripts-only mod without the NDK |
| `device/core/link/test` | two Lua apps told apart by their script |
| hardware (docs/safety.md rows, "not yet validated" until done) | start from the console and `tg dev open`; BACK and BACK held; BACK held while a script loops (busy limit, then exit, stock GUI back); reload stops Lua apps; heap cap; core.link launch of the right Lua app; a toggle service; an IMU client; count of status-file writes over 10 min |

## Docs and repository rules

- New `docs/lua.md`: writing a Lua mod, the sandbox, limits, the annotation rules for platform
  contributors. Link from docs/mods.md ("What a mod can contain": Lua programs).
- docs/architecture.md: a decision entry (options considered: in the UI, per-mod interpreters,
  one core runtime; annotations vs a hand-written binding table).
- docs/safety.md: invariant on the Lua surface (only marked functions; paths scoped; I7 caps) and the
  validation rows.
- docs/dev.md: `tg dev lua check|run`, the generator.
- CHANGELOG.md: SDK 1.5.0 (`tg_lua_api.h`, `tg_ui` poll API), `core.lua` 1.0.0.
- AGENTS.md: map rows (`device/lib/lua`, `device/core/lua`); traps: "never edit
  `device/core/lua/gen` or `device/sdk/lua/tg.d.lua`: mark the C declaration and run
  `./tg dev build`", "`TG_LUA` marks only in headers listed in `device/core/lua/exports.txt`",
  "`device/lib/lua` is upstream Lua, unmodified: configure through flags and `tg_luaconf.h`";
  definition of done: generated bindings committed as the build regenerated them.

## Phases

One PR each, branch `users/m00nyONE/lua-<phase>`. Estimates for one person.

| Phase | Content | Done when | Effort |
|---|---|---|---|
| 1. Vendor | `device/lib/lua` 5.5.1, `tg_luaconf.h`, `use: ["lua"]` (core only), licence in bundle | `./tg dev build` compiles a test core program with Lua, 0 warnings, only allowed `NEEDED` | 1 day |
| 2. Generator | `tg_lua_api.h`, `luagen.ts`, `exports.txt`, fixtures, CI diff check | fixture tests pass; generated files stable | 3–5 days |
| 3. Runtime | `core.lua`: state, sandbox, allocator, hook, busy/stop, `require`, errors; runtime helpers; host test harness | sandbox and limit tests pass on the host | 3–5 days |
| 4. API v1 | marks in `tg_ui.h`, `tgc.h`; wrappers for log, config, status, files/data/run, time, app; `tg.d.lua` | a host-rendered Lua app matches expected frames; surface reviewed | 3–5 days |
| 5. Lua mods | schema, manifest, planner, menu lines, build, pack without NDK, syntax check, `core.link` identity, `mods/template_lua`, `tg dev lua check|run` | template installs with `tg dev push`, opens from the console (hardware) | 3–5 days |
| 6. Events and services | `tg_ui` poll API, `tg.wait`, hub handle, toggle helpers | an IMU-driven Lua app and a Lua toggle on hardware | 3–5 days |
| 7. Docs and validation | docs, CHANGELOG, AGENTS.md, safety.md rows from the hardware runs | `pnpm typecheck`, `pnpm test`, `./tg dev build --experimental`, `svelte-check`, the service worker's `tsc` pass | 2–3 days |

Total roughly 4–6 weeks.

## Risks

| Risk | Mitigation |
|---|---|
| A mark exposes more than intended (a path, fd or power function) | D6 rules enforced by the generator where it can (`path=`, `self`, refused types); review of every `tg.d.lua` diff; the "never marked" list above |
| A C signature change silently changes the Lua API | the generated `tg.d.lua` diff shows it; a changed or removed entry is a `core.lua` major version |
| clang's JSON AST changes between NDK releases | the generator reads few fields; its fixture tests run on every NDK the CI uses |
| Contributors without the NDK cannot regenerate | same as building device code today; the committed files keep working |
| Lua 5.5 is young | pinned by version and tarball hash; updates are their own PR with the host tests |
| Size | ~275 KB once for the interpreter (bundle budget 3 MiB); per mod only its scripts |
| Device memory and CPU unknown under real apps | limits in the contract, measured in phase 7 before raising defaults |
