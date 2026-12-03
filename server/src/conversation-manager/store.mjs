import { lstat, mkdir } from "node:fs/promises";

export async function ensureConversationDirectory(directory) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const stat = await lstat(directory);
  if (
    !stat.isDirectory() ||
    stat.uid !== process.getuid?.() ||
    stat.mode & 0o077
  )
    throw new Error("会话管理目录须由当前系统用户独占");
}
