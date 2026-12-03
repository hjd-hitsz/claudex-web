import { decodeHTMLStrict } from "entities";

const codeSourceMarker = /<!--claudex-code-source:[^\s<>]+-->/g;
const codeLine =
  /^(?: {4}|\t|(?:def|class|import|function|const|let)\s+\S|from\s+\S+\s+import\b|#!|[{};]+$)/;
const untitled = "Claude Code 对话";

export function plainName(name) {
  return typeof name === "string" ? compactName(decodeHTMLStrict(name)) : "";
}

function compactName(name) {
  return name.replace(/\s+/g, " ").trim();
}

function legacyPromptName(text) {
  let fence;
  let hasCode = false;
  const lines = plainPrompt(text);
  // The SDK flattens line breaks in its first-prompt metadata.
  const inlineFence =
    lines.length === 1 ? lines[0].search(/\x60{3,}|~{3,}/) : -1;
  if (inlineFence >= 0) {
    lines[0] = lines[0].slice(0, inlineFence);
    hasCode = true;
  }
  const prose = lines.filter((line) => {
    const delimiter = line.trim().match(/^(\x60{3,}|~{3,})(.*)$/);
    if (fence) {
      if (delimiter && delimiter[1].startsWith(fence) && !delimiter[2])
        fence = undefined;
      return false;
    }
    if (delimiter) fence = delimiter[1];
    const code = Boolean(fence) || codeLine.test(line);
    hasCode ||= code;
    return !code;
  });
  const title = compactName(prose.join(" "));
  if (!title) return hasCode ? "分析所附代码" : "";
  if (hasCode && /^(逐行解释|解释|分析|检查|修复)$/.test(title))
    return title + "所附代码";
  return [...title].slice(0, 60).join("");
}

function plainPrompt(text) {
  return typeof text === "string"
    ? decodeHTMLStrict(text.replace(codeSourceMarker, "")).split(/\r?\n/)
    : [];
}

function matchesPrompt(title, prompt) {
  const name = plainName(title);
  const first = plainName(prompt);
  return Boolean(
    name && first && (name === first || name === legacyPromptName(prompt)),
  );
}

export function isFirstPromptFork(title, prompt) {
  return Boolean(
    title?.endsWith(" (fork)") &&
    (matchesPrompt(title.slice(0, -7), prompt) ||
      /claudex-paste\b/.test(title)),
  );
}

export function claudeDisplayName({ name, nameSource, nameFormat }) {
  if (nameSource === "manual") return name;
  if (nameSource === "native")
    return nameFormat === "plain" ? name : plainName(name);
}

export function claudeForkTitle(session) {
  return claudeDisplayName(session) || untitled;
}
