// The store form at a small phone's width (mw-mr4xgrw.294): the City box shared a row with State, and its mic took a part of its half, so
// it showed about 11 characters. City now has room for a town's whole name.
import { expect, test } from "@playwright/test";
import { shot } from "./shot";

test.use({ viewport: { width: 360, height: 740 } });

test("at 360 px wide the City box holds a town's name and nothing on the form is cut off", async ({ page }) => {
  await page.goto("/stores/new");
  const city = page.getByLabel("City", { exact: true });
  await city.fill("South Burlington");

  const box = await city.boundingBox();
  expect(box!.width).toBeGreaterThanOrEqual(180);
  expect(await city.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);

  // every box and button of the form is whole, inside the screen
  const controls = page.locator("form").locator("input, select, textarea, button");
  for (const control of await controls.all()) {
    if (!(await control.isVisible())) continue;
    const at = (await control.boundingBox())!;
    expect(at.x).toBeGreaterThanOrEqual(0);
    expect(at.x + at.width).toBeLessThanOrEqual(360);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  await shot(page, "store-form-360");
});

// The same in the real browser, whose Back and history are its own (mw-mr4xgrw.295): a finished form is not behind him.
test("Back after Save and after a delete returns to Settings, never to the form", async ({ page }) => {
  await page.goto("/settings");
  await page.getByRole("link", { name: /^Stores/ }).click();
  await page.getByRole("link", { name: "Add store" }).click();
  await page.getByLabel("Store Name", { exact: true }).fill("Corner Shop");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page).toHaveURL(/\/stores$/);

  await page.getByRole("button", { name: /Corner Shop/ }).click();
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page).toHaveURL(/\/stores$/);

  await page.getByRole("button", { name: /Corner Shop/ }).click();
  await page.getByRole("button", { name: "Delete Store" }).click();
  await page.getByRole("button", { name: "Delete Store" }).click();
  await expect(page).toHaveURL(/\/stores$/);

  await page.goBack();
  await expect(page).toHaveURL(/\/settings/);
});
