import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import WebSocket from "ws";
import { authenticationFixture } from "../helpers/auth.mjs";

const repository = fileURLToPath(new URL("../../", import.meta.url));
const before = process.env.TERMINAL_BEFORE_ROOT;
const source = before || repository;
const output = resolve(".cache/terminal-replay", before ? "before" : "after");
const load = (path) => import(pathToFileURL(join(source, "server/src", path)));
const [{ createWebApplication }, { createAuthentication }, { readConfig }] =
  await Promise.all(["application.mjs", "auth.mjs", "config.mjs"].map(load));
const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE));
const home = await mkdtemp(join(tmpdir(), "claudex-terminal-replay-"));
await mkdir(output, { recursive: true });
const shell = process.env.SHELL;
const zdotdir = process.env.ZDOTDIR;
process.env.SHELL = "/bin/zsh";
process.env.ZDOTDIR = home;
await writeFile(join(home, ".zshrc"), 'PS1="audit> "\n');
await writeFile(
  join(home, "audit.sh"),
  [
    "printf '%s%s\\n' TERMINAL- BEGIN",
    "for i in $(seq 1 1600); do printf '%03d ' \"$i\"; printf 'x%.0s' {1..137}; printf '\\n'; done",
    "printf '%s%s\\n' TERMINAL- END",
  ].join("\n"),
);
const config = readConfig({
  CLAUDEX_WEB_CONFIG_DIR: home,
  CLAUDE_CONFIG_DIR: join(home, "claude"),
  CODEX_HOME: join(home, "codex"),
  DEFAULT_CWD: home,
  HOST: "127.0.0.1",
  PORT: "0",
  STATIC_DIR: join(source, "client/dist"),
});
await writeFile(
  config.backendsFile,
  JSON.stringify({
    version: 1,
    backends: ["codex", "claude", "agy"].map((id) => ({
      id,
      name: id,
      type: id,
      enabled: false,
    })),
  }),
);
const auth = await authenticationFixture(home);
const app = createWebApplication({
  config,
  tls: auth.tls,
  authentication: await createAuthentication(config),
  version: JSON.parse(await readFile(join(source, "build-info.json"), "utf8")),
});
const browser = await chromium.launch({
  executablePath: process.env.CHROME_PATH,
  headless: true,
  args: ["--no-sandbox", "--disable-gpu"],
});
const results = { browser: browser.version(), before: Boolean(before) };

function terminalSocket(url, receive) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url.replace("https:", "wss:") + "/rpc", {
      headers: { Cookie: auth.cookie, Origin: url },
      rejectUnauthorized: false,
    });
    const timer = setTimeout(() => {
      socket.terminate();
      reject(new Error("终端 WebSocket 响应超时"));
    }, 5000);
    socket.on("error", reject);
    socket.on("close", () => clearTimeout(timer));
    socket.on("message", (bytes) => {
      const packet = JSON.parse(bytes);
      const result = receive(packet, socket);
      if (result === undefined) return;
      clearTimeout(timer);
      socket.close();
      resolve(result);
    });
  });
}

const nextState = (url) =>
  terminalSocket(url, (packet) =>
    packet.method === "lan/state" ? packet.params : undefined,
  );

function writeInput(url, processId, input) {
  return terminalSocket(url, (packet, socket) => {
    if (packet.method === "lan/state")
      socket.send(
        JSON.stringify({
          id: 1,
          method: "lan/terminal/write",
          params: {
            processId,
            deltaBase64: Buffer.from(input).toString("base64"),
          },
        }),
      );
    return packet.id === 1 ? packet : undefined;
  });
}

try {
  await app.start();
  const url = "https://127.0.0.1:" + app.server.address().port;
  const context = await browser.newContext({
    ignoreHTTPSErrors: true,
    viewport: { width: 1480, height: 930 },
  });
  await context.addCookies([
    {
      name: "__Host-claudex-web-session",
      value: auth.cookie.split("=")[1],
      url,
      secure: true,
      httpOnly: true,
      sameSite: "Strict",
    },
  ]);
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const outputFrames = [];
  const pages = [];
  const requests = new Map();
  page.on("websocket", (socket) => {
    socket.on("framesent", ({ payload }) => {
      const request = JSON.parse(payload);
      if (request.method === "lan/terminal/history")
        requests.set(request.id, request.params);
    });
    socket.on("framereceived", ({ payload }) => {
      const { method, params, id, result } = JSON.parse(payload);
      if (method === "lan/terminalOutput")
        outputFrames.push(Buffer.from(params.deltaBase64, "base64"));
      if (requests.has(id) && result) {
        const request = requests.get(id);
        requests.delete(id);
        pages.push({ offset: request.offset, next: result.nextOffset });
      }
    });
  });
  const terminal = page.locator(".terminal-view:not([hidden])");
  const terminalButton = page.getByRole("button", {
    name: "终端",
    exact: true,
  });
  const run = async (command) => {
    await terminal.locator(".xterm-helper-textarea").focus();
    await page.keyboard.insertText(command);
    await page.keyboard.press("Enter");
  };
  const save = (name) =>
    page.screenshot({
      path: join(output, name + ".png"),
      animations: "disabled",
    });
  const visible = () => terminal.locator(".xterm-rows").innerText();
  await page.goto(url);
  await terminalButton.click();
  await run("/bin/bash audit.sh");
  await terminal
    .locator(".xterm-rows")
    .getByText("TERMINAL-END", { exact: true })
    .waitFor();
  const live = Buffer.concat(outputFrames);
  assert(live.length > 200000);
  assert(live.includes("TERMINAL-BEGIN") && live.includes("TERMINAL-END"));
  results.live = { bytes: live.length, head: true, tail: true };
  const state = await nextState(url);
  const [[processId, snapshot]] = Object.entries(state.terminals);
  pages.length = 0;
  requests.clear();
  await page.reload();
  if (!(await terminal.isVisible())) await terminalButton.click();
  await terminal
    .locator(".xterm-rows")
    .getByText("TERMINAL-END", { exact: true })
    .waitFor();
  await save("reconnect-tail");
  await terminal.hover();
  const scrollbar = terminal.locator(".scrollbar.vertical");
  async function scrollToEdge(edge) {
    const slider = await scrollbar.locator(".slider").boundingBox();
    const track = await scrollbar.boundingBox();
    assert(slider && track);
    const x = slider.x + slider.width / 2;
    const inset = slider.height / 2;
    const target = edge === "top" ? inset : track.height - inset;
    await page.mouse.move(x, slider.y + inset);
    await page.mouse.down();
    await page.mouse.move(x, track.y + target, { steps: 12 });
    await page.mouse.up();
  }
  await scrollToEdge("top");
  if (!before)
    await terminal
      .locator(".xterm-rows")
      .getByText("TERMINAL-BEGIN", { exact: true })
      .waitFor();
  else {
    assert(!(await visible()).includes("TERMINAL-BEGIN"));
  }
  await save("reconnect-head");
  if (before) {
    assert.equal(snapshot.buffer.length, 200000);
    assert(!snapshot.buffer.includes("TERMINAL-BEGIN"));
    results.replay = {
      characters: snapshot.buffer.length,
      head: false,
      tail: true,
    };
  } else {
    assert.equal(
      (await nextState(url)).terminals[processId].historyPath,
      snapshot.historyPath,
    );
    assert(pages.length >= 4);
    assert.equal(pages[0].offset, 0);
    for (let index = 1; index < pages.length; index++)
      assert.equal(pages[index].offset, pages[index - 1].next);
    await scrollToEdge("bottom");
    const write = await writeInput(
      url,
      processId,
      "printf '%s%s\\n' TERMINAL- RESUMED\r",
    );
    assert.equal(write.error, undefined);
    await terminal
      .locator(".xterm-rows")
      .getByText("TERMINAL-RESUMED", { exact: true })
      .waitFor();
    await save("reconnect-new-output");
    const link = page.getByRole("link", { name: "下载完整终端输出" });
    const href = await link.getAttribute("href");
    const response = await context.request.get(new URL(href, url).href);
    assert.equal(response.status(), 200);
    results.download = {
      responseBytes: (await response.body()).length,
      mime: response.headers()["content-type"],
    };
    const pending = page.waitForEvent("download");
    await link.click();
    const download = await pending;
    assert.equal(await download.failure(), null);
    const bytes = await readFile(await download.path());
    assert(bytes.length > snapshot.outputBytes);
    assert(bytes.includes("TERMINAL-BEGIN") && bytes.includes("TERMINAL-END"));
    assert(bytes.includes("TERMINAL-RESUMED"));
    results.replay = {
      bytes: bytes.length,
      head: true,
      tail: true,
      pages,
      resumesLive: true,
    };
  }
  assert.deepEqual(errors, []);
  console.log(JSON.stringify(results));
} catch (error) {
  results.failure = error.message;
  await browser
    .contexts()[0]
    ?.pages()[0]
    ?.screenshot({ path: join(output, "failure.png"), timeout: 3000 })
    .catch(() => {});
  throw error;
} finally {
  await writeFile(
    join(output, "results.json"),
    JSON.stringify(results, null, 2) + "\n",
  );
  await browser.close();
  await app.close();
  if (shell === undefined) delete process.env.SHELL;
  else process.env.SHELL = shell;
  if (zdotdir === undefined) delete process.env.ZDOTDIR;
  else process.env.ZDOTDIR = zdotdir;
  await rm(home, { recursive: true, force: true });
}
