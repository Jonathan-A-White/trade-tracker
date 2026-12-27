/// <reference types="vitest/globals" />
import "fake-indexeddb/auto";
import "@testing-library/jest-dom/vitest";

import { configure } from "@testing-library/react";
import { IDBFactory } from "fake-indexeddb";
import { ASYNC_WAIT_MS } from "pwa-kit/test-preset";

// findBy* and waitFor wait the loaded-host budget, not testing-library's 1 s
configure({ asyncUtilTimeout: ASYNC_WAIT_MS });

// jsdom has no ResizeObserver, and the price chart asks for one. It is set here and not stubbed per
// test: a describe's afterEach unstubs before testing-library unmounts the page, so a chart effect
// still pending then must find one.
globalThis.ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
};

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
});
