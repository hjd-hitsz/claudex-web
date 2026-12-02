import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { createConversationManager } from "../src/conversation-manager/manager.mjs";

test(
  "旧引用 MCP 经认证网关读历史，调用身份来自原生元数据",
  { timeout: 10000 },
  async () => {
    const configDir = await mkdtemp(join(tmpdir(), "codex-reference-mcp-"));
    const manager = createConversationManager({ configDir });
    await manager.start();
    const reads = [];
    const adapter = {
      readThread: async (id) => ({ threadId: id, title: "引用测试" }),
      readHistory: async (params) => {
        reads.push(params);
        return { data: [], nextCursor: null };
      },
    };
    const { conversationToolEndpoint } = manager.bindBackend(
      { id: "codex", type: "codex", dataDir: configDir },
      () => adapter,
    );
    const child = spawn(
      process.execPath,
      [
        fileURLToPath(
          new URL("../src/backends/codex/reference-mcp.mjs", import.meta.url),
        ),
      ],
      {
        env: {
          ...process.env,
          CLAUDEX_CONVERSATION_ENDPOINT: JSON.stringify(
            conversationToolEndpoint,
          ),
        },
        stdio: ["pipe", "pipe", "inherit"],
      },
    );
    const exit = once(child, "exit");
    const lines = createInterface({ input: child.stdout });
    let id = 0;
    async function request(method, params) {
      const response = once(lines, "line");
      child.stdin.write(
        JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) + "\n",
      );
      return JSON.parse((await response)[0]).result;
    }
    try {
      const initialized = await request("initialize", {
        protocolVersion: "2024-11-05",
      });
      assert.equal(initialized.serverInfo.name, "claudex_references");
      const available = await request("tools/list", {});
      assert.deepEqual(
        available.tools.map(({ name }) => name),
        ["read_thread"],
      );
      const args = { name: "read_thread", arguments: { threadId: "fixture" } };
      const rejected = await request("tools/call", args);
      assert.equal(rejected.isError, true);
      assert.equal(reads.length, 0);
      const result = await request("tools/call", {
        ...args,
        _meta: { threadId: "caller" },
      });
      assert.equal(result.isError, undefined);
      assert.match(
        JSON.parse(result.content[0].text).threadId,
        /^conversation:/,
      );
      assert.equal(reads[0].threadId, "fixture");
      child.stdin.end();
      assert.deepEqual(await exit, [0, null]);
    } finally {
      lines.close();
      child.kill("SIGTERM");
      await exit;
      await manager.close();
      await rm(configDir, { recursive: true, force: true });
    }
  },
);
