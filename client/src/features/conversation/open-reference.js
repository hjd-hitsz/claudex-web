import { openThread, report, rpc } from "../../store.js";

export async function openConversationReference(address) {
  try {
    const id = address.startsWith("conversation:")
      ? (await rpc("lan/conversations/resolve", { address })).resourceId
      : address;
    await openThread(id);
  } catch (error) {
    report(error);
  }
}
