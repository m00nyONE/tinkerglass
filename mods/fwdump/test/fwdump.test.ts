// The firmware dump program (mods/fwdump/src), built for the host with -DTG_HOST: the SD card
// checks, the dump folder and its name, the tar of a tree and the raw copy split into parts.
// The goggles' paths are moved into a temporary tree by environment (TG_DUMP_*).
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync,
  symlinkSync, writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { linuxC } from "../../../host/testing.ts";
import { tmpDir } from "../../../host/leftovers.ts";
import { validateManifest } from "../../../host/core/src/mod/manifest.ts";
import contract from "../contract.json" with { type: "json" };

const { after, before, test } = linuxC;

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = resolve(HERE, "../src");
const TMP = tmpDir("fwdump-");
const BIN = join(TMP, "fwdump");

before(() => {
  const units = readdirSync(SRC).filter((f) => f.endsWith(".c")).map((f) => join(SRC, f));
  execFileSync("cc", ["-O1", "-Wall", "-Wextra", "-Werror", "-std=gnu11", "-DTG_HOST", "-I", resolve(HERE, "../../../device/sdk"),
    "-I", resolve(HERE, "../gen"), "-I", SRC, "-o", BIN, ...units]);
});
after(() => rmSync(TMP, { recursive: true, force: true }));

interface Env { root: string; src: string; sd: string; run: string; mounts: string; env: NodeJS.ProcessEnv }

let seq = 0;
/** A source tree, an SD card folder (mounted unless told otherwise) and a run dir. */
function fake(opts: { sd?: "rw" | "ro" | "none" } = {}): Env {
  const root = join(TMP, `r${seq++}`);
  const src = join(root, "src"), sd = join(root, "sd"), run = join(root, "run");
  for (const d of [src, sd, run]) mkdirSync(d, { recursive: true });
  const mounts = join(root, "mounts");
  const lines = ["/dev/root / ext4 ro,seclabel 0 0"];
  if (opts.sd !== "none") lines.push(`/dev/block/vold/public:179,65 ${sd} vfat ${opts.sd ?? "rw"},nosuid 0 0`);
  writeFileSync(mounts, lines.join("\n") + "\n");
  const env = { ...process.env, TG_RUN_DIR: run, TG_DUMP_SD: sd, TG_DUMP_MOUNTS: mounts, TG_DUMP_SOURCES: src };
  return { root, src, sd, run, mounts, env };
}

function run(e: Env, kind: string, env: NodeJS.ProcessEnv = {}) {
  const r = spawnSync(BIN, [kind], { env: { ...e.env, ...env }, encoding: "utf8" });
  return { code: r.status, stderr: r.stderr };
}

const status = (e: Env) => Object.fromEntries(readFileSync(join(e.run, "status"), "utf8").trim().split("\n")
  .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
const dumps = (e: Env) => readdirSync(join(e.sd, contract.dump.dir)).sort();
const today = () => execFileSync("date", ["+%F"], { encoding: "utf8" }).trim();

/** major:minor of the filesystem a path is on, as glibc splits st_dev */
function majmin(path: string): string {
  const dev = statSync(path, { bigint: true }).dev;
  const major = ((dev >> 8n) & 0xfffn) | ((dev >> 32n) & ~0xfffn);
  const minor = (dev & 0xffn) | ((dev >> 12n) & ~0xffn);
  return `${major}:${minor}`;
}

test("the manifest is valid and has the two buttons", () => {
  const m = validateManifest(JSON.parse(readFileSync(resolve(HERE, "../mod.json"), "utf8")));
  assert.deepEqual(m.menu?.map((x) => [x.label, x.args, x.kind]), [["rootFS", ["rootfs"], "action"], ["raw", ["raw"], "action"]]);
});

test("without an argument it only says how to use it", () => {
  const e = fake();
  assert.equal(run(e, "bogus").code, 2);
  assert.equal(existsSync(join(e.run, "status")), false);
});

test("no SD card: nothing is written and the status says so", () => {
  const e = fake({ sd: "none" });
  assert.equal(run(e, "rootfs").code, 1);
  assert.equal(status(e).value, "No SD card");
  assert.equal(status(e).tone, "red");
  assert.equal(status(e).pid, undefined, "the result stays after the program");
  assert.equal(existsSync(join(e.sd, contract.dump.dir)), false);
});

test("a read-only SD card is refused", () => {
  const e = fake({ sd: "ro" });
  assert.equal(run(e, "raw").code, 1);
  assert.equal(status(e).value, "SD card read-only");
  assert.equal(existsSync(join(e.sd, contract.dump.dir)), false);
});

test("rootfs: a tar of the tree in dump/<date>_rootfs, which tar extracts as it was", () => {
  const e = fake();
  const big = randomBytes(2_500_123);
  mkdirSync(join(e.src, "etc/deep"), { recursive: true });
  writeFileSync(join(e.src, "etc/big.bin"), big);
  writeFileSync(join(e.src, "etc/empty"), "");
  writeFileSync(join(e.src, "etc/deep/a.txt"), "a\n");
  linkSync(join(e.src, "etc/deep/a.txt"), join(e.src, "etc/hard.txt"));
  const long = "n".repeat(120);
  writeFileSync(join(e.src, "etc/deep", long), "long name\n");
  symlinkSync("deep/a.txt", join(e.src, "etc/link"));
  symlinkSync(`/${"t".repeat(150)}`, join(e.src, "etc/longlink"));
  execFileSync("mkfifo", [join(e.src, "fifo")]);
  // a source on the same filesystem as an earlier one is not stored twice
  const r = run(e, "rootfs", { TG_DUMP_SOURCES: `${e.src},${join(e.src, "etc")}` });
  assert.equal(r.code, 0, r.stderr);

  assert.deepEqual(dumps(e), [`${today()}_rootfs`]);
  const dir = join(e.sd, contract.dump.dir, `${today()}_rootfs`);
  assert.deepEqual(readdirSync(dir).sort(), ["info.txt", "rootfs.tar"]);
  assert.match(readFileSync(join(dir, "info.txt"), "utf8"), /^kind=rootfs\n/);
  assert.equal(status(e).value, "Saved");
  assert.equal(status(e).tone, "green");
  assert.match(status(e).detail, new RegExp(`^dump/${today()}_rootfs, `));

  // the archive keeps the sources' paths: "/" is ".", "/system" is "./system", this tree is ".<src>"
  const names = execFileSync("tar", ["-tf", join(dir, "rootfs.tar")], { encoding: "utf8" }).trim().split("\n");
  assert.equal(names.filter((n) => n === `.${e.src}/etc/`).length, 1);
  const out = join(e.root, "out");
  mkdirSync(out);
  execFileSync("tar", ["-xf", join(dir, "rootfs.tar"), "-C", out]);
  const x = (p: string) => join(out, e.src, p);
  assert.deepEqual(readFileSync(x("etc/big.bin")), big);
  assert.equal(readFileSync(x("etc/empty"), "utf8"), "");
  assert.equal(readFileSync(x(`etc/deep/${long}`), "utf8"), "long name\n");
  assert.equal(readlinkSync(x("etc/link")), "deep/a.txt");
  assert.equal(readlinkSync(x("etc/longlink")), `/${"t".repeat(150)}`);
  assert.equal(statSync(x("etc/hard.txt")).ino, statSync(x("etc/deep/a.txt")).ino);
  assert.ok(lstatSync(x("fifo")).isFIFO());
});

test("raw: the block device byte for byte, split into parts where the card ends a file", () => {
  const e = fake();
  const sys = join(e.root, "sys"), dev = join(e.root, "dev");
  mkdirSync(join(sys, "dev/block", majmin(e.src)), { recursive: true });
  // as the goggles name their dm-verity root: relative to /dev, not /dev/block
  writeFileSync(join(sys, "dev/block", majmin(e.src), "uevent"), "MAJOR=1\nDEVNAME=block/dm-7\nDEVTYPE=disk\n");
  mkdirSync(join(dev, "block"), { recursive: true });
  const image = randomBytes(3 * 1024 * 1024 + 123);
  writeFileSync(join(dev, "block/dm-7"), image);
  mkdirSync(join(e.sd, contract.dump.dir));
  mkdirSync(join(e.sd, contract.dump.dir, `.old_raw${contract.dump.partial}`));
  writeFileSync(join(e.sd, contract.dump.dir, `.old_raw${contract.dump.partial}`, "x.img"), "half");
  const env = { TG_DUMP_SYS: sys, TG_DUMP_DEV: dev, TG_DUMP_PART_MAX: "1000000" };

  const r = run(e, "raw", env);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(dumps(e), [`${today()}_raw`], "the leftover of an interrupted dump is gone");
  const dir = join(e.sd, contract.dump.dir, `${today()}_raw`);
  const parts = readdirSync(dir).filter((f) => f.endsWith(".img") || /\.img\.\d{3}$/.test(f)).sort();
  assert.equal(parts.length, 4);
  assert.ok(parts.every((p) => /\.img\.00[0-3]$/.test(p)), parts.join(" "));
  assert.deepEqual(Buffer.concat(parts.map((p) => readFileSync(join(dir, p)))), image);
  assert.match(readFileSync(join(dir, "info.txt"), "utf8"), /device=block\/dm-7 node=\S+\/dev\/block\/dm-7 /);

  // the same day again: a second folder, the first one stays
  assert.equal(run(e, "raw", { ...env, TG_DUMP_PART_MAX: "" }).code, 0);
  assert.deepEqual(dumps(e), [`${today()}_raw`, `${today()}_raw-2`]);
  const one = readdirSync(join(e.sd, contract.dump.dir, `${today()}_raw-2`)).filter((f) => f.endsWith(".img"));
  assert.equal(one.length, 1);
  assert.deepEqual(readFileSync(join(e.sd, contract.dump.dir, `${today()}_raw-2`, one[0])), image);
});

test("raw without a block device fails and leaves no partial folder", () => {
  const e = fake();
  const r = run(e, "raw", { TG_DUMP_SYS: join(e.root, "nosys"), TG_DUMP_DEV: join(e.root, "nodev") });
  assert.equal(r.code, 1);
  assert.equal(status(e).value, "Nothing to dump");
  assert.deepEqual(dumps(e), []);
});

test("one dump at a time: a second start leaves the running one's status alone", () => {
  const e = fake();
  writeFileSync(join(e.run, "status"), "tone=blue\nvalue=raw 40%\n");
  const r = spawnSync("flock", [join(e.run, contract.dump.lock), BIN, "rootfs"], { env: e.env, encoding: "utf8" });
  assert.equal(r.status, 1, r.stderr);
  assert.equal(status(e).value, "raw 40%");
});
