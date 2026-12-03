import React, { useEffect, useState } from "react";
import { rpc } from "../../store.js";
import { ActivityContent } from "./activity-content.jsx";

export function DeferredToolOutput({ item, threadId, cwd }) {
  const [loaded, setLoaded] = useState(null);
  const [error, setError] = useState("");
  const [attempt, retry] = useState(0);
  const { id, turnId } = item;

  useEffect(() => {
    let current = true;
    rpc("thread/items/read", { threadId, turnId, itemIds: [id] })
      .then(({ data }) => {
        if (!current) return;
        const full = data.find((entry) => entry.item.id === id)?.item;
        if (!full || full.outputDeferred) throw new Error("找不到完整工具输出");
        setLoaded(full);
      })
      .catch((failure) => {
        if (current) setError(failure.message);
      });
    return () => {
      current = false;
    };
  }, [id, turnId, threadId, attempt]);

  return (
    <>
      {!loaded &&
        (error ? (
          <p role="alert">
            已显示预览。读取完整输出失败，{error}{" "}
            <button
              className="secondary"
              onClick={() => {
                setError("");
                retry((value) => value + 1);
              }}
            >
              重试
            </button>
          </p>
        ) : (
          <p role="status">正在读取完整输出…</p>
        ))}
      <ActivityContent item={loaded || item} cwd={cwd} />
    </>
  );
}
