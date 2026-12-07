import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { join, relative } from "node:path";

const root = fileURLToPath(new URL("../../", import.meta.url));
async function files(directory, optional = false) {
  const entries = await readdir(directory, { withFileTypes: true }).catch(
    (error) => {
      if (optional && error.code === "ENOENT") return [];
      throw error;
    },
  );
  const nested = await Promise.all(
    entries
      .filter((e) => !e.name.startsWith("."))
      .map((e) => {
        const path = join(directory, e.name);
        return e.isDirectory()
          ? files(path)
          : /\.(mjs|json|md)$/.test(e.name)
            ? [path]
            : [];
      }),
  );
  return nested.flat();
}
export async function runtimeRevision(entry, directory = root) {
  const paths = [
    ...(await files(join(directory, "server", "src"))),
    ...(await files(join(directory, "shared"))),
    ...(await files(join(directory, "prompt"), true)),
    join(directory, "package.json"),
  ].sort();
  const hash = createHash("sha256");
  for (const path of paths) {
    hash.update(relative(directory, path));
    hash.update(await readFile(path));
  }
  const dependencies = createHash("sha256").update(
    JSON.stringify([process.version, process.platform, process.arch]),
  );
  for (const name of ["package-lock.json", "node_modules/.package-lock.json"]) {
    const value = await readFile(join(directory, name)).catch((error) => {
      if (error.code !== "ENOENT") throw error;
      return "absent";
    });
    dependencies.update(value);
  }
  const pkg = JSON.parse(
    await readFile(join(directory, "package.json"), "utf8"),
  );
  const require = createRequire(join(directory, "package.json"));
  for (const name of Object.keys(pkg.dependencies || {}).sort()) {
    try {
      const path = require.resolve(name);
      dependencies
        .update(name)
        .update(path)
        .update(await readFile(path));
    } catch (error) {
      if (
        !["MODULE_NOT_FOUND", "ERR_PACKAGE_PATH_NOT_EXPORTED"].includes(
          error.code,
        )
      )
        throw error;
      dependencies.update(name + ":package-only");
    }
  }
  const codeHash = hash.digest("hex");
  const dependencyHash = dependencies.digest("hex");
  return {
    loadedAt: Date.now(),
    entry,
    codeHash,
    dependencyHash,
    hash: createHash("sha256")
      .update(codeHash)
      .update(dependencyHash)
      .digest("hex"),
    version: pkg.version,
  };
}
