function validate(value) {
  if (!value || !["offer", "answer"].includes(value.type) ||
      typeof value.sdp !== "string" || !value.sdp.trim()) {
    throw new TypeError("This is not a valid StaticMesh invitation or response.");
  }
  if (value.version !== 1 || typeof value.session !== "string" ||
      !/^[a-zA-Z0-9-]{1,64}$/.test(value.session)) {
    throw new TypeError("This StaticMesh link is invalid or uses an unsupported version.");
  }
  return { version: 1, session: value.session, type: value.type, sdp: value.sdp };
}

export function createShareURL(base, session, description) {
  const value = validate({ ...description, version: 1, session });
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  const encoded = btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join(""))
    .replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
  const url = new URL(base);
  url.search = "";
  url.hash = `mesh=${encoded}`;
  return url.href;
}

export function parseShareURL(input) {
  let url;
  try {
    url = new URL(input);
  } catch {
    throw new TypeError("Paste the complete invitation or response URL.");
  }
  const encoded = new URLSearchParams(url.hash.slice(1)).get("mesh");
  if (!encoded || !/^[A-Za-z0-9_-]+$/.test(encoded)) {
    throw new TypeError("This URL does not contain a StaticMesh invitation or response.");
  }
  let value;
  try {
    const bytes = Uint8Array.from(atob(encoded.replaceAll("-", "+").replaceAll("_", "/")), char => char.charCodeAt(0));
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new TypeError("The StaticMesh link is damaged. Ask for the complete link again.");
  }
  return validate(value);
}
