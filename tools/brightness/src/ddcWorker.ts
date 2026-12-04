// Worker thread that owns libddcutil. Every libddcutil call blocks (a brightness read takes
// 44 ms with 2.2.5 and 144 ms with 1.4.1 on the machine, an absent monitor can take seconds
// of retries), so they all run here, one at a time, on this one thread: libddcutil keeps
// per-thread state (output redirection, the verify setting, which thread opened a display),
// so a single owning thread is the safe use. The serve loop on the main thread stays free to
// answer the core.
//
// A display is opened for each call and closed again straight after it. libddcutil 2.x holds
// an exclusive flock on /dev/i2c-N while a display is open, so a handle kept open would lock
// the ddcutil command and every other DDC/CI program out of that monitor. Opening and
// closing take about 0.03 ms each (measured on 1.4.1 and 2.2.5).
//
// Messages in:  { id, op: "detect", redetect } | { id, op: "read", bus } | { id, op: "write", bus, raw } | { id, op: "close" }
// Messages out: { type: "ready", version } | { type: "fatal", message } | { id, ok: true, result } | { id, ok: false, error }
import { parentPort, workerData } from "node:worker_threads";
import { DdcaError, VCP_BRIGHTNESS, loadDdca } from "./ddca.ts";
import type { Ddca } from "./ddca.ts";
import type { MonitorInfo } from "./backend.ts";
import { connectorForBus } from "./sysfs.ts";

export interface WorkerError {
  message: string;
  status?: number;
  rcName?: string;
}

export type WorkerRequest =
  | { id: number; op: "detect"; redetect: boolean }
  | { id: number; op: "read"; bus: number }
  | { id: number; op: "write"; bus: number; raw: number }
  | { id: number; op: "close" };

export type WorkerMessage =
  | { type: "ready"; version: string }
  | { type: "fatal"; message: string }
  | { type?: undefined; id: number; ok: true; result: unknown }
  | { type?: undefined; id: number; ok: false; error: WorkerError };

const port = parentPort!;
const opts = (workerData ?? {}) as { sonames?: string[]; drmRoot?: string };

let ddca: Ddca;
try {
  ddca = loadDdca(opts.sonames);
} catch (e) {
  port.postMessage({ type: "fatal", message: (e as Error).message } satisfies WorkerMessage);
  process.exit(0);
}

/** Display refs of the last detection, by I2C bus. */
const drefs = new Map<number, bigint>();

function detect(redetect: boolean): MonitorInfo[] {
  if (redetect) {
    drefs.clear();
    ddca.redetect(); // invalidates every display ref
  }
  const found = ddca.listDisplays().filter((d) => d.ioMode === 0); // DDCA_IO_I2C
  drefs.clear();
  const out: MonitorInfo[] = [];
  for (const d of found) {
    drefs.set(d.bus, d.dref);
    const info: MonitorInfo = { bus: d.bus, mfg: d.mfg, model: d.model, serial: d.serial };
    const connector = connectorForBus(d.bus, opts.drmRoot);
    if (connector) info.connector = connector;
    out.push(info);
  }
  return out;
}

/** Opens the display on `bus`, runs one call on it, and closes it again whatever happened. */
function withDisplay<T>(bus: number, fn: (dh: bigint) => T): T {
  const dref = drefs.get(bus);
  if (dref === undefined) throw Object.assign(new Error(`no display on /dev/i2c-${bus} in the last detection`), { status: -3020, rcName: "DDCRC_INVALID_DISPLAY" });
  const dh = ddca.open(dref);
  try {
    return fn(dh);
  } finally {
    try {
      ddca.close(dh);
    } catch {
      // the handle is dropped either way
    }
  }
}

function run(req: WorkerRequest): unknown {
  switch (req.op) {
    case "detect":
      return detect(req.redetect);
    case "read":
      return withDisplay(req.bus, (dh) => ddca.getVcp(dh, VCP_BRIGHTNESS));
    case "write":
      withDisplay(req.bus, (dh) => ddca.setVcp(dh, VCP_BRIGHTNESS, req.raw));
      return null;
    case "close":
      // Nothing is held open between calls. The answer tells the main thread that every
      // call posted before this one has finished.
      return null;
  }
}

port.on("message", (req: WorkerRequest) => {
  try {
    port.postMessage({ id: req.id, ok: true, result: run(req) } satisfies WorkerMessage);
  } catch (e) {
    const err = e as Error & { status?: number; rcName?: string };
    const error: WorkerError = { message: err.message };
    if (e instanceof DdcaError) {
      error.status = e.status;
      error.rcName = e.rcName;
    } else if (typeof err.status === "number") {
      error.status = err.status;
      if (err.rcName) error.rcName = err.rcName;
    }
    port.postMessage({ id: req.id, ok: false, error } satisfies WorkerMessage);
  }
});

port.postMessage({ type: "ready", version: ddca.version } satisfies WorkerMessage);
