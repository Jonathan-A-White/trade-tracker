// camera-scanner.ts imports the reader's WebAssembly from zxing-wasm, which is barcode-detector's dependency: the file imported by the app
// must be the one barcode-detector's own code was built against (mw-mr4xgrw.112). A second copy of zxing-wasm in node_modules would
// ship a file the loading code cannot run.
import { createRequire } from "node:module";
import { resolve } from "node:path";

const WASM = "zxing-wasm/reader/zxing_reader.wasm";

describe("the barcode reader's WebAssembly", () => {
  it("is the file of the zxing-wasm that barcode-detector loads", () => {
    const app = createRequire(resolve("package.json"));
    const detector = createRequire(app.resolve("barcode-detector/ponyfill"));
    expect(app.resolve(WASM)).toBe(detector.resolve(WASM));
  });
});
