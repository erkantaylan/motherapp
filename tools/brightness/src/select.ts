// Picks the backend: libddcutil in a worker thread if it loads, otherwise the ddcutil command
// (with a warning the page shows). Environment overrides, mainly for testing the fallback:
//   BRIGHTCTL_BACKEND=lib|cli     force one backend (lib: fail instead of falling back)
//   BRIGHTCTL_LIBDDCUTIL=<file>   library to load instead of libddcutil.so.5 / libddcutil.so.4
//   BRIGHTCTL_DDCUTIL=<command>   ddcutil command for the fallback
import type { Backend } from "./backend.ts";
import { CliBackend } from "./cliBackend.ts";
import { LibBackend } from "./libBackend.ts";

export interface Selected {
  backend: Backend;
  /** Shown on the page and logged as a warning when set. */
  warning?: string;
}

export async function selectBackend(env: NodeJS.ProcessEnv = process.env): Promise<Selected> {
  const mode = env.BRIGHTCTL_BACKEND;
  const soname = env.BRIGHTCTL_LIBDDCUTIL || undefined; // undefined: libddcutil.so.5, then libddcutil.so.4
  let reason = "";
  if (mode !== "cli") {
    try {
      return { backend: await LibBackend.start(soname ? { sonames: [soname] } : {}) };
    } catch (e) {
      if (mode === "lib") throw new Error(`cannot load libddcutil: ${(e as Error).message}`);
      reason = (e as Error).message;
    }
  }
  const cli = new CliBackend(env.BRIGHTCTL_DDCUTIL ? { command: env.BRIGHTCTL_DDCUTIL, env } : { env });
  const missing = await cli.probe();
  if (mode === "cli") return missing ? { backend: cli, warning: missing } : { backend: cli };
  // The package is named after the soname: libddcutil5 has ddcutil 2.x (Ubuntu 26.04),
  // libddcutil4 has 1.4 (Ubuntu 24.04, which has no libddcutil5). A library that is there
  // but fails (its ddcutilrc is invalid, say) needs something other than a package.
  const notInstalled = /cannot open shared object file: No such file/.test(reason);
  let warning =
    `libddcutil could not be loaded (${reason}), so the slower ddcutil command is used instead. ` +
    (notInstalled ? `Install the libddcutil5 package (on Ubuntu 24.04: libddcutil4) and restart the brightness tool.` : `Fix that and restart the brightness tool.`);
  if (missing) warning += ` The fallback doesn't work either: ${missing}.`;
  return { backend: cli, warning };
}
