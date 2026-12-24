// The update tap with real service workers (mw-mr4xgrw.101: "I keep tapping update ready tap to reload on it does it but then
// the banner keeps staying up top"). The spec serves dist/ itself, so it can put up a second build: the same files with another
// sw.js (index.html at a new revision, marked with a meta tag) and a changelog with news. A request the old worker never
// finishes is /hang, which the served sw.js is given a handler for (HOLD) and this server leaves open.
import { expect, test, type Page } from "@playwright/test";
import { readFileSync, existsSync, statSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join, resolve } from "node:path";
import { shot } from "./shot";

// A cached worker is the point here, so this spec allows what the config blocks.
test.use({ serviceWorkers: "allow" });

// The tap waits 10 s for the new worker before it reloads anyway (pwa-kit's TAKE_OVER_PATIENCE_MS).
const PAST_PATIENCE = { timeout: 25_000 };

const DIST = resolve("dist");
const TYPES: Record<string, string> = {
  ".js": "application/javascript",
  ".css": "text/css",
  ".html": "text/html",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webmanifest": "application/manifest+json",
  ".md": "text/markdown",
};

// The app's own worker answers only from its precache, so the spec adds the one request it never finishes.
const HOLD = `\nself.addEventListener("fetch", (e) => { if (new URL(e.request.url).pathname === "/hang") e.respondWith(fetch(e.request)); });\n`;

function newWorker(): string {
  const old = readFileSync(join(DIST, "sw.js"), "utf-8");
  const changed = old.replace(/(url:"index\.html",revision:)"[^"]*"/, '$1"new-build"');
  if (changed === old) throw new Error("sw.js has no index.html precache entry to change");
  return changed;
}

interface Site {
  url: string;
  /** From now on the server has the new build. */
  putUpNewBuild(): void;
  /** The requests left open, answered at last. */
  endHungRequests(): void;
  hung: () => number;
  close(): Promise<void>;
}

async function serveDist(): Promise<Site> {
  let isNew = false;
  const open: ServerResponse[] = [];
  const server: Server = createServer((request, response) => {
    const path = decodeURIComponent((request.url ?? "/").split("?")[0]!);
    if (path === "/hang") {
      open.push(response);
      return;
    }
    let file = join(DIST, path);
    if (!existsSync(file) || statSync(file).isDirectory()) file = join(DIST, "index.html");
    let body: string | Buffer = readFileSync(file);
    if (path === "/sw.js") body = (isNew ? newWorker() : body.toString()) + HOLD;
    if (isNew && path === "/changelog.md") body = "# What's new\n\n## 999999.0.0\n- New: Something to reload for.\n";
    if (isNew && file === join(DIST, "index.html")) body = body.toString().replace("<head>", '<head><meta name="build" content="new">');
    response.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream", "cache-control": "no-cache" });
    response.end(body);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return {
    url: `http://localhost:${(server.address() as AddressInfo).port}/`,
    putUpNewBuild: () => {
      isNew = true;
    },
    endHungRequests: () => {
      for (const response of open.splice(0)) {
        response.writeHead(404);
        response.end();
      }
    },
    hung: () => open.length,
    close: () =>
      new Promise<void>((done) => {
        server.closeAllConnections();
        server.close(() => done());
      }),
  };
}

let site: Site;
test.beforeEach(async () => {
  site = await serveDist();
});
test.afterEach(async () => {
  await site.close();
});

const build = (page: Page) => page.evaluate(() => document.querySelector('meta[name="build"]')?.getAttribute("content") ?? "old");

/** The old build open and controlled by its worker, the new one put up and its banner showing. Returns a count of page loads. */
async function oldBuildOffered(page: Page): Promise<() => number> {
  await page.goto(site.url);
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
  await page.reload();
  await expect.poll(() => page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true);
  site.putUpNewBuild();
  await page.evaluate(async () => void (await (await navigator.serviceWorker.getRegistration())!.update()));
  await expect(page.getByRole("button", { name: "Update ready, tap to reload" })).toBeVisible({ timeout: 20_000 });
  expect(await build(page)).toBe("old");
  let loads = 0;
  page.on("load", () => loads++);
  return () => loads;
}

test("nothing in flight: one tap takes the new build", async ({ page }) => {
  const loads = await oldBuildOffered(page);
  await page.getByRole("button", { name: "Update ready, tap to reload" }).click();
  await expect.poll(loads, PAST_PATIENCE).toBe(1);
  await expect.poll(() => build(page)).toBe("new");
  await expect(page.getByText(/Update ready|Updating|Close the app/)).toHaveCount(0);
  await page.waitForTimeout(2000);
  expect(loads()).toBe(1);
});

test("a request the old worker never finishes: one tap, one reload, no banner to tap again, then the new build by itself", async ({ page }) => {
  const loads = await oldBuildOffered(page);
  await page.evaluate(() => void fetch("/hang").catch(() => undefined));
  await expect.poll(site.hung).toBe(1);

  await page.getByRole("button", { name: "Update ready, tap to reload" }).click();
  await expect.poll(loads, PAST_PATIENCE).toBe(1);
  await expect(page.getByRole("status").filter({ hasText: "Close the app and open it again to finish the update." })).toBeVisible();
  await expect(page.getByRole("button", { name: /Update ready/ })).toHaveCount(0);
  expect(await build(page)).toBe("old");
  await shot(page, "update-banner-stuck");

  site.endHungRequests();
  await expect.poll(loads, PAST_PATIENCE).toBe(2);
  await expect.poll(() => build(page)).toBe("new");
  await expect(page.getByText(/Update ready|Updating|Close the app/)).toHaveCount(0);
  await page.waitForTimeout(2000);
  expect(loads()).toBe(2);
});
