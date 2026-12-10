import { describe, it, expect } from "vitest";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

describe("benchmark", () => {
  it("new Hookable()", async () => {
    const code = /* js */ `
      import { Hookable } from "../src/index.ts";
      export default new Hookable()
    `;
    const { bytes, gzipSize } = await getBundleSize(code);
    if (process.env.DEBUG) {
      console.log("new Hookable():", { bytes, gzipSize });
    }
    // Includes per-name serial queue, call-time snapshots and aggregated
    // error collection for concurrent and re-entrant hook calls.
    expect(bytes).toBeLessThan(4100);
    expect(gzipSize).toBeLessThan(1650);
  });

  it("new HookableCore()", async () => {
    const code = /* js */ `
      import { HookableCore } from "../src/index.ts";
      export default new HookableCore()
    `;
    const { bytes, gzipSize } = await getBundleSize(code);
    if (process.env.DEBUG) {
      console.log("new HookableCore():", { bytes, gzipSize });
    }
    // Includes error-aggregating serial runner while staying dependency free.
    expect(bytes).toBeLessThan(850);
    expect(gzipSize).toBeLessThan(480);
  });
});

async function getBundleSize(code: string) {
  const res = await build({
    bundle: true,
    metafile: true,
    write: false,
    minify: true,
    format: "esm",
    platform: "node",
    outfile: "index.mjs",
    stdin: {
      contents: code,
      resolveDir: fileURLToPath(new URL(".", import.meta.url)),
      sourcefile: "index.mjs",
      loader: "js",
    },
  });

  const { bytes } = res.metafile.outputs["index.mjs"];
  const gzipSize = zlib.gzipSync(res.outputFiles[0].text).byteLength;
  return {
    bytes,
    gzipSize,
    // output: new TextDecoder().decode(res.outputFiles[0].contents),
  };
}
