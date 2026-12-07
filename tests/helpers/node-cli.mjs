import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Native CLI adapters accept an executable path. Keep their test entry points
// in the temporary fixture while invoking repository scripts through Node.
export async function writeNodeCli(path, script) {
  const source =
    script instanceof URL ? fileURLToPath(script) : resolve(script);
  const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
  await writeFile(
    path,
    `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(source)} "$@"\n`,
    { mode: 0o700 },
  );
  return path;
}
