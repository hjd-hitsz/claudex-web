export async function backgroundSidebarDom(page) {
  return page.evaluate(() => {
    const sidebar = document.querySelector(".context-background-tasks");
    const rect = (element) => {
      const { x, y, width, height } = element.getBoundingClientRect();
      return { x, y, width, height };
    };
    const centerY = ({ y, height }) => y + height / 2;
    const headings = [
      ...(sidebar?.querySelectorAll(".background-task-group-heading") || []),
    ].map((heading) => {
      const name = heading.querySelector(".background-task-group-name");
      return {
        kind: heading.querySelector("small").innerText,
        name: name?.innerText ?? "",
        scope: heading.parentElement.getAttribute("aria-label"),
        lines: name
          ? Math.round(
              name.clientHeight / parseFloat(getComputedStyle(name).lineHeight),
            )
          : 0,
        horizontalOverflow: name ? name.scrollWidth - name.clientWidth : 0,
        scrollable: name ? getComputedStyle(name).overflowX === "auto" : false,
        noWrap: name ? getComputedStyle(name).whiteSpace === "nowrap" : true,
      };
    });
    const rows = [...(sidebar?.querySelectorAll("li") || [])].map((row) => {
      const select = row.querySelector(".background-task-select");
      const title = select.querySelector("strong");
      const stop = row.querySelector("button.icon-button");
      const titleRect = rect(title);
      const stopRect = rect(stop);
      return {
        scope: row.closest("[role=group]").getAttribute("aria-label"),
        title: title.innerText,
        times: select.querySelector(".background-task-times")?.innerText,
        stop: stop.getAttribute("aria-label"),
        stopRect,
        titleRect,
        iconOffset:
          centerY(rect(select.querySelector("svg"))) - centerY(titleRect),
        stopOffset: centerY(stopRect) - centerY(titleRect),
        overlapsStop: titleRect.x + titleRect.width > stopRect.x,
      };
    });
    return {
      viewport: {
        width: innerWidth,
        height: innerHeight,
        dpr: devicePixelRatio,
      },
      heading: sidebar?.querySelector(".context-section-heading")?.innerText,
      composerCounter: [...document.querySelectorAll("button[aria-label]")]
        .map((button) => button.getAttribute("aria-label"))
        .find((label) => label.startsWith("后台终端，")),
      headings,
      rows,
    };
  });
}
