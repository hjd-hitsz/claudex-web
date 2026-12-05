import assert from "node:assert/strict";
import { join } from "node:path";

const outline = (locator) =>
  locator.evaluate((element) => {
    const style = getComputedStyle(element);
    return {
      visible: element.matches(":focus-visible"),
      width: style.outlineWidth,
      style: style.outlineStyle,
      color: style.outlineColor,
      expectedColor: getComputedStyle(document.querySelector(".subagent-meta"))
        .color,
    };
  });

const assertKeyboard = (value) => {
  assert.equal(value.visible, true);
  assert.equal(value.style, "solid");
  assert.equal(value.width, "2px");
  assert.equal(value.color, value.expectedColor);
};

async function settleLayout(page) {
  await page.bringToFront();
  await page.evaluate(async () => {
    await new Promise((done) =>
      requestAnimationFrame(() => requestAnimationFrame(done)),
    );
    await Promise.allSettled(
      document
        .getAnimations()
        .filter(
          (animation) =>
            animation.effect?.getComputedTiming().iterations !== Infinity,
        )
        .map((animation) => animation.finished),
    );
  });
}

export async function verifySubagentFocus(page, zoom, output, delegated) {
  const name = delegated ? "delegated" : "native";
  const meta = page.locator(".subagent-meta");
  const section = page.locator(".subagent-conversation");
  const measurements = [];
  assert.equal(await meta.evaluate((e) => e.tabIndex), -1);
  for (const theme of ["light", "dark"]) {
    await zoom.selectOption("1");
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.waitForFunction(() => devicePixelRatio === 1);
    await page.evaluate((value) => {
      document.documentElement.dataset.theme = value;
    }, theme);
    await settleLayout(page);
    await meta.locator(":scope > span").first().click();
    const mouse = await outline(meta);
    assert.equal(mouse.visible, false);
    assert.equal(mouse.style, "none");
    await page.screenshot({
      path: join(output, `${name}-focus-mouse-${theme}.png`),
    });
    await section.focus();
    for (let index = 0; index < 6; index++) {
      await page.keyboard.press("Tab");
      assert.equal(
        await meta.evaluate((e) => e === document.activeElement),
        false,
      );
    }

    await page.setViewportSize({ width: 390, height: 844 });
    await zoom.selectOption("2");
    await page.waitForFunction(() => devicePixelRatio === 2);
    await settleLayout(page);
    const summary = page.locator(".subagent-meta-overflow summary");
    await summary.waitFor();
    await section.focus();
    for (let index = 0; index < 6; index++) {
      await page.keyboard.press("Tab");
      if (await summary.evaluate((e) => e === document.activeElement)) break;
    }
    assert(await summary.evaluate((e) => e === document.activeElement));
    assert(
      await summary.evaluate((element) => {
        const rect = element.getBoundingClientRect();
        return [
          rect.left + 4,
          (rect.left + rect.right) / 2,
          rect.right - 4,
        ].every((x) =>
          element.contains(
            document.elementFromPoint(x, (rect.top + rect.bottom) / 2),
          ),
        );
      }),
      "执行信息焦点入口应完整显示且不受侧栏覆盖",
    );
    const keyboard = await outline(summary);
    assertKeyboard(keyboard);
    await page.screenshot({
      path: join(output, `${name}-focus-keyboard-${theme}.png`),
    });
    await page.keyboard.press("Enter");
    await page.keyboard.press("Tab");
    const fields = page.getByRole("group", {
      name: "完整执行信息",
      exact: true,
    });
    assert(await fields.evaluate((e) => e === document.activeElement));
    const popup = await outline(fields);
    assertKeyboard(popup);
    await page.keyboard.press("Escape");
    assert(await summary.evaluate((e) => e === document.activeElement));
    await meta.locator(":scope > span").first().click();
    assert.equal((await outline(meta)).style, "none");
    assert.equal((await outline(summary)).style, "none");
    await page.screenshot({
      path: join(output, `${name}-focus-mouse-compact-${theme}.png`),
    });
    measurements.push({ theme, mouse, keyboard, popup });
  }
  return { name, measurements };
}
