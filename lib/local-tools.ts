import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Notice } from "../messages.ts";

const run = promisify(execFile);

// The sources are in lib/, the bundle is in dist/.
const root = new URL("../", import.meta.url);
const scripts = new URL("skills/sidekick-documents/scripts/", root);
export const documentScript = fileURLToPath(new URL("document.py", scripts));
const requirements = fileURLToPath(new URL("requirements.txt", scripts));

// Python packages for documents and group photos live in the plugin's own
// folder of BB, apart from the system Python and from plugin updates.
let home: string | undefined;
export function keepToolsIn(dir: string) {
  home = join(dir, "python");
}
export function python() {
  return [home, fileURLToPath(new URL(".venv", root))]
    .filter((dir) => !!dir)
    .map((dir) => join(dir!, "bin/python"))
    .find((path) => existsSync(path));
}

const folders = ["/usr/bin", "/usr/local/bin", "/opt/homebrew/bin"];
export function program(name: "ffmpeg" | "ffprobe") {
  const found = folders.map((dir) => join(dir, name)).find(existsSync);
  if (!found)
    throw new Notice(
      "Pictures and recordings need ffmpeg on the machine with BB. Install it and try again.",
    );
  return found;
}
const media = () => folders.some((dir) => existsSync(join(dir, "ffmpeg")));

export const missingTools = () =>
  [
    !media() && "ffmpeg for pictures and recordings",
    !python() && "bb sidekick files for documents and group pictures",
  ].filter((text) => typeof text === "string");

// Only by an explicit command: this downloads pinned packages from PyPI.
export async function installPython(signal?: AbortSignal) {
  if (!home) throw new Notice("The plugin is not running yet.");
  const options = { signal, timeout: 10 * 60_000 };
  try {
    await run("python3", ["-m", "venv", "--clear", home], options);
    await run(
      join(home, "bin/python"),
      [
        ...["-m", "pip", "install", "--quiet", "--no-input"],
        ...["--disable-pip-version-check", "--only-binary", ":all:"],
        ...["-r", requirements],
      ],
      options,
    );
  } catch {
    signal?.throwIfAborted();
    throw new Notice(
      "Could not set up file processing. It needs Python 3.10 or newer with the venv module (the python3-venv package in Debian and Ubuntu) and access to pypi.org.",
    );
  }
}
