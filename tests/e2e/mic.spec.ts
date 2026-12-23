// The mic beside a free-text box (mw-mr4xgrw.76), at the phone's size: hold it on the store form's Notes, the words appear as
// voice-kit's fake recogniser says them, they stay on release, and only Save saves them. A browser with no recogniser draws no mic.
import { expect, test } from "@playwright/test";
import { micInitScript } from "voice-kit/testing/mic";
import { shot } from "./shot";

test.use({ viewport: { width: 390, height: 844 } });

test("hold the mic by Notes: the words appear while held, stay on release, and Save keeps them", async ({ page }) => {
  await page.addInitScript(micInitScript({ openMs: 10 }));
  await page.goto("stores/new");
  await page.getByLabel("Store Name", { exact: true }).fill("Costco");
  const notes = page.getByLabel("Notes (optional)");
  await notes.fill("Side door.");

  const mic = page.getByRole("button", { name: "Hold to talk: Notes" });
  await mic.scrollIntoViewIfNeeded();
  await mic.hover();
  await page.mouse.down();
  await expect(notes).toHaveValue(/^Side door\. Please read/);
  await expect(mic).toHaveAttribute("data-state", "listening");
  // his words are on the screen while he holds, and the mic is a full touch target beside the box, not over it
  await expect(notes).toBeInViewport();
  const [field, button] = [await notes.boundingBox(), await mic.boundingBox()];
  expect(button!.width).toBeGreaterThanOrEqual(44);
  expect(button!.x).toBeGreaterThanOrEqual(field!.x + field!.width);
  expect(button!.x + button!.width).toBeLessThanOrEqual(390);
  await shot(page, "mic-listening");
  await page.mouse.up();
  await expect(mic).toHaveAttribute("data-state", "idle");

  const said = await notes.inputValue();
  expect(said).toMatch(/^Side door\. Please read/);
  await expect(page).toHaveURL(/stores\/new$/);
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page).not.toHaveURL(/stores\/new$/);
  const kept = await page.evaluate(
    () =>
      new Promise<string[]>((resolve, reject) => {
        const open = indexedDB.open("TradeTrackerDB");
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const all = open.result.transaction("stores").objectStore("stores").getAll();
          all.onsuccess = () => resolve((all.result as { notes?: string }[]).map((s) => s.notes ?? ""));
        };
      }),
  );
  expect(kept).toEqual([said]);
});

test("with no speech support there is no mic and the box works as before", async ({ page }) => {
  await page.addInitScript(() => {
    for (const name of ["SpeechRecognition", "webkitSpeechRecognition"]) Object.defineProperty(window, name, { value: undefined, configurable: true });
  });
  await page.goto("stores/new");
  await expect(page.getByLabel("Store Name", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: /^Hold to talk/ })).toHaveCount(0);
  await page.getByLabel("Notes (optional)").fill("Typed");
  await expect(page.getByLabel("Notes (optional)")).toHaveValue("Typed");
});
