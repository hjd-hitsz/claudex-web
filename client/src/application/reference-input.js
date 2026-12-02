import { archivedReferenceReason } from "../../../shared/conversation-reference-context.mjs";
import { textReferences } from "../domain/inline-references.js";
export async function referenceInputs(text, backendId) {
  const references = textReferences(text);
  const inputs = [];
  const seen = new Set();
  const nativeSkills = [];
  for (const reference of references) {
    const key = reference.kind + ":" + reference.path;
    if (seen.has(key)) continue;
    seen.add(key);
    if (reference.kind === "skill") {
      if (backendId === "claude") nativeSkills.push(reference.name);
      else {
        if (reference.path.startsWith("skill://"))
          throw new Error("请从 Codex 技能列表重新选择此技能。");
        inputs.push({
          type: "skill",
          name: reference.name,
          path: reference.path,
        });
      }
    }
    if (reference.kind === "thread") {
      inputs.push({
        type: "mention",
        name: reference.name,
        path: reference.path,
      });
    }
  }
  return {
    text: nativeSkills.length ? `/${nativeSkills[0]} ${text}` : text,
    inputs,
  };
}

export async function checkEditReferenceTargets(inputs, rpc) {
  for (const { type, path, name } of inputs) {
    if (type !== "mention" || !path?.startsWith("thread://")) continue;
    const { archived } = await rpc("lan/conversations/resolve", {
      address: path.slice(9),
    });
    if (archived)
      throw new Error(
        `会话引用「${name}」读取失败：${archivedReferenceReason}`,
      );
  }
}
