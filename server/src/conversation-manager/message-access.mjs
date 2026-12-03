import { sameAddress } from "./address.mjs";

export function messageParticipant(store, id, actor, recipientOnly = false) {
  const item = store.get(id);
  if (
    !item ||
    (!sameAddress(item.to, actor) &&
      (recipientOnly || !sameAddress(item.from, actor)))
  )
    throw new Error(
      recipientOnly
        ? "当前会话无法回复这条消息，请使用自己收到的原消息 ID。"
        : "当前会话无法访问这条消息",
    );
  return item;
}
