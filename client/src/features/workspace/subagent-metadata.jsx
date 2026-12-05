import React, { useLayoutEffect, useRef, useState } from "react";
import { CheckCircle2, ChevronDown } from "lucide-react";
import { DelegationContext } from "../conversation/delegation-context.jsx";

const compactQuery = "(max-width: 350px) and (max-height: 600px)";

export function SubAgentMetadata({ status, label, model, effort, context }) {
  const [compact, setCompact] = useState(
    () => globalThis.matchMedia?.(compactQuery).matches || false,
  );
  const container = useRef(),
    details = useRef();
  useLayoutEffect(() => {
    const media = globalThis.matchMedia?.(compactQuery);
    if (!container.current || !media) return;
    const resize = () => {
      if (!media.matches && details.current?.contains(document.activeElement))
        container.current.focus({ preventScroll: true });
      setCompact(media.matches);
    };
    const dismiss = (event) => {
      if (details.current?.open && !details.current.contains(event.target)) {
        if (details.current.contains(document.activeElement))
          details.current
            .querySelector("summary")
            .focus({ preventScroll: true });
        details.current.open = false;
      }
    };
    media.addEventListener("change", resize);
    document.addEventListener("pointerdown", dismiss);
    return () => {
      media.removeEventListener("change", resize);
      document.removeEventListener("pointerdown", dismiss);
    };
  }, []);
  const fields = (
    <div
      className="subagent-meta-fields"
      role={compact ? "group" : undefined}
      aria-label={compact ? "完整执行信息" : undefined}
      tabIndex={compact ? 0 : undefined}
    >
      {model && <span>{model}</span>}
      {effort && <span>思考强度 {effort}</span>}
      <DelegationContext context={context} />
    </div>
  );
  return (
    <div
      className="subagent-meta"
      role="group"
      aria-label="执行信息"
      tabIndex={-1}
      ref={container}
    >
      <span data-status={status}>
        {status === "completed" ? <CheckCircle2 size={13} /> : null}
        {label}
      </span>
      {compact && (model || effort || context) ? (
        <details
          className="subagent-meta-overflow"
          ref={details}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              details.current.open = false;
              details.current.querySelector("summary").focus();
            }
          }}
        >
          <summary>
            执行信息
            <ChevronDown size={13} />
          </summary>
          {fields}
        </details>
      ) : (
        fields
      )}
    </div>
  );
}
