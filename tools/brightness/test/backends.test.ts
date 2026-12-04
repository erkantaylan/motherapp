// The two backends: libddcutil in a worker thread (the real library when installed, and a fake
// worker for blocking/hanging calls), and the ddcutil command (a fake ddcutil on PATH).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { CliBackend } from "../src/cliBackend.ts";
import { LibBackend } from "../src/libBackend.ts";
import { selectBackend } from "../src/select.ts";
import { MACHINE_MONITORS, fakeDdcutil, installedLibddcutil } from "./fakes.ts";

const fakeWorker = new URL("./fake-worker.ts", import.meta.url);
const brightctl = fileURLToPath(new URL("../brightctl.ts", import.meta.url));
// Which libddcutil generations this machine has: libddcutil.so.5 (2.x), libddcutil.so.4 (1.4), both or none.
const installed = installedLibddcutil();
const noLib = installed.length === 0 && "no libddcutil is installed (libddcutil5 or libddcutil4)";
/** What `description` must look like for a soname: the 2.x API for .so.5, 1.4 for .so.4. */
const versionOf = (soname: string) => (soname.endsWith(".so.5") ? /^libddcutil 2\.\d+\.\d/ : /^libddcutil 1\.4\.\d/);

async function detectTwice(b: LibBackend): Promise<void> {
  for (const redetect of [false, true]) {
    const found = await b.detect(redetect);
    assert.ok(Array.isArray(found));
    for (const m of found) {
      assert.equal(typeof m.bus, "number");
      for (const k of ["mfg", "model", "serial"] as const) assert.equal(typeof m[k], "string", `${k} of bus ${m.bus}`);
    }
  }
  await assert.rejects(b.read(999), (e: Error & { gone?: boolean }) => e.gone === true && /not reachable any more/.test(e.message));
}

// Must pass with and without monitors attached (cloud: none; the user's machine: two), and must
// never write to a real monitor: it only detects and reads a bus that doesn't exist.
test("real libddcutil (the newest installed: .so.5, else .so.4) loads through koffi in the worker and detects without throwing", { skip: noLib }, async () => {
  const b = await LibBackend.start();
  try {
    assert.match(b.description, versionOf(installed[0]!));
    await detectTwice(b);
  } finally {
    await b.close();
  }
  // A second worker in the same process: libddcutil 2.x is already initialized by then
  // (ddca_init answers DDCRC_INVALID_OPERATION), which must not count as a failure.
  const again = await LibBackend.start();
  try {
    assert.equal(again.description, b.description);
    await detectTwice(again);
  } finally {
    await again.close();
  }
});

test("libraries are tried in order: one that is missing is skipped for the next", { skip: noLib }, async () => {
  const b = await LibBackend.start({ sonames: ["libddcutil-missing.so.5", installed[0]!] });
  try {
    assert.match(b.description, versionOf(installed[0]!));
  } finally {
    await b.close();
  }
});

// Each generation in a process of its own (never two libddcutils in one). BRIGHTCTL_BACKEND=lib
// fails instead of falling back, so a clean exit means this library detected and read (reads only).
for (const soname of installed) {
  test(`brightctl --direct on ${soname}: detects and reads, stdout is only the JSON`, async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ma-ddc-"));
    try {
      const env = { ...process.env, BRIGHTCTL_BACKEND: "lib", BRIGHTCTL_LIBDDCUTIL: soname, XDG_STATE_HOME: path.join(tmp, "state"), XDG_CONFIG_HOME: path.join(tmp, "config") };
      const r = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", brightctl, "list", "--json", "--direct"], { env, encoding: "utf8", timeout: 60_000 });
      if (r.status === 0) {
        const rows = JSON.parse(r.stdout) as { id: string; bus: number; present: boolean }[];
        assert.ok(rows.length > 0);
        for (const row of rows) assert.equal(typeof row.bus, "number");
      } else {
        // No monitors (cloud): the library loaded and found none, which is an error for `list`.
        assert.match(r.stderr, /No monitors with DDC\/CI found/);
        assert.equal(r.stdout, "");
      }
      assert.doesNotMatch(r.stderr, /cannot load libddcutil/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
}

test("a library that can't be loaded rejects start with the reason", async () => {
  await assert.rejects(LibBackend.start({ sonames: ["libddcutil-does-not-exist.so.4"] }), /libddcutil-does-not-exist\.so\.4: cannot open shared object file/);
  await assert.rejects(
    LibBackend.start({ sonames: ["libddcutil-missing.so.5", "libddcutil-missing.so.4"] }),
    /^Error: libddcutil-missing\.so\.5: cannot open shared object file: No such file or directory; libddcutil-missing\.so\.4: cannot open shared object file: No such file or directory$/,
  );
  await assert.rejects(LibBackend.start({ sonames: ["fatal.so"], workerUrl: fakeWorker }), /cannot open shared object file/);
});

// libddcutil 2.x refuses to initialize with an invalid ddcutilrc (1.4 ignores the bad line):
// the tool falls back, and the warning says what is wrong instead of asking for a package.
test("libddcutil 2.x that can't be initialized: fallback with the reason, no install hint", { skip: !installed.includes("libddcutil.so.5") && "libddcutil5 is not installed" }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ma-ddc-"));
  try {
    const f = fakeDdcutil(tmp, MACHINE_MONITORS);
    fs.mkdirSync(path.join(tmp, "config", "ddcutil"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "config", "ddcutil", "ddcutilrc"), "[libddcutil]\noptions: --no-such-option\n");
    const env = { ...process.env, BRIGHTCTL_LIBDDCUTIL: "libddcutil.so.5", BRIGHTCTL_DDCUTIL: f.command, XDG_STATE_HOME: path.join(tmp, "state"), XDG_CONFIG_HOME: path.join(tmp, "config") };
    const r = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", brightctl, "list", "--direct"], { env, encoding: "utf8", timeout: 60_000 });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, "Acer X34 P   DP-2   52%\nMSI G274QPF  DP-1   48%\n", "read through the fake ddcutil");
    assert.match(r.stderr, /warning: libddcutil could not be loaded \(libddcutil\.so\.5: ddca_init: DDCRC_CONFIG_ERROR .*--no-such-option\), so the slower ddcutil command is used instead\. Fix that and restart the brightness tool\./);
    assert.doesNotMatch(r.stderr, /Install the/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("blocking libddcutil calls run off the main thread: timers keep firing meanwhile", async () => {
  const b = await LibBackend.start({ workerUrl: fakeWorker });
  try {
    assert.equal(b.description, "libddcutil 1.4.1-fake");
    const t0 = Date.now();
    const slow = b.read(9); // blocks the worker thread for 300 ms
    let ticks = 0;
    const timer = setInterval(() => ticks++, 10);
    const r = await slow;
    clearInterval(timer);
    assert.deepEqual(r, { current: 9, max: 100 });
    assert.ok(Date.now() - t0 >= 280);
    assert.ok(ticks >= 10, `main thread kept running (${ticks} ticks)`);
    assert.deepEqual(await b.read(1), { current: 48, max: 100 });
    await assert.rejects(b.write(1, 10), { message: "no answer over DDC/CI, is it switched on? (DDCRC_RETRIES)" });
  } finally {
    await b.close();
  }
});

test("a stuck worker is replaced after hangMs; later calls work again", async () => {
  const b = await LibBackend.start({ workerUrl: fakeWorker, hangMs: 200 });
  try {
    const t0 = Date.now();
    await assert.rejects(b.read(8), /libddcutil stopped answering/);
    assert.ok(Date.now() - t0 < 2000);
    assert.deepEqual(await b.read(1), { current: 48, max: 100 }, "a fresh worker answers");
  } finally {
    await b.close();
  }
});

test("ddcutil CLI backend: detect, read, write, errors and timeouts against a fake ddcutil", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ma-ddc-"));
  try {
    const f = fakeDdcutil(tmp, MACHINE_MONITORS);
    const b = new CliBackend({ command: f.command });
    assert.equal(await b.probe(), undefined);
    assert.equal(b.description, "ddcutil 1.4.1 command");
    const found = await b.detect(false);
    assert.deepEqual(found.map((m) => [m.bus, m.connector, m.model, m.serial]), [
      [1, "DP-1", "MSI G274QPF", "CC2H683C00058"],
      [3, "DP-2", "Acer X34 P", "#ASM1Buw5LKnd"],
    ]);
    assert.deepEqual(await b.read(3), { current: 52, max: 100 });
    await b.write(3, 61);
    assert.equal(f.value(3), 61);
    assert.deepEqual(f.calls().slice(-3), ["detect --brief", "--bus 3 getvcp 10", "--bus 3 setvcp 10 61"]);

    f.patch(1, { off: true });
    await assert.rejects(b.read(1), (e: Error & { gone?: boolean }) => !e.gone && /is it switched on\?/.test(e.message));
    assert.deepEqual((await b.detect(true)).map((m) => m.bus), [3], "an off monitor shows up as an invalid display");
    f.unplug(3);
    await assert.rejects(b.write(3, 10), (e: Error & { gone?: boolean }) => e.gone === true);

    const slow = new CliBackend({ command: f.command, timeoutMs: 100 });
    process.env.FAKE_DDC_DELAY_MS = "1000";
    try {
      await assert.rejects(slow.read(1), /no answer: ddcutil took longer than 0.1 s/);
    } finally {
      delete process.env.FAKE_DDC_DELAY_MS;
    }

    const missing = new CliBackend({ command: path.join(tmp, "nope", "ddcutil") });
    assert.match(String(await missing.probe()), /not found \(install the ddcutil package\)/);
    await assert.rejects(missing.detect(false), /not found/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("fallback: when libddcutil can't be loaded, the ddcutil command is used, with a warning", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ma-ddc-"));
  try {
    const f = fakeDdcutil(tmp, MACHINE_MONITORS);
    const sel = await selectBackend({ ...process.env, BRIGHTCTL_LIBDDCUTIL: "libddcutil-missing.so.4", PATH: `${f.bin}:${process.env.PATH}` });
    assert.equal(sel.backend.kind, "ddcutil");
    assert.equal(
      sel.warning,
      "libddcutil could not be loaded (libddcutil-missing.so.4: cannot open shared object file: No such file or directory), so the slower ddcutil command is used instead. " +
        "Install the libddcutil5 package (on Ubuntu 24.04: libddcutil4) and restart the brightness tool.",
    );
    assert.equal((await sel.backend.detect(false)).length, 2);

    const none = await selectBackend({ BRIGHTCTL_LIBDDCUTIL: "libddcutil-missing.so.4", BRIGHTCTL_DDCUTIL: path.join(tmp, "nope") });
    assert.match(none.warning!, /The fallback doesn't work either: .*not found/);

    const forced = await selectBackend({ BRIGHTCTL_BACKEND: "cli", BRIGHTCTL_DDCUTIL: f.command });
    assert.equal(forced.backend.kind, "ddcutil");
    assert.equal(forced.warning, undefined);
    await assert.rejects(selectBackend({ BRIGHTCTL_BACKEND: "lib", BRIGHTCTL_LIBDDCUTIL: "libddcutil-missing.so.4" }), /cannot load libddcutil: libddcutil-missing\.so\.4: cannot open/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
