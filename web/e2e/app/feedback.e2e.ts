// The account menu's way to report something, which is a link to a new GitHub
// issue, and the room every row of that menu has for its label.

import type { Page } from "@playwright/test";
import { EmulatedFirestore } from "../emulators.ts";
import {
  expect,
  freshEmail,
  profile,
  signInByEmail,
  test,
} from "../fixtures.ts";

const NEW_ISSUE_URL = "https://github.com/hafacc/kip/issues/new";

const firestore = new EmulatedFirestore();

/** the account menu's button, on whichever header is showing */
const you = (page: Page) =>
  page.locator('button[aria-label="You"]').filter({ visible: true }).first();

test("Send feedback opens a new GitHub issue in its own tab", async ({
  page,
  context,
}) => {
  // Answered here, so no check ever reaches GitHub.
  await context.route("https://github.com/**", (route) =>
    route.fulfill({ contentType: "text/html", body: "stub" }),
  );
  const uid = await signInByEmail(page, freshEmail("feedback-check"));
  await firestore.put(`users/${uid}`, profile("Reporter Under Test"));
  await page.goto("/");
  await you(page).click();
  const link = page.getByRole("menuitem", {
    name: "Send feedback",
    exact: true,
  });

  await test.step("the row links to a new issue", async () => {
    await expect(link).toBeVisible();
    await expect(link).toHaveAttribute("href", NEW_ISSUE_URL);
    await expect(link).toHaveAttribute("target", "_blank");
  });

  // SLACK, not whether anything wrapped: headless renders this text a shade
  // narrower than a real browser, so a row that wraps there can fit here with
  // nothing to spare.
  await test.step("no menu row runs to its edge", async () => {
    const rows = await page
      .getByRole("menu")
      .getByRole("menuitem")
      .evaluateAll((items) =>
        items.map((row) => {
          const style = getComputedStyle(row);
          const used = [...row.children].reduce(
            (sum, child) => sum + child.getBoundingClientRect().width,
            0,
          );
          const gaps =
            (row.children.length - 1) *
            Number.parseFloat(style.columnGap || "0");
          const inner =
            row.clientWidth -
            Number.parseFloat(style.paddingLeft) -
            Number.parseFloat(style.paddingRight);
          return {
            label: row.textContent?.trim() ?? "",
            slack: Math.round(inner - used - gaps),
          };
        }),
      );
    expect(rows.length, JSON.stringify(rows)).toBeGreaterThanOrEqual(4);
    expect(
      rows.filter((row) => row.slack < 16),
      "every row keeps 16px of slack",
    ).toEqual([]);
  });

  // Closing the menu removes the link in the middle of its own click.
  await test.step("a click opens the tab and shuts the menu", async () => {
    const opened = context.waitForEvent("page");
    await link.click();
    await expect(await opened).toHaveURL(NEW_ISSUE_URL);
    await expect(page.getByRole("menu")).toBeHidden();
  });

  await test.step("the arrow keys reach it and Space opens it", async () => {
    await page.bringToFront();
    await you(page).click();
    await expect(
      page.getByRole("menuitem", { name: "Your profile", exact: true }),
    ).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    await expect(link).toBeFocused();
    const opened = context.waitForEvent("page");
    await page.keyboard.press("Space");
    await expect(await opened).toHaveURL(NEW_ISSUE_URL);
    await expect(page.getByRole("menu")).toBeHidden();
  });
});
