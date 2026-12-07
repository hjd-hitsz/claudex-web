export async function backgroundSidebarDom(page) {
  return page.evaluate(() => {
    const sidebar = document.querySelector(".context-card");
    const terminal = sidebar?.querySelector(".context-background-tasks");
    const agents = sidebar?.querySelector(".context-agents");
    const rect = (element) => {
      const { x, y, width, height } = element.getBoundingClientRect();
      return { x, y, width, height };
    };
    const centerY = ({ y, height }) => y + height / 2;
    const headingControls =
      "button, a[href], [role=button], [role=link], [tabindex]";
    const textLayout = (name) => {
      const style = getComputedStyle(name);
      return {
        lines: Math.round(name.clientHeight / parseFloat(style.lineHeight)),
        horizontalOverflow: name.scrollWidth - name.clientWidth,
        scrollable: ["auto", "scroll"].includes(style.overflowX),
        noWrap: style.whiteSpace === "nowrap",
        ellipsis: style.textOverflow === "ellipsis",
      };
    };
    const headings = [
      ...(terminal?.querySelectorAll(".background-task-group-heading") || []),
    ].map((heading) => {
      const name = heading.querySelector(".background-task-group-name");
      const identifier = heading.querySelector("code");
      const group = heading.closest("[role=group]");
      const scope = group.getAttribute("aria-label");
      return {
        kind: scope.split(" ")[0],
        name: name?.textContent ?? "",
        scope,
        tooltip: name?.title,
        identifier: identifier?.textContent,
        identifierOverflow: identifier
          ? identifier.scrollWidth - identifier.clientWidth
          : null,
        detailsButton:
          heading.querySelector("button")?.getAttribute("aria-label") ?? null,
        interactiveControls:
          Number(heading.matches(headingControls)) +
          heading.querySelectorAll(headingControls).length,
        ...(name ? textLayout(name) : { lines: 0 }),
      };
    });
    const agentRows = [
      ...(agents?.querySelectorAll(".context-agent-row") || []),
    ].map((row) => {
      const name = row.querySelector(".context-agent-title b");
      const status = row.querySelector("[data-status]");
      return {
        name: name.textContent,
        status: status.dataset.status,
        stateLabel: status.textContent,
        tooltip: row.title,
        identifier: row.querySelector("code")?.textContent,
        detailsButton: row.matches("button:not(:disabled)"),
        ...textLayout(name),
      };
    });
    const rows = [
      ...(sidebar?.querySelectorAll(".background-task-row") || []),
    ].map((row) => {
      const select = row.querySelector(".background-task-select");
      const title = select.querySelector("strong");
      const stop = row.querySelector("button.icon-button");
      const titleRect = rect(title);
      const stopRect = rect(stop);
      return {
        scope: row.closest("[role=group]").getAttribute("aria-label"),
        section: row.closest("section").getAttribute("aria-label"),
        title: title.innerText,
        tooltip: select.title,
        identifier: select.querySelector("code")?.textContent,
        times: select.querySelector(".background-task-times")?.innerText,
        stop: stop.getAttribute("aria-label"),
        stopRect,
        titleRect,
        iconOffset:
          centerY(rect(select.querySelector("svg"))) - centerY(titleRect),
        stopOffset: centerY(stopRect) - centerY(titleRect),
        overlapsStop: titleRect.x + titleRect.width > stopRect.x,
        ...textLayout(title),
      };
    });
    return {
      viewport: {
        width: innerWidth,
        height: innerHeight,
        dpr: devicePixelRatio,
      },
      heading: terminal?.querySelector(".context-section-heading")?.innerText,
      agents: agents?.querySelector(".context-section-heading")?.innerText,
      siblingSections: Boolean(
        terminal && agents && terminal.nextElementSibling === agents,
      ),
      terminalsInAgentSection:
        agents?.querySelectorAll(".background-task-row").length ?? 0,
      agentsInTerminalSection:
        terminal?.querySelectorAll(".context-agent-row").length ?? 0,
      composerCounter: [...document.querySelectorAll("button[aria-label]")]
        .map((button) => button.getAttribute("aria-label"))
        .find((label) => label.startsWith("后台终端，")),
      headings,
      agentRows,
      rows,
    };
  });
}
