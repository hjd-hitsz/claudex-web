// Isolated identity CLI fixture. It only reads test-owned settings in cwd and
// invokes the production statusline command with synthetic, non-sensitive data.
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { join } from "node:path";
const fixture = JSON.parse(readFileSync("fixture.json", "utf8"));
appendFileSync(
  "starts.jsonl",
  JSON.stringify({
    kind: process.argv[2] === "usage" ? "usage" : "identity",
    pid: process.pid,
  }) + "\n",
);
if (fixture.delay)
  await new Promise((resolve) => setTimeout(resolve, fixture.delay));
if (process.argv[2] === "usage") {
  if (fixture.apiKey) {
    console.error("usage is not available with a Gemini API key");
    process.exit(1);
  }
  if (fixture.quotaError) {
    console.error("native quota timeout");
    process.exit(1);
  }
  if (fixture.authError) {
    console.error("HTTP 401 UNAUTHENTICATED");
    process.exit(1);
  }
  console.log(
    JSON.stringify(
      fixture.report || {
        status: "SUCCESS",
        command: { data: { groups: [] } },
      },
    ),
  );
} else {
  if (fixture.earlyExit) process.exit(0);
  writeFileSync(join(process.cwd(), "pty.pid"), String(process.pid));
  const settings = JSON.parse(
    process.argv[process.argv.indexOf("--settings") + 1],
  );
  if (fixture.identityTimeout) {
    setInterval(() => {}, 1000);
  } else {
    if (fixture.earlyExit) process.exit(0);
    const child = spawn(settings.statusLine.command, {
      shell: true,
      stdio: ["pipe", "ignore", "ignore"],
    });
    child.stdin.end(JSON.stringify(fixture.statusline));
    child.on("exit", () => {
      if (fixture.emptyExit) process.exit(0);
    });
  }
  process.on("SIGHUP", () => {});
  setInterval(() => {}, 1000);
}
