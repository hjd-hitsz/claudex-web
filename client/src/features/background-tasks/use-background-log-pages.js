import { useRef, useState } from "react";
import { rpc } from "../../store.js";
import { backgroundTaskParams } from "./background-task-address.js";

export function useBackgroundLogPages(task, result, owner) {
  const key = JSON.stringify([owner, result?.logIdentity, result?.offset]);
  const generation = useRef(key);
  generation.current = key;
  const [state, setState] = useState({
    key,
    output: "",
    offset: null,
    loading: false,
    error: "",
  });
  const page =
    state.key === key
      ? state
      : { output: "", offset: null, loading: false, error: "" };
  const offset = page.offset ?? result?.offset;
  async function earlier() {
    setState({ ...page, key, loading: true, error: "" });
    try {
      const log = await rpc("thread/backgroundTasks/read", {
        ...backgroundTaskParams(task),
        logOffset: Math.max(0, offset - 8192),
        logCursor: true,
      });
      if (generation.current !== key) return;
      if (log.logIdentity !== result.logIdentity)
        throw new Error("日志文件已更新，请刷新后读取");
      // Only prepend the requested range; the final page may overlap the current tail.
      const bytes = new TextEncoder()
        .encode(log.output)
        .slice(0, offset - log.offset);
      setState({
        key,
        offset: log.offset,
        output: new TextDecoder().decode(bytes) + page.output,
        loading: false,
        error: "",
      });
      return (
        new TextDecoder().decode(bytes) + page.output + (result?.output || "")
      );
    } catch (error) {
      if (generation.current === key)
        setState({ ...page, key, loading: false, error: error.message });
    }
  }
  return {
    ...page,
    earlier,
    hasEarlier: offset > 0,
    output: page.output + (result?.output || ""),
  };
}
