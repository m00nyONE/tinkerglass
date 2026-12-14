# Firmware Dump (`fwdump`)

Copies the goggles' root filesystem to the SD card. Its page (More → tinkerglass → Mods →
Firmware Dump) has two buttons:

| Button | Writes | Use |
|---|---|---|
| **rootFS** | `rootfs.tar`: the files of each source filesystem (owners, modes, links, device nodes, SELinux labels as pax `SCHILY.xattr.security.selinux` records) | browse or diff files: `tar -xpf rootfs.tar` (GNU tar: add `--xattrs --selinux` for the labels) |
| **raw** | an image of the block device under each source filesystem, byte for byte (`<mount>.img`: `/` → `root.img`, `/system` → `system.img`) | mount on a PC: `mount -o ro,loop system.img /mnt` |

On the Goggles 3 (01.00.1600) `/` is a ramdisk with no block device and `/system` is the
dm-verity device `dm-0` (about 650 MB): **rootFS** stores both, **raw** writes `system.img`
only, the verified ext4 filesystem without its hash tree.

Each dump goes to `dump/<YYYY-MM-DD>_<rootfs|raw>/` on the card (`-2`, `-3`, … when that
name exists), named after the goggles' clock; `info.txt` next to it says what was read. A dump
is written into a hidden `.<name>.partial` folder and renamed only when it is complete; the
next dump removes what an interrupted one left.

Before it writes anything it checks that an SD card is mounted at `/mnt/media_rw/sdcard0` (in
`/proc/mounts`, a filesystem of its own, not read-only), creates `dump/` if it is missing, and
compares the card's free space with the size of the dump. Where the card's filesystem ends a
file (4 GiB on FAT32), the output continues in numbered parts (`root.img.000`, `.001`, …): join
them with `cat root.img.* > root.img`.

Progress and the result show on the mod's page and its Home row; `run/fwdump/dump.log` (Logs →
Dump) has the details. One dump runs at a time; another press while it runs is ignored.

## What it touches

- Reads only: the filesystems mounted at `/` and `/system` (`contract.json` `dump.sources`),
  each once and without crossing into other mounts (`/data`, `/vendor`, `/proc`, the card
  itself), and for **raw** their block device (found by `st_dev` in `/sys/dev/block`, so the
  dm-verity device under a verified root too). It opens them read-only and never mounts anything.
- Writes only: the `dump/` folder on the card and its own run folder.
- Runs as its own process at the lowest CPU and I/O priority, and drops what it read and wrote
  from the page cache as it goes, so the UI stays responsive.

The dump contains DJI's firmware: keep it to yourself, and never commit any of it to this
repository (AGENTS.md).

## Test

```sh
./tg dev build --only=fwdump
./tg dev push fwdump          # RAM install; the buttons are on its page
./tg logs --mod=fwdump
pnpm test                     # mods/fwdump/test: needs Linux and cc (./tg dev test elsewhere)
```
