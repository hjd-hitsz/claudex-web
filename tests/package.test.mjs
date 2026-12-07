import { stopExchangeFixture } from "./helpers/exchange-fixture.mjs";
import { authenticationFixture, httpsFetch } from "./helpers/auth.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  copyFile,
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  writeFile,
  rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import WebSocket, { WebSocketServer } from "ws";

const root = fileURLToPath(new URL("../", import.meta.url));

test(
  "缺少 Codex CLI 时可安装并访问网页，后续安装 CLI 后启动后端",
  { timeout: 20000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "claudex-web-bootstrap-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const bin = join(directory, "bin");
    const configDir = join(directory, "config");
    await mkdir(bin);
    const node = join(bin, "node");
    await copyFile(process.execPath, node);
    for (const name of ["systemctl", "systemd-analyze"])
      await writeFile(join(bin, name), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const auth = await authenticationFixture(configDir);
    const env = {
      ...process.env,
      HOME: join(directory, "home"),
      PATH: bin,
      HOST: "127.0.0.1",
      PORT: "0",
      NODE_OPTIONS: "",
      CLAUDEX_WEB_CONFIG_DIR: configDir,
      CLAUDEX_WEB_BACKENDS_FILE: join(directory, "custom-backends.json"),
      CODEX_HOME: join(directory, "codex"),
      CLAUDE_CONFIG_DIR: join(directory, "claude"),
      CODEX_APP_SERVER_URL: "ws://127.0.0.1:1",
      XDG_CONFIG_HOME: join(directory, "xdg-config"),
      XDG_STATE_HOME: join(directory, "state"),
    };
    const cli = join(root, "bin/claudex-web.mjs");
    execFileSync(node, [cli, "service", "install"], { env, stdio: "pipe" });
    const backend = await readFile(
      join(env.XDG_CONFIG_HOME, "systemd/user/codex-app-server.service"),
      "utf8",
    );
    const launch = backend
      .match(/^ExecStart=(.+)$/m)[1]
      .match(/"(?:\\.|[^"\\])*"/g)
      .map((value) => JSON.parse(value));
    assert.equal(launch[0], node);
    assert.equal(launch[1], join(root, "scripts/start-backend.mjs"));
    const launchEnv = {
      HOME: env.HOME,
      XDG_CONFIG_HOME: env.XDG_CONFIG_HOME,
      ...Object.fromEntries(
        [...backend.matchAll(/^Environment=(.+)$/gm)].map((match) => {
          const value = JSON.parse(match[1]);
          const index = value.indexOf("=");
          return [value.slice(0, index), value.slice(index + 1)];
        }),
      ),
    };
    assert.equal(
      launchEnv.CLAUDEX_WEB_BACKENDS_FILE,
      env.CLAUDEX_WEB_BACKENDS_FILE,
    );
    assert.throws(
      () =>
        execFileSync(launch[0], launch.slice(1), {
          env: launchEnv,
          stdio: "pipe",
        }),
      /spawn codex ENOENT/,
    );

    const child = spawn(node, [cli], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    t.after(async () => {
      if (child.exitCode !== null) return;
      const exited = once(child, "exit");
      child.kill();
      await exited;
    });
    const url = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code) => reject(new Error(`网页提前退出：${code}`)));
      child.stdout.on("data", (bytes) => {
        const match = bytes.toString().match(/https:\/\/127\.0\.0\.1:\d+/);
        if (match) resolve(match[0]);
      });
    });
    const fetch = httpsFetch(auth.tls.cert);
    assert.equal((await fetch(url)).status, 200);
    assert.equal((await fetch(url + "/healthz")).status, 503);
    const socket = new WebSocket(url.replace("https:", "wss:") + "/rpc", {
      ca: auth.tls.cert,
      headers: { Cookie: auth.cookie, Origin: url },
    });
    t.after(() => socket.terminate());
    const firstMessage = once(socket, "message");
    const snapshot = JSON.parse((await firstMessage)[0].toString());
    assert.equal(snapshot.params.bridgeReady, true);
    assert.equal(snapshot.params.ready, false);
    socket.send(
      JSON.stringify({ id: "settings", method: "lan/backends/list" }),
    );
    let response;
    do {
      response = JSON.parse((await once(socket, "message"))[0].toString());
    } while (response.id !== "settings");
    assert.deepEqual(
      response.result.backends.map((entry) => entry.id),
      ["codex", "claude", "agy"],
    );

    await writeFile(join(bin, "codex"), '#!/bin/sh\nprintf "%s\\n" "$*"\n', {
      mode: 0o755,
    });
    const output = execFileSync(launch[0], launch.slice(1), {
      env: launchEnv,
      encoding: "utf8",
    });
    assert.equal(
      output,
      "-c thread_unload_delay_secs=0 app-server --listen ws://127.0.0.1:1\n",
    );
  },
);

test(
  "发布包可全局安装、读取用户配置并安装服务，保留现有后端",
  { timeout: 60000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "claudex-web-package-"));
    let child, upstream, configDir;
    t.after(async () => {
      if (child?.exitCode === null && child.signalCode === null) {
        const exit = once(child, "exit");
        child.kill();
        await exit;
      }
      if (configDir) await stopExchangeFixture(configDir);
      if (upstream) {
        for (const client of upstream.clients) client.terminate();
        await new Promise((resolve) => upstream.close(resolve));
      }
      await rm(dir, { recursive: true, force: true });
    });
    const [pack] = JSON.parse(
      execFileSync(
        "npm",
        ["pack", "--ignore-scripts", "--json", "--pack-destination", dir],
        { cwd: root, encoding: "utf8" },
      ),
    );
    const paths = pack.files.map((file) => file.path);
    const promptAssets = await readdir(join(root, "prompt"), {
      recursive: true,
      withFileTypes: true,
    });
    const promptPaths = promptAssets
      .filter((entry) => entry.isFile())
      .map((entry) => relative(root, join(entry.parentPath, entry.name)));
    assert.ok(promptPaths.length > 0);
    assert.ok(promptPaths.every((path) => path.endsWith(".md")));
    assert.deepEqual(
      paths.filter((path) => path.startsWith("prompt/")).sort(),
      promptPaths.sort(),
    );
    for (const path of [
      "packages/translation-engine/src/index.mjs",
      "packages/translation-engine/bin/tokenizer-linux-x64",
      "packages/background-terminal/cli.mjs",
      "packages/background-terminal/service.mjs",
      "packages/background-terminal/background-mcp.mjs",
      "packages/background-terminal/LICENSE",
      "packages/translation-engine/README.md",
      "packages/translation-engine/LICENSE",
      "bin/claudex-web.mjs",
      "bin/auth.mjs",
      "bin/p2p.mjs",
      "client/dist/index.html",
      "client/dist/app.js",
      "client/dist/notification-worker.js",
      "client/dist/p2p-sw.js",
      "client/dist/file-panel.js",
      "client/dist/terminal-panel.js",
      "client/dist/mermaid.core.js",
      "client/dist/style.css",
      "client/dist/document-editor.js",
      "client/dist/favicon.ico",
      "client/dist/favicon.png",
      "client/dist/apple-touch-icon.png",
      "build-info.json",
      "server/src/version.mjs",
      "server/src/auth-http.mjs",
      "server/src/auth-login.mjs",
      "server/src/auth-totp.mjs",
      "server/src/backends/agy/role-settings.mjs",
      "server/src/prompts.mjs",
      "prompt/secretary/secretary.md",
      "prompt/delegation/workflow.md",
      "prompt/backends/claude/execution.md",
      "prompt/background-terminal/tasks.md",
      "prompt/composer/messages.md",
      "server/src/backends/codex/adapter.mjs",
      "server/src/backends/codex/upstream.mjs",
      "server/src/backends/codex/resume-lifecycle.mjs",
      "server/src/backends/claude/input-stream.mjs",
      "server/src/backends/claude/runtime.mjs",
      "server/src/backends/claude/native-control.mjs",
      "server/src/backends/claude/worker-server.mjs",
      "server/src/backends/claude/worker-options.mjs",
      "server/src/updates/coordinator.mjs",
      "server/src/updates/target.mjs",
      "server/src/updates/worker-handoff.mjs",
      "scripts/publish-deployment-target.mjs",
      "server/src/bridge/product-methods.mjs",
      "server/src/bridge/conversation-policy.mjs",
      "shared/backend-activity.mjs",
      "server/src/http/router.mjs",
      "server/src/p2p/service.mjs",
      "shared/file-types.mjs",
      "shared/compaction-state.mjs",
      "shared/rpc-limits.mjs",
      "shared/p2p-wire.mjs",
      "CHANGELOG.md",
      ".env.example",
    ])
      assert.ok(paths.includes(path), `安装包缺少 ${path}`);
    for (const prefix of ["flowDiagram-", "sequenceDiagram-"])
      assert.ok(
        paths.some((path) => path.startsWith("client/dist/" + prefix)),
        `安装包缺少 Mermaid 图表模块：${prefix}`,
      );
    assert.ok(
      paths.every((path) => !/(^|\/)(tests|node_modules|\.git)\//.test(path)),
    );
    assert.ok(paths.every((path) => !/\.(onnx|data|so|mts)$/.test(path)));
    assert.ok(!paths.includes(".env"));
    assert.ok(!paths.includes("client/src/main.jsx"));
    const prefix = join(dir, "prefix");
    execFileSync(
      "npm",
      [
        "install",
        "--global",
        "--prefix",
        prefix,
        "--prefer-offline",
        "--no-audit",
        "--no-fund",
        join(dir, pack.filename),
      ],
      { encoding: "utf8" },
    );
    const cli = join(prefix, "bin/claudex-web");
    configDir = join(dir, "user config");
    const env = {
      ...process.env,
      CLAUDEX_WEB_CONFIG_DIR: configDir,
      XDG_CONFIG_HOME: join(dir, "config"),
      XDG_STATE_HOME: join(dir, "state"),
    };
    for (const key of [
      "PORT",
      "HOST",
      "CODEX_APP_SERVER_URL",
      "STATIC_DIR",
      "DEFAULT_CWD",
      "NODE_ENV",
    ])
      delete env[key];
    const run = (...args) =>
      execFileSync(cli, args, {
        cwd: dir,
        env,
        encoding: "utf8",
        stdio: "pipe",
      });
    assert.match(run("--help"), /service install/);
    const version = JSON.parse(run("version", "--json"));
    assert.equal(version.version, pack.version);
    assert.equal(run("--version").trim(), version.displayVersion);
    assert.deepEqual(
      version,
      JSON.parse(await readFile(join(root, "build-info.json"))),
    );
    assert.ok(Object.hasOwn(version, "revision"));
    assert.ok(version.builtAt);
    assert.throws(() => run("invalid"), /未知命令/);
    run("config", "init");

    upstream = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await once(upstream, "listening");
    upstream.on("connection", (socket) =>
      socket.on("message", (bytes) => {
        const message = JSON.parse(bytes);
        if (message.id !== undefined) {
          const result =
            message.method === "model/list"
              ? { data: [{ id: "package-fixture", model: "package-fixture" }] }
              : message.method === "account/read"
                ? {
                    account: {
                      type: "chatgpt",
                      email: "package@fixture.invalid",
                    },
                  }
                : {};
          const reply = () =>
            socket.send(JSON.stringify({ id: message.id, result }));
          if (message.method === "initialize") setTimeout(reply, 100);
          else reply();
        }
      }),
    );
    const config = `HOST=127.0.0.1\nPORT=0\nCODEX_APP_SERVER_URL=ws://127.0.0.1:${upstream.address().port}\n`;
    await writeFile(join(configDir, ".env"), config);
    await writeFile(join(dir, ".env"), "PORT=invalid\n");
    run("config", "init");
    assert.equal(await readFile(join(configDir, ".env"), "utf8"), config);
    const auth = await authenticationFixture(configDir, { legacy: true });
    env.CODEX_HOME = join(dir, "codex-home");
    assert.match(run("--help"), /auth setup/);
    assert.match(run("auth", "setup"), /[▄▀█]/);
    const fetch = httpsFetch(auth.tls.cert);
    child = spawn(cli, [], {
      cwd: dir,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const url = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code) =>
        reject(new Error(`网页进程提前退出：${code}`)),
      );
      child.stdout.on("data", (bytes) => {
        const match = bytes.toString().match(/https:\/\/127\.0\.0\.1:\d+/);
        if (match) resolve(match[0]);
      });
    });
    let initialized;
    for (let attempt = 0; attempt < 100; attempt++) {
      const response = await fetch(url + "/healthz");
      if (response.status === 200) {
        initialized = await response.json();
        if (initialized.deployment.phase === "synced") break;
      }
      await delay(20);
    }
    const diagnostic = await readFile(
      join(configDir, "updates/status.json"),
      "utf8",
    ).then(JSON.parse, () => null);
    const { deployment, ...connectionHealth } = initialized;
    assert.deepEqual(connectionHealth, { ready: true, version });
    assert.equal(
      deployment.phase,
      "synced",
      "安装包须通过模型目录与账号的实际协议读取验收：" +
        JSON.stringify(diagnostic),
    );
    const legacySession = await httpsFetch(
      auth.tls.cert,
      auth.cookie,
    )(url + "/api/auth/session");
    assert.equal((await legacySession.json()).authenticated, false);
    const html = await (await fetch(url)).text();
    assert.match(html, /<html/);
    for (const [name, type, size] of [
      ["favicon.ico", "image/x-icon", null],
      ["favicon.png", "image/png", 96],
      ["apple-touch-icon.png", "image/png", 180],
    ]) {
      assert.ok(html.includes(`href="/${name}"`), name);
      const icon = await fetch(url + "/" + name);
      assert.equal(icon.status, 200, name);
      assert.equal(icon.headers.get("content-type"), type, name);
      const bytes = Buffer.from(await icon.arrayBuffer());
      assert.deepEqual(
        bytes,
        await readFile(join(root, "client/public", name)),
      );
      if (size) {
        assert.equal(bytes.readUInt32BE(16), size, name);
        assert.equal(bytes.readUInt32BE(20), size, name);
      } else {
        assert.equal(bytes.readUInt16LE(2), 1);
        assert.equal(bytes.readUInt16LE(4), 3);
      }
    }
    const script = await fetch(url + "/app.js");
    assert.equal(script.status, 200);
    assert.ok((await script.text()).includes(version.version));
    const style = await fetch(url + "/style.css");
    assert.equal(style.status, 200);
    const css = await style.text();
    const fonts = paths.filter((path) =>
      /^client\/dist\/font-[\w-]+\.woff2$/.test(path),
    );
    assert.ok(fonts.length);
    const fontName = fonts[0].slice("client/dist/".length);
    assert.ok(css.includes(fontName));
    const font = await fetch(url + "/" + fontName);
    assert.equal(font.status, 200);
    assert.equal(font.headers.get("content-type"), "font/woff2");
    assert.match(font.headers.get("cache-control"), /immutable/);
    assert.ok((await font.arrayBuffer()).byteLength > 0);
    for (const path of paths.filter(
      (path) =>
        path === "client/dist/mermaid.core.js" ||
        path === "client/dist/notification-worker.js" ||
        path === "client/dist/p2p-sw.js" ||
        path === "client/dist/document-editor.js" ||
        /^client\/dist\/(flowDiagram|sequenceDiagram)-.*\.js$/.test(path),
    )) {
      const resource = await fetch(url + path.slice("client/dist".length));
      assert.equal(resource.status, 200, path);
      assert.equal(
        resource.headers.get("content-type"),
        "text/javascript; charset=utf-8",
      );
      assert.ok((await resource.text()).length > 0);
    }

    const fakeBin = join(dir, "fake-bin");
    await mkdir(fakeBin);
    env.SERVICE_TEST_LOG = join(dir, "service.log");
    env.PATH = `${fakeBin}:${dirname(process.execPath)}:${process.env.PATH}`;
    for (const name of ["systemctl", "systemd-analyze", "codex"])
      await writeFile(
        join(fakeBin, name),
        '#!/bin/sh\nprintf "%s %s\\n" "$0" "$*" >> "$SERVICE_TEST_LOG"\n',
        { mode: 0o755 },
      );
    run("service", "install");
    const units = join(env.XDG_CONFIG_HOME, "systemd/user");
    const web = await readFile(join(units, "claudex-web.service"), "utf8");
    assert.ok(
      web.includes(
        join(
          prefix,
          "lib/node_modules/@hjd-hitsz/claudex-web/bin/claudex-web.mjs",
        ),
      ),
    );
    assert.ok(web.includes(`CLAUDEX_WEB_CONFIG_DIR=${configDir}`));
    assert.match(web, /Wants=codex-app-server.service/);
    const backendPath = join(units, "codex-app-server.service");
    const backend = await readFile(backendPath, "utf8");
    assert.ok(backend.includes(`ws://127.0.0.1:${upstream.address().port}`));
    assert.ok(
      backend.includes(
        join(
          prefix,
          "lib/node_modules/@hjd-hitsz/claudex-web/scripts/start-backend.mjs",
        ),
      ),
    );
    assert.ok(backend.includes(`CODEX_HOME=${env.CODEX_HOME}`));
    run("backend");
    await writeFile(backendPath, "# existing backend configuration\n");
    run("service", "install");
    assert.equal(
      await readFile(backendPath, "utf8"),
      "# existing backend configuration\n",
    );
    assert.equal(await readFile(join(configDir, ".env"), "utf8"), config);
    run("service", "status");
    const log = await readFile(env.SERVICE_TEST_LOG, "utf8");
    assert.ok(
      log
        .split("\n")
        .includes(
          `${join(fakeBin, "codex")} -c thread_unload_delay_secs=0 app-server --listen ws://127.0.0.1:${upstream.address().port}`,
        ),
    );
    assert.match(
      log,
      /--user enable --now codex-app-server.service claudex-web.service/,
    );
    assert.ok(!log.includes(" restart "));

    const sourceConfig = join(dir, "source-config");
    execFileSync(
      process.execPath,
      [join(root, "scripts/install-services.mjs")],
      {
        cwd: dir,
        env: { ...env, XDG_CONFIG_HOME: sourceConfig },
        stdio: "pipe",
      },
    );
    const sourceWeb = await readFile(
      join(sourceConfig, "systemd/user/claudex-web.service"),
      "utf8",
    );
    assert.ok(sourceWeb.includes(join(root, "server/src/server.mjs")));
    assert.ok(!sourceWeb.includes("CLAUDEX_WEB_CONFIG_DIR="));
  },
);
