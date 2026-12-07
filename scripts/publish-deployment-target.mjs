import { applyExecutionEnvironment } from "../server/src/updates/environment.mjs";
import { readFile } from "node:fs/promises";
import { readConfig } from "../server/src/config.mjs";
import { publishTarget } from "../server/src/updates/target.mjs";
const jobIndex = process.argv.indexOf("--job");
const job =
  jobIndex >= 0
    ? JSON.parse(await readFile(process.argv[jobIndex + 1], "utf8"))
    : null;
if (job?.runtimeEnv) applyExecutionEnvironment(job.runtimeEnv);
const config = job?.config || readConfig();
const target = await publishTarget(config, {
  withdraw: process.argv.includes("--withdraw"),
});
console.log(
  JSON.stringify({
    generation: target.generation,
    integrity: target.integrity,
    withdrawn: Boolean(target.withdrawn),
  }),
);
