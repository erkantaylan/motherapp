# libddcutil 2.x support in the brightness tool (2026-12-04, sub-agent on the machine)

The machine was upgraded in place to Ubuntu 26.04.1, which has ddcutil 2.2.5: the library is
`libddcutil.so.5` (package `libddcutil5`) and `libddcutil4` is gone from the archive. The tool
only knew `libddcutil.so.4` and fell back to the `ddcutil` command. `tools/brightness/src/ddca.ts`
now binds both generations and tries `.so.5`, then `.so.4`, then the command. Follows
[2026-10-20-brightness-tool.md](2026-10-20-brightness-tool.md); several of its "not verified
without real monitors" items are answered below.

Tested on the machine with both libraries installed from packages (libddcutil5 2.2.5-1 and the
hand-installed libddcutil4 1.4.1-1build2), on the MSI G274QPF (`/dev/i2c-4`) and the Acer X34 P
(`/dev/i2c-6`).

## Lessons

- [both] **Headers and source without root:** `apt-get download libddcutil-dev libddcutil5` +
  `dpkg-deb -x` for the headers. `apt-get source` needs `deb-src` lines, but the orig tarballs
  are plain files in the pool: `http://<mirror>/ubuntu/pool/universe/d/ddcutil/ddcutil_2.2.5.orig.tar.gz`
  (and `ddcutil_1.4.1.orig.tar.gz`). Reading `src/libmain/api_base.c` and `src/base/core.h`
  answered what the headers don't say (everything below marked "source").
- [both] **2.x needs `ddca_init()` before anything else**, and that call detects the displays
  (0.8 s here), so loading the library now takes as long as a detection; `LibBackend`'s start
  timeout went from 10 s to 20 s. `ddca_init` exists in every 2.x; `ddca_init2` (2.1+) is the
  same call plus a message list. A second `ddca_init` in the same process returns
  `DDCRC_INVALID_OPERATION` with detail "libddcutil already initialized": a replacement worker
  must accept that. Which API a library has is decided by whether it exports `ddca_init`.
- [both] **`DDCA_Display_Info` differs by 4 bytes in the middle.** 2.x dropped the ADL member
  of the union in `DDCA_IO_Path` (8 → 4 bytes), so `usb_bus` … `vcp_version` sit 4 bytes
  earlier, while the struct is 200 bytes with `dref` at 192 in both. Size and `dref` offset
  alone would have passed a check. `listDisplays()` now checks the `DDIN` marker and that
  `edid_bytes` starts with the EDID header `00 FF FF FF FF FF FF 00` (both libraries only list
  displays with a valid EDID header), which fails on the wrong layout. Also `DDCA_IO_USB` is 1
  in 2.x (2 in 1.4), and a 2.2 `DDCA_Display_Ref` is a small id (1, 2, 3 …), not a pointer.
- [both] **Never pass NULL to `ddca_set_fout()` / `ddca_set_ferr()` on 2.x.** The header says
  NULL suppresses output, but the `MSG_W_SYSLOG` macro (source) calls `fprintf(ferr(), …)` or
  `fprintf(fout(), …)` with no NULL check: `ddca_set_ferr(NULL)` followed by `ddca_init` died
  with SIGSEGV here (the Acer triggers a warning during detection), and a NOTICE such as
  "Extended delay as recovery from DDC NULL Response" would do the same through `fout`. The
  2.x path leaves both streams alone and relies on `stdio.ts` (fd 1 → stderr); 1.4 still gets
  `ddca_set_fout(NULL)`.
- [both] **2.x locks the bus across processes.** `ddca_open_display2` takes an exclusive
  `flock` on `/dev/i2c-N` and keeps it until `ddca_close_display` (source, and measured: with
  a handle held open, `ddcutil --bus 4 getvcp 10` in another terminal waited 3 s and printed
  "flock() for /dev/i2c-4 failed"). The worker used to keep handles open for ever, so it now
  opens and closes a display around every call, for both generations: open and close take
  0.03 ms each. `wait=true` on 2.x makes the open wait up to 3 s for another program's lock,
  then `DDCRC_FLOCKED`; on 1.4 `wait` means waiting on a mutex without limit, so it stays false.
- [both] **The error-detail decoding in the old binding crashed.** It read the `char *detail`
  field as `void *` and then decoded a `const char *` *at* that address, i.e. treated the text
  as a pointer: SIGSEGV on the first libddcutil error that carries a detail record. Never hit
  before because no real call had failed. Right form: `koffi.decode(erec, 8, "const char *")`.
  A segfault in the worker takes the whole serve process down, so test FFI error paths on purpose.
- [both] **An invalid `ddcutilrc` makes 2.x refuse to initialize** (`DDCRC_CONFIG_ERROR`, detail
  "Invalid option string: …"); 1.4 prints "Ignoring invalid configuration file option string"
  and carries on. The tool then falls back to the command and the warning quotes the reason
  and says "Fix that" instead of "Install the … package". The config file
  (`$XDG_CONFIG_HOME/ddcutil/ddcutilrc`, section `[libddcutil]`) is honoured on purpose, as
  1.4 always did; it is also the handle for tests: `options: --stats` makes either library
  print on C stdout.
- [both] **Trace output is no proof that stdout is clean.** 2.x checks whether fd 1 is a
  socket (source: `detect_stdout_stderr_redirection`) and then sends traces to syslog only. A
  Node child's "pipe" is a socketpair, so `--trcfunc …` prints in a terminal and nothing under
  the core. `--stats` output (printed when the process exits) does arrive. C stdout is
  block-buffered when it isn't a terminal, so such output reaches the log late, often only at exit.
- [local] **Read times through the library:** 44 ms per brightness read with 2.2.5, 144 ms with
  1.4.1, against ~0.5 s for the command. Detection: 0.7–0.8 s with 2.2.5, 1.0 s with 1.4.1.
- [local] **What the Acer does on 2.x:** at every detection libddcutil prints "busno=6. Monitor
  apparently returns -EIO for unsupported features. This cannot be relied on." on stderr (the
  `ddcutil` command prints the same line). It lands in the motherapp log at level error from
  `src: stderr` once per start and once per re-detect. It is harmless.
- [local] The connector lookup in `sysfs.ts` finds nothing on this machine: the NVIDIA
  connectors in `/sys/class/drm` have neither a `ddc` link nor an `i2c-N` entry. So with either
  library the rows show `i2c-4` / `i2c-6`, while the command fallback shows `DP-1` / `DP-2`
  (ddcutil matches connectors by EDID). 2.2.1+ has `ddca_get_display_info2()` with a
  `drm_card_connector` field that would fix this for 2.x. Not done here.
- [local] The I2C bus numbers changed with the upgrade (MSI 1 → 4, Acer 3 → 6). Row keys come
  from the EDID, so the saved state still matched. `machine-facts/collect.sh` still times
  `--bus 1` and `--bus 3`.
- [local] `node` on PATH is 22 (nvm); the service and `make verify` need 24:
  `PATH=/usr/bin:$PATH npm test`.
- [local] libddcutil 2.x logs "Starting libddcutil. library built …" to syslog from its
  constructor whatever `ddca_init` is told (the tool passes `DDCA_SYSLOG_NEVER`), so that one
  line shows up in `journalctl --user -u motherapp` at every start of the tool. It also keeps
  its sleep statistics in `~/.cache/ddcutil/dsa`, like the command does.
- [local] `tools/tmux/test/real-tmux.test.ts` fails two tests on this machine (tmux 3.6): the
  session path comes back as the test runner's cwd instead of the test's temp directory, and
  the next test then sees the leftover sessions. Same failure on an untouched
  `git archive HEAD` copy, so `make verify` is red here for a reason that has nothing to do
  with brightness. Cause not looked into.

## Answers to the 2026-10-20 "not verified" list

- Real DDC/CI calls through libddcutil work on both monitors, with 2.2.5 and with 1.4.1:
  detect and read on both, and three writes, each 42 → 43 and straight back: the MSI with
  2.2.5 (`brightctl --direct`), the Acer with 2.2.5 (through the running service), the MSI
  with 1.4.1 (`BRIGHTCTL_LIBDDCUTIL=libddcutil.so.4 brightctl --direct`).
- `ddca_enable_verify(false)`: the monitors apply the value; a read in another process right
  after each write (`ddcutil getvcp 10`, or a second `brightctl --direct get`) returned it.
- EDID serials as libddcutil reports them: `CC2H683C00058` and `#ASM1Buw5LKnd`, so the keys
  are the same as with the command.

## Open

- Status codes of a switched-off or unplugged monitor are still unobserved, on both libraries.
  2.x adds `DDCRC_DISCONNECTED` (mapped to "not reachable any more"), `DDCRC_DPMS_ASLEEP` ("no
  answer") and `DDCRC_FLOCKED` ("busy"); the mapping is still a guess.
- If the worker is terminated while a libddcutil call is in flight (the `hangMs` path), the
  `finally` that closes the display doesn't run. On 2.x the display then stays locked inside
  the process until the tool restarts. Not reproduced, only read from the code.
- libddcutil 2.0.x / 2.1.x were not tested, only 2.2.5. The 2.2.5 header documents
  `ddca_init` as "since 2.0.0"; nothing else was checked for those versions.
- The command fallback with ddcutil 2.2.5: `detect --brief` and `getvcp 10` were seen to parse
  (through the invalid-ddcutilrc fallback); `setvcp` through the fallback was not tried.
