// The first scan with no signal (mw-mr4xgrw.112): the barcode reader's WebAssembly ships with the app, so it must load with every other
// origin refused, and with the network off altogether after the service worker has precached the app. The camera is a canvas stream
// showing an EAN-13 barcode, and the scan is read into the New item form's barcode box.
import { expect, test, type Page } from "@playwright/test";
import { shot } from "./shot";

const BARCODE = "4006381333931";

/** getUserMedia answers with a picture of BARCODE as an EAN-13, drawn on a canvas. */
async function fakeBarcodeCamera(page: Page): Promise<void> {
  await page.addInitScript((code: string) => {
    const L = ["0001101", "0011001", "0010011", "0111101", "0100011", "0110001", "0101111", "0111011", "0110111", "0001011"];
    const PARITY = ["LLLLLL", "LLGLGG", "LLGGLG", "LLGGGL", "LGLLGG", "LGGLLG", "LGGGLL", "LGLGLG", "LGLGGL", "LGGLGL"];
    const invert = (bits: string) => [...bits].map((b) => (b === "1" ? "0" : "1")).join("");
    const digits = [...code].map(Number);
    const parity = PARITY[digits[0]!]!;
    const left = digits.slice(1, 7).map((d, i) => (parity[i] === "L" ? L[d]! : [...invert(L[d]!)].reverse().join("")));
    const right = digits.slice(7).map((d) => invert(L[d]!));
    const modules = `101${left.join("")}01010${right.join("")}101`;

    navigator.mediaDevices.getUserMedia = async () => {
      const canvas = document.createElement("canvas");
      canvas.width = 640;
      canvas.height = 480;
      const context = canvas.getContext("2d")!;
      const draw = () => {
        context.fillStyle = "#fff";
        context.fillRect(0, 0, canvas.width, canvas.height);
        context.fillStyle = "#000";
        const width = 4;
        const x = (canvas.width - modules.length * width) / 2;
        [...modules].forEach((bit, i) => {
          if (bit === "1") context.fillRect(x + i * width, 140, width, 200);
        });
      };
      draw();
      // a canvas stream only sends a frame when the canvas is painted
      setInterval(draw, 100);
      return canvas.captureStream(10);
    };
  }, BARCODE);
}

async function scanIntoNewItem(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Scan barcode" }).click();
  await expect(page.getByLabel("Barcode or PLU Code")).toHaveValue(BARCODE, { timeout: 20_000 });
}

test("the first scan reads a barcode with every other origin refused", async ({ page, baseURL }) => {
  const origin = new URL(baseURL!).origin;
  const refused: string[] = [];
  await page.route("**/*", async (route) => {
    const url = route.request().url();
    if (new URL(url).origin === origin) return route.continue();
    refused.push(url);
    return route.abort();
  });
  await fakeBarcodeCamera(page);

  await page.goto("items/new");
  await scanIntoNewItem(page);
  expect(refused.filter((url) => url.includes(".wasm") || url.includes("jsdelivr"))).toEqual([]);
  await shot(page, "scanner-offline");
});

test.describe("with the service worker", () => {
  test.use({ serviceWorkers: "allow" });

  test("the first scan reads a barcode with the network off", async ({ page, context }) => {
    await fakeBarcodeCamera(page);
    await page.goto("items/new");
    // the worker is active only once its precache has been filled
    await page.evaluate(async () => {
      await navigator.serviceWorker.ready;
    });
    await context.setOffline(true);
    await page.reload();

    await scanIntoNewItem(page);
  });
});

// The reader's .wasm is answered by the precache, so a runtime route for .wasm files would never serve (mw-mr4xgrw.130).
test("the built worker precaches the reader's .wasm and has no other cache for it", async ({ request }) => {
  const worker = await (await request.get("sw.js")).text();
  expect(worker).toMatch(/url:"assets\/zxing_reader-[\w-]+\.wasm"/);
  expect(worker).not.toContain("wasm-cache");
});
