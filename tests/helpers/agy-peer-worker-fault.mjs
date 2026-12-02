import { promises as fs } from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const { rename, readFile, writeFile } = fs;
const file = process.env.AGY_PEER_FAULT;
if (file) {
  fs.rename = async (from, to) => {
    if (!to.endsWith("/state.json")) return rename(from, to);
    const fault = await readFile(file, "utf8")
      .then(JSON.parse)
      .catch(() => null);
    if (!fault) return rename(from, to);
    const state = JSON.parse(await readFile(from, "utf8"));
    const receipt = Object.values(state.sessions)
      .flatMap(({ peerDeliveries }) => Object.values(peerDeliveries || {}))
      .find(({ prompt }) => prompt.endsWith("\n" + fault.body));
    if (
      (fault.point === "before-submit" &&
        receipt &&
        !receipt.confirmed &&
        !receipt.retry) ||
      (fault.point === "before-receipt" && receipt?.confirmed)
    ) {
      if (fault.point === "before-submit") await rename(from, to);
      await writeFile(file, "used");
      process.kill(process.pid, "SIGKILL");
      await new Promise(() => {});
    }
    return rename(from, to);
  };
  syncBuiltinESMExports();
}
