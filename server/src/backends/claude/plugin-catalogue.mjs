import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { providerRuntimeEnvironment } from "./provider-environment.mjs";

const exec = promisify(execFile);
const ttl = 30_000;
const maxScopes = 32;
const managedSettingsDir = "/etc/claude-code/managed-settings.d";

function fingerprint(value) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

async function fileVersion(path) {
  const file = await stat(path, { bigint: true }).catch(() => null);
  return (
    file &&
    `${file.dev}:${file.ino}:${file.size}:${file.mtimeNs}:${file.ctimeNs}`
  );
}

async function executableVersion(executable, cwd, path) {
  if (executable.includes("/")) return fileVersion(resolve(cwd, executable));
  for (const directory of (path || "/usr/bin:/bin").split(delimiter)) {
    const version = await fileVersion(resolve(cwd, directory, executable));
    if (version) return version;
  }
}

async function accountSettings(path) {
  const config = await readFile(path, "utf8")
    .then(JSON.parse)
    .catch(() => ({}));
  // 全局状态还记录启动和使用统计，缓存只依赖账户及项目授权。
  return [
    config?.oauthAccount,
    config?.primaryApiKey,
    config?.customApiKeyResponses,
    Object.entries(config?.projects || {})
      .filter(([, project]) => project?.hasTrustDialogAccepted)
      .map(([directory]) => directory)
      .sort(),
  ];
}

async function scopeFiles(dataDir, cwd, args) {
  const watched = [
    join(dataDir, "settings.json"),
    join(dataDir, "settings.local.json"),
    join(dataDir, ".credentials.json"),
    join(dataDir, "state", "hybrid-settings.json"),
    join(dataDir, "remote-settings.json"),
    join(dataDir, "plugins", "installed_plugins.json"),
    join(dataDir, "plugins", "known_marketplaces.json"),
    join(dataDir, "plugins", "known_marketplaces_claudeai.json"),
    join(dataDir, "skills"),
    "/etc/claude-code/managed-settings.json",
    managedSettingsDir,
  ];
  for (let dir = cwd; ; dir = dirname(dir)) {
    const project = join(dir, ".claude");
    watched.push(
      join(dir, ".git"),
      join(project, "settings.json"),
      join(project, "settings.local.json"),
      join(project, "skills"),
    );
    if (dir === dirname(dir)) break;
  }
  for (const [index, arg] of args.entries()) {
    const settings =
      arg === "--settings"
        ? args[index + 1]
        : arg.startsWith("--settings=")
          ? arg.slice("--settings=".length)
          : "";
    if (settings && !settings.trimStart().startsWith("{"))
      watched.push(resolve(cwd, settings));
  }
  const fragments = await readdir(managedSettingsDir).catch(() => []);
  for (const name of fragments.sort()) {
    if (name.endsWith(".json")) watched.push(join(managedSettingsDir, name));
  }
  return [...new Set(watched)];
}

export function createClaudePluginCatalogue(backend) {
  const scopes = new Map();
  const active = new Map();
  const args = backend.args || [];

  function release(scope, reads) {
    if (
      !reads.probes.size &&
      !reads.requests.size &&
      active.get(scope) === reads
    )
      active.delete(scope);
  }

  async function revisionFor(cwd, dataDir, env) {
    const watched = await scopeFiles(dataDir, cwd, args);
    return fingerprint(
      await Promise.all([
        executableVersion(backend.executable, cwd, env.PATH),
        accountSettings(join(dataDir, ".claude.json")),
        !env.CLAUDE_CONFIG_DIR &&
          accountSettings(join(homedir(), ".claude.json")),
        Promise.all(
          watched.map(async (path) => [path, await fileVersion(path)]),
        ),
      ]),
    );
  }

  return {
    async read({ cwd, provider, version, refresh }) {
      const env = providerRuntimeEnvironment(provider, backend);
      const dataDir = resolve(backend.dataDir);
      if (env.CLAUDE_CONFIG_DIR) env.CLAUDE_CONFIG_DIR = dataDir;
      const scope = fingerprint([
        version,
        backend.executable,
        args,
        dataDir,
        cwd,
        provider?.id,
        Object.entries(env).sort(([a], [b]) => a.localeCompare(b)),
      ]);
      const reads = active.get(scope) || {
        probes: new Set(),
        requests: new Map(),
      };
      active.set(scope, reads);
      // 文件检查期间重叠的读取共享同一修订的执行结果，包括快速失败。
      const observed = new Map(reads.requests);
      reads.probes.add(observed);
      try {
        const revision = await revisionFor(cwd, dataDir, env);
        const overlapping = observed.get(revision);
        if (overlapping?.expiresAt === null) return overlapping.request;
        const pending = reads.requests.get(revision);
        if (pending) return pending.request;
        const saved = scopes.get(scope);
        const cached = saved?.revision === revision ? saved : overlapping;
        if (!refresh && cached?.expiresAt > Date.now()) return cached.request;

        const entry = { revision, expiresAt: null };
        entry.request = exec(
          backend.executable,
          [...args, "plugin", "list", "--json"],
          { cwd, env, timeout: 30000, maxBuffer: 4 * 1024 * 1024 },
        )
          .then(({ stdout }) => {
            const plugins = JSON.parse(stdout);
            if (!Array.isArray(plugins))
              throw new Error("Claude Code 插件目录格式无效");
            const records = plugins.map((plugin) => ({
              ...plugin,
              id: plugin.id || plugin.name,
              name: plugin.name || plugin.id,
              enabled: plugin.enabled === true,
            }));
            entry.expiresAt = Date.now() + ttl;
            return records;
          })
          .catch((error) => {
            if (scopes.get(scope) === entry) scopes.delete(scope);
            throw error;
          })
          .finally(() => {
            reads.requests.delete(revision);
            release(scope, reads);
          });
        reads.requests.set(revision, entry);
        for (const probe of reads.probes)
          if (!probe.has(revision)) probe.set(revision, entry);
        if (active.get(scope) === reads) {
          scopes.delete(scope);
          scopes.set(scope, entry);
          if (scopes.size > maxScopes)
            scopes.delete(scopes.keys().next().value);
        }
        return entry.request;
      } finally {
        reads.probes.delete(observed);
        release(scope, reads);
      }
    },
    invalidate() {
      active.clear();
      scopes.clear();
    },
  };
}
