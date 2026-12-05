import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "../build.mjs";

test("published HTML and module imports reference content-versioned files", async () => {
  const output = await mkdtemp(join(tmpdir(), "staticmesh-build-"));
  try {
    await build(output);
    const html = await readFile(join(output, "index.html"), "utf8");
    const script = html.match(/src="\.\/(demo\.[a-f0-9]{16}\.mjs)"/)?.[1];
    assert.ok(script, "entry script must be versioned");
    const demo = await readFile(join(output, script), "utf8");
    for (const name of ["staticmesh", "sharing"]) {
      const filename = demo.match(new RegExp(`"\\./(${name}\\.[a-f0-9]{16}\\.mjs)"`))?.[1];
      assert.ok(filename, `${name} import must be versioned`);
      assert.equal(await readFile(join(output, filename), "utf8"),
        await readFile(join(output, `${name}.mjs`), "utf8"));
    }
    await build(output);
    assert.equal(await readFile(join(output, "index.html"), "utf8"), html);
  } finally {
    await rm(output, { recursive: true, force: true });
  }
});
