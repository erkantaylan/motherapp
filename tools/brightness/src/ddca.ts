// koffi bindings for the part of libddcutil the brightness tool uses. Two generations of the
// library are supported, tried in this order:
//
//   libddcutil.so.5  ddcutil 2.x  package libddcutil5  (Ubuntu 26.04 has 2.2.5)
//   libddcutil.so.4  ddcutil 1.4  package libddcutil4  (Ubuntu 24.04 has 1.4.1)
//
// Types, prototypes and status codes are copied from the real headers (ddcutil_types.h,
// ddcutil_c_api.h, ddcutil_status_codes.h in libddcutil-dev 2.2.5-1 and 1.4.1-1build2), not
// from memory. What differs between the two, as far as this tool goes:
//
//   - 2.x must be initialized with ddca_init() before any other call; that call also detects
//     the displays. 1.4 has no such function and initializes itself when loaded. Which API a
//     loaded library has is decided by whether it exports ddca_init, not by its file name.
//   - DDCA_IO_Path lost its ADL member in 2.x, so the union in it is 4 bytes instead of 8 and
//     every later field of DDCA_Display_Info sits 4 bytes earlier (the struct is 200 bytes and
//     `dref` is at offset 192 in both, which hides the difference).
//   - 2.x takes an exclusive flock on /dev/i2c-N for as long as a display is open, so an open
//     handle locks every other ddcutil program out (ddcWorker.ts closes after each call).
//   - In 2.x ddca_set_fout(NULL) / ddca_set_ferr(NULL) are not safe: its message macro calls
//     fprintf() on the stream without a NULL check and the process dies with SIGSEGV. The
//     streams are left alone there; stdio.ts has already pointed fd 1 at stderr.
//   - ddca_enable_report_ddc_errors() is gone in 2.x; five status codes were added.
//
// Every call is synchronous and can block for seconds on a slow or absent monitor, so this
// module is only imported by the worker thread (ddcWorker.ts), never by the serve loop.
import { createRequire } from "node:module";

/** Libraries to try, newest first. */
export const SONAMES: readonly string[] = ["libddcutil.so.5", "libddcutil.so.4"];
export const VCP_BRIGHTNESS = 0x10;

/** DDCRC_* codes from ddcutil_status_codes.h (RCRANGE_DDC_START = 3000). -3028 and up are 2.x only. */
export const DDCRC = {
  OK: 0,
  DDC_DATA: -3001,
  NULL_RESPONSE: -3002,
  RETRIES: -3007,
  REPORTED_UNSUPPORTED: -3005,
  DETERMINED_UNSUPPORTED: -3012,
  ARG: -3013,
  INVALID_OPERATION: -3014,
  INVALID_DISPLAY: -3020,
  VERIFY: -3023,
  NOT_FOUND: -3024,
  LOCKED: -3025,
  ALREADY_OPEN: -3026,
  DISCONNECTED: -3029,
  DPMS_ASLEEP: -3030,
  FLOCKED: -3031,
} as const;

const EDID_HEADER = [0x00, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x00];

// ddca_init() arguments (ddcutil_types.h, 2.x).
const DDCA_SYSLOG_NEVER = 0;
const DDCA_INIT_OPTIONS_NONE = 0;

/** One detected display, decoded from DDCA_Display_Info. */
export interface DdcaDisplay {
  dispno: number;
  /** DDCA_IO_I2C = 0 in both generations (USB is 2 in 1.4 and 1 in 2.x). */
  ioMode: number;
  bus: number;
  mfg: string;
  model: string;
  serial: string;
  productCode: number;
  /** EDID bytes 12..15 (binary serial number), 0 when unset. */
  binarySerial: number;
  /** Opaque DDCA_Display_Ref as a BigInt (a pointer in 1.4, a small id in 2.2). Valid until the next redetect. */
  dref: bigint;
}

export interface DdcaValue {
  current: number;
  max: number;
}

export class DdcaError extends Error {
  readonly status: number;
  readonly rcName: string;
  constructor(op: string, status: number, rcName: string, desc: string, detail?: string) {
    super(`${op}: ${rcName}${desc ? ` (${desc})` : ""}${detail && detail !== desc ? `: ${detail}` : ""}`);
    this.name = "DdcaError";
    this.status = status;
    this.rcName = rcName;
  }
}

export interface Ddca {
  /** The library that was loaded, e.g. "libddcutil.so.5". */
  soname: string;
  version: string;
  listDisplays(): DdcaDisplay[];
  redetect(): void;
  open(dref: bigint): bigint;
  close(dh: bigint): void;
  getVcp(dh: bigint, code: number): DdcaValue;
  setVcp(dh: bigint, code: number, value: number): void;
}

type Koffi = typeof import("koffi");
type Lib = ReturnType<Koffi["load"]>;

/**
 * Loads the first of `sonames` that is installed and binds its functions. Throws if koffi or
 * every library is missing, or if the library that loaded can't be initialized (no other
 * library is tried then: two libddcutil generations in one process is asking for trouble).
 */
export function loadDdca(sonames: readonly string[] = SONAMES): Ddca {
  // koffi is a native addon; require it lazily so the CLI fallback works without it.
  const require = createRequire(import.meta.url);
  const koffi = require("koffi") as Koffi;
  const missing: string[] = [];
  for (const name of sonames) {
    let lib: Lib;
    try {
      lib = koffi.load(name);
    } catch (e) {
      // koffi's message doesn't say which library
      missing.push(`${name}: ${(e as Error).message.replace(/^Failed to load shared library: /, "")}`);
      continue;
    }
    try {
      return bind(koffi, lib, name);
    } catch (e) {
      (e as Error).message = `${name}: ${(e as Error).message}`;
      throw e;
    }
  }
  throw new Error(missing.join("; "));
}

function bind(koffi: Koffi, lib: Lib, soname: string): Ddca {
  // Only 2.x has ddca_init (ddca_init2, since 2.1, is the same call plus a message list).
  let init: ((libopts: string | null, syslogLevel: number, opts: number) => number) | undefined;
  try {
    init = lib.func("int ddca_init(const char *libopts, int syslog_level, int opts)") as typeof init;
  } catch {
    init = undefined; // libddcutil 1.4
  }
  const v2 = init !== undefined;

  // typedef struct { uint8_t major, minor; } DDCA_MCCS_Version_Spec;
  const MccsVersion = koffi.struct("DDCA_MCCS_Version_Spec", { major: "uint8_t", minor: "uint8_t" });
  // typedef struct { DDCA_IO_Mode io_mode; union { int i2c_busno; int hiddev_devno; } path; } DDCA_IO_Path;
  // 1.4 has a third union member, `DDCA_Adlno adlno` (struct { int iAdapterIndex; int iDisplayIndex; }).
  const IoPath = koffi.struct("DDCA_IO_Path", {
    io_mode: "int",
    path: v2
      ? koffi.union({ i2c_busno: "int", hiddev_devno: "int" })
      : koffi.union({ i2c_busno: "int", adlno: koffi.struct("DDCA_Adlno", { iAdapterIndex: "int", iDisplayIndex: "int" }), hiddev_devno: "int" }),
  });
  // DDCA_Display_Info (DDCA_EDID_MFG_ID_FIELD_SIZE 4, MODEL_NAME 14, SN_ASCII 14). The same
  // fields in both generations; in 1.4 `OLD` is not defined, so vcp_version_id is absent.
  const DisplayInfo = koffi.struct("DDCA_Display_Info", {
    marker: koffi.array("char", 4, "String"),
    dispno: "int",
    path: IoPath,
    usb_bus: "int",
    usb_device: "int",
    mfg_id: koffi.array("char", 4, "String"),
    model_name: koffi.array("char", 14, "String"),
    sn: koffi.array("char", 14, "String"),
    product_code: "uint16_t",
    edid_bytes: koffi.array("uint8_t", 128, "Array"),
    vcp_version: MccsVersion,
    dref: "void *",
  });
  // typedef struct { int ct; DDCA_Display_Info info[]; } DDCA_Display_Info_List;
  const infoOffset = Math.ceil(koffi.sizeof("int") / DisplayInfo.alignment) * DisplayInfo.alignment;
  // typedef struct { uint8_t mh, ml, sh, sl; } DDCA_Non_Table_Vcp_Value;
  koffi.struct("DDCA_Non_Table_Vcp_Value", { mh: "uint8_t", ml: "uint8_t", sh: "uint8_t", sl: "uint8_t" });

  const f = {
    versionString: lib.func("const char *ddca_ddcutil_version_string(void)"),
    rcName: lib.func("const char *ddca_rc_name(int status_code)"),
    rcDesc: lib.func("const char *ddca_rc_desc(int status_code)"),
    getErrorDetail: lib.func("void *ddca_get_error_detail(void)"),
    freeErrorDetail: lib.func("void ddca_free_error_detail(void *erec)"),
    enableVerify: lib.func("bool ddca_enable_verify(bool onoff)"),
    getInfoList: lib.func("int ddca_get_display_info_list2(bool include_invalid_displays, _Out_ void **dlist_loc)"),
    freeInfoList: lib.func("void ddca_free_display_info_list(void *dlist)"),
    redetect: lib.func("int ddca_redetect_displays(void)"),
    open: lib.func("int ddca_open_display2(void *dref, bool wait, _Out_ void **dh_loc)"),
    close: lib.func("int ddca_close_display(void *dh)"),
    getNonTable: lib.func("int ddca_get_non_table_vcp_value(void *dh, uint8_t feature_code, _Out_ DDCA_Non_Table_Vcp_Value *valrec)"),
    setNonTable: lib.func("int ddca_set_non_table_vcp_value(void *dh, uint8_t feature_code, uint8_t hi_byte, uint8_t lo_byte)"),
  };

  // DDCA_Error_Detail: char marker[4]; int status_code; char *detail; ... (both generations)
  const detailOffset = 8;
  const errorOf = (op: string, rc: number): DdcaError => {
    let detail: string | undefined;
    const erec = f.getErrorDetail() as bigint | null;
    if (erec) {
      try {
        detail = (koffi.decode(erec, detailOffset, "const char *") as string | null) ?? undefined;
      } finally {
        f.freeErrorDetail(erec);
      }
    }
    return new DdcaError(op, rc, (f.rcName(rc) as string | null) ?? `status ${rc}`, (f.rcDesc(rc) as string | null) ?? "", detail);
  };
  const check = (op: string, rc: number): void => {
    if (rc !== 0) throw errorOf(op, rc);
  };

  // Nothing the library prints may reach the process's stdout: it is the JSON-RPC channel to
  // the core. stdio.ts has pointed fd 1 at stderr before this runs, so C output lands in the
  // log; on top of that 1.4 is told to drop its normal output (a per-thread setting, and the
  // worker makes every call from this one thread).
  if (init) {
    // No options of our own and no syslog (what the library reports on stderr is already in
    // the tool's log). The user's ddcutilrc ([libddcutil] section) applies, as it does to
    // 1.4, which reads it when loaded. This call detects the displays, so it takes about as
    // long as a detection.
    const rc = init(null, DDCA_SYSLOG_NEVER, DDCA_INIT_OPTIONS_NONE);
    if (rc !== 0) {
      const e = errorOf("ddca_init", rc);
      // The library is initialized once per process: a worker that replaces an earlier one
      // finds it that way, which is fine.
      if (!(rc === DDCRC.INVALID_OPERATION && /already initialized/.test(e.message))) throw e;
    }
  } else {
    (lib.func("void ddca_set_fout(void *fout)") as (fout: null) => void)(null);
    (lib.func("bool ddca_enable_report_ddc_errors(bool onoff)") as (onoff: boolean) => boolean)(false);
  }
  // Skip the read-back after each write (it doubles the time of a set); the tool re-reads
  // in the background once the writes settle. Per thread as well.
  f.enableVerify(false);

  const str = (s: unknown) => (typeof s === "string" ? s.replace(/\0.*$/s, "").trim() : "");

  return {
    soname,
    version: str(f.versionString()),
    listDisplays() {
      const out: [bigint | null] = [null];
      check("ddca_get_display_info_list2", f.getInfoList(false, out) as number);
      const list = out[0];
      if (!list) return [];
      try {
        const ct = koffi.decode(list, "int") as number;
        const result: DdcaDisplay[] = [];
        for (let i = 0; i < ct; i++) {
          const d = koffi.decode(list, infoOffset + i * DisplayInfo.size, DisplayInfo) as {
            marker: string;
            dispno: number;
            path: { io_mode: number; path: { i2c_busno: number } };
            mfg_id: string;
            model_name: string;
            sn: string;
            product_code: number;
            edid_bytes: number[];
            dref: bigint;
          };
          // Layout check. Every record starts with DDCA_DISPLAY_INFO_MARKER, and libddcutil
          // only lists displays whose EDID has the fixed 8-byte header. The marker catches a
          // wrong record size or list offset; the header catches the 4-byte shift between the
          // 1.4 and 2.x layouts, which would otherwise show up as garbage names and serials.
          const e = d.edid_bytes;
          if (d.marker !== "DDIN" || !EDID_HEADER.every((b, k) => e[k] === b)) {
            throw new Error(`${soname}: DDCA_Display_Info is not laid out as this binding expects`);
          }
          result.push({
            dispno: d.dispno,
            ioMode: d.path.io_mode,
            bus: d.path.path.i2c_busno,
            mfg: str(d.mfg_id),
            model: str(d.model_name),
            serial: str(d.sn),
            productCode: d.product_code,
            binarySerial: ((e[12]! | (e[13]! << 8) | (e[14]! << 16) | (e[15]! << 24)) >>> 0),
            dref: d.dref,
          });
        }
        return result;
      } finally {
        f.freeInfoList(list);
      }
    },
    redetect() {
      check("ddca_redetect_displays", f.redetect() as number);
    },
    open(dref) {
      const out: [bigint | null] = [null];
      // `wait`: in 2.x, wait (at most 3 s) for another program's flock on the bus instead of
      // failing at once. In 1.4 it would wait without limit for another thread, so no.
      check("ddca_open_display2", f.open(dref, v2, out) as number);
      if (!out[0]) throw new Error("ddca_open_display2 returned no handle");
      return out[0];
    },
    close(dh) {
      check("ddca_close_display", f.close(dh) as number);
    },
    getVcp(dh, code) {
      const v = { mh: 0, ml: 0, sh: 0, sl: 0 };
      check("ddca_get_non_table_vcp_value", f.getNonTable(dh, code, v) as number);
      return { current: (v.sh << 8) | v.sl, max: (v.mh << 8) | v.ml };
    },
    setVcp(dh, code, value) {
      const n = Math.max(0, Math.min(0xffff, Math.round(value)));
      check("ddca_set_non_table_vcp_value", f.setNonTable(dh, code, n >> 8, n & 0xff) as number);
    },
  };
}
