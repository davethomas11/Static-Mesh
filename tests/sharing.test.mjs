import { test } from "node:test";
import assert from "node:assert/strict";
import { createShareURL, parseShareURL } from "../sharing.mjs";

test("offer and answer links round-trip with unicode and project subpaths", () => {
  for (const type of ["offer", "answer"]) {
    const description = { type, sdp: "v=0\r\nexample \u00e9 \ud83d\ude80\r\n" };
    const link = createShareURL("https://example.com/Static-Mesh/?old=1#old", "session-1", description);
    assert.equal(new URL(link).pathname, "/Static-Mesh/");
    assert.equal(new URL(link).search, "");
    assert.match(new URL(link).hash, /^#mesh=[A-Za-z0-9_-]+$/);
    assert.deepEqual(parseShareURL(link), { ...description, version: 1, session: "session-1" });
  }
});

test("rejects damaged links and invalid descriptions", () => {
  for (const input of ["", "not a link", "https://example.com/", "https://example.com/#mesh=invalid",
    "https://example.com/#mesh=!!!"]) {
    assert.throws(() => parseShareURL(input), TypeError);
  }
  assert.throws(() => createShareURL("https://example.com", "a", { type: "offer", sdp: "" }), /valid/);
  assert.throws(() => createShareURL("https://example.com", "", { type: "offer", sdp: "x" }), /version/);
});

test("rejects unsupported versions and missing sessions", () => {
  for (const value of [{ version: 2, session: "a" }, { version: 1 }]) {
    const encoded = btoa(JSON.stringify({ ...value, type: "offer", sdp: "x" }));
    assert.throws(() => parseShareURL(`https://example.com/#mesh=${encoded}`), TypeError);
  }
});
