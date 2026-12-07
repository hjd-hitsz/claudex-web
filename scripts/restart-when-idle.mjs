import { publishTarget } from "../server/src/updates/target.mjs";
import { execFileSync } from "node:child_process";
import https from "node:https";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { applyExecutionEnvironment } from "../server/src/updates/environment.mjs";
import { readConfig } from "../server/src/config.mjs";
import { readTls, localTlsClient } from "../server/src/tls.mjs";

const serviceUnit =
  process.env.CLAUDEX_WEB_SERVICE_UNIT || "claudex-web.service";
if (!/^[a-zA-Z0-9_.@-]+\.service$/.test(serviceUnit))
  throw new Error("CLAUDEX_WEB_SERVICE_UNIT 须为 systemd 服务单元名");
const unit = serviceUnit.replace(/\.service$/, "-restart-when-idle.service");
const entry = fileURLToPath(import.meta.url);

export function requestIdleRestart() {
  let persistentUnit = false;
  try {
    const properties = execFileSync(
      "systemctl",
      ["--user", "show", unit, "-p", "FragmentPath", "-p", "Transient"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    ).split("\n");
    persistentUnit =
      properties.includes("Transient=no") &&
      properties.some((line) => line.startsWith("FragmentPath=/"));
  } catch {
    // 源码部署也支持由 systemd 临时提交独立更新任务。
  }
  const submitted = () =>
    console.log("已提交网页直接更新，进度记录在 " + unit + " 的日志。");
  if (persistentUnit) {
    execFileSync("systemctl", ["--user", "start", "--no-block", unit], {
      stdio: "inherit",
    });
    return submitted();
  }
  const environment = [
    "CLAUDEX_WEB_SERVICE_UNIT",
    "PORT",
    "CLAUDEX_WEB_CONFIG_DIR",
    "XDG_CONFIG_HOME",
    "TLS_CERT",
    "TLS_KEY",
  ].flatMap((name) =>
    process.env[name] === undefined
      ? []
      : ["--setenv=" + name + "=" + process.env[name]],
  );
  execFileSync(
    "systemd-run",
    [
      "--user",
      "--no-block",
      "--collect",
      "--unit=" + unit,
      "--property=Type=exec",
      "--working-directory=" + process.cwd(),
      ...environment,
      "--",
      process.execPath,
      entry,
      "--watch",
    ],
    { stdio: "inherit" },
  );
  submitted();
}

export async function watchForIdle() {
  // Keep the installed command name for existing systemd units.
  const initial = readConfig();
  const options = await readFile(
    join(initial.configDir, "exchange-service/options.json"),
    "utf8",
  ).then(JSON.parse, (error) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (options?.runtimeEnv) applyExecutionEnvironment(options.runtimeEnv);
  const config = options?.config || initial;
  const tls = await readTls(config);
  const localTls = localTlsClient(tls.cert);
  const origin = `https://127.0.0.1:${config.port}`;
  const token = await readFile(
    join(config.configDir, "auth/maintenance-token"),
    "utf8",
  );
  const request = (path, method = "GET") =>
    new Promise((resolve, reject) => {
      const req = https.request(
        origin + path,
        { ...localTls, method, headers: { Authorization: `Bearer ${token}` } },
        (response) => {
          let body = "";
          response.on("data", (bytes) => (body += bytes));
          response.on("end", () => {
            try {
              const result = JSON.parse(body);
              if (response.statusCode >= 400)
                reject(new Error(result.error || "更新保护检查失败"));
              else resolve(result);
            } catch (error) {
              reject(error);
            }
          });
        },
      );
      req.setTimeout(35000, () => req.destroy(new Error("更新保护检查超时")));
      req.on("error", reject);
      req.end();
    });
  console.log("直接更新：保留原生执行进程，保护已受理请求。");
  await request("/api/maintenance/prepare", "POST");
  const target = await publishTarget(config);
  console.log(`交接目标已发布：${target.generation}；重启网页控制服务。`);
  execFileSync("systemctl", ["--user", "restart", serviceUnit], {
    stdio: "inherit",
  });
  for (let attempt = 0; attempt < 60; attempt++) {
    const status = await request("/healthz").catch(() => null);
    if (
      status?.deployment?.generation === target.generation &&
      status?.deployment?.phase === "failed"
    )
      throw new Error("执行服务业务验收失败，更新已终止；请查看组件诊断。");
    if (
      status?.ready &&
      (!status.deployment ||
        (status.deployment.generation === target.generation &&
          status.deployment.phase === "synced"))
    ) {
      console.log(
        `网页服务已重启并通过健康检查，运行版本：${status.version?.displayVersion || "未知"}。`,
      );
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(
    "更新交接验收超时，原生执行进程保持运行；请查看部署组件诊断。",
  );
}

if (process.argv[1] && resolve(process.argv[1]) === entry) {
  if (process.argv[2] === "--watch") {
    const cgroup = await readFile("/proc/self/cgroup", "utf8");
    if (!cgroup.split("\n").some((line) => line.endsWith("/" + unit)))
      throw new Error("更新进程由 systemd 用户单元启动");
    await watchForIdle();
  } else {
    requestIdleRestart();
  }
}
