import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export async function build(output) {
  const source = dirname(fileURLToPath(import.meta.url));
  await mkdir(output, { recursive: true });
  async function asset(name, content) {
    const hash = createHash("sha256").update(content).digest("hex").slice(0, 16);
    const filename = name.replace(".mjs", `.${hash}.mjs`);
    await writeFile(join(output, filename), content);
    return filename;
  }
  let demo = await readFile(join(source, "demo.mjs"), "utf8");
  for (const name of ["staticmesh.mjs", "sharing.mjs"]) {
    const content = await readFile(join(source, name), "utf8");
    const filename = await asset(name, content);
    demo = demo.replace(`"./${name}"`, `"./${filename}"`);
    // Preserve the documented public module URLs for library consumers.
    await writeFile(join(output, name), content);
  }
  const filename = await asset("demo.mjs", demo);
  const html = await readFile(join(source, "index.html"), "utf8");
  await writeFile(join(output, "index.html"), html.replace('src="./demo.mjs"', `src="./${filename}"`));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await build(resolve(process.argv[2] || "_site"));
}
