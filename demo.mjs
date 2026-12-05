import { createRoom } from "./staticmesh.mjs";
import { createShareURL, parseShareURL } from "./sharing.mjs";

const element = id => document.getElementById(id);
const base = new URL(".", location.href).href;
let room;
let session;
let pendingOffer;
let response;
let busy = false;
const bridge = typeof BroadcastChannel === "function" ? new BroadcastChannel("staticmesh-responses") : null;

function status(text, kind = "waiting") {
  element("status").textContent = text;
  element("status").dataset.kind = kind;
}

function error(error) {
  element("error").textContent = error.message;
  element("error").hidden = false;
}

function message(who, data) {
  const item = document.createElement("p");
  const label = document.createElement("strong");
  label.textContent = `${who}: `;
  item.append(label, typeof data === "string" ? data : JSON.stringify(data));
  element("messages").append(item);
  element("messages").scrollTop = element("messages").scrollHeight;
}

function makeRoom() {
  const next = createRoom();
  room = next;
  next.on("connected", () => {
    status("Connected. Your messages now travel over WebRTC.", "connected");
    element("chat").hidden = false;
    element("share").hidden = true;
    element("import").hidden = true;
    element("send").disabled = false;
    element("message").disabled = false;
    element("message").focus();
  });
  next.on("disconnected", () => {
    status("Disconnected. Start over to make a new connection.");
    element("send").disabled = true;
    element("message").disabled = true;
  });
  next.on("message", data => message("Peer", data));
  next.on("error", error);
  element("restart").hidden = false;
  return next;
}

function share(description) {
  element("local").value = createShareURL(base, session, description);
  element("share").hidden = false;
  const isOffer = description.type === "offer";
  element("share-title").textContent = isOffer ? "2. Send your invitation" : "2. Send your response";
  element("share-help").textContent = isOffer
    ? "Send this link privately to your friend. Keep this tab open while they join."
    : "Send this link back to the creator. Keep this tab open while they complete the connection.";
}

async function run(action) {
  if (busy) return;
  busy = true;
  element("error").hidden = true;
  for (const button of document.querySelectorAll("[data-action]")) button.disabled = true;
  try {
    await action();
  } catch (failure) {
    error(failure);
    if (!room || room.phase === "closed") status("Unable to connect. Start over to try again.");
  } finally {
    busy = false;
    for (const button of document.querySelectorAll("[data-action]")) button.disabled = false;
  }
}

async function accept(value) {
  if (!room || room.phase !== "awaiting-answer") {
    throw new Error("Return to the original creator tab and paste this response there. Do not close or reload that tab.");
  }
  if (value.session !== session) throw new Error("This response belongs to a different invitation.");
  status("Connecting to your friend...");
  await room.acceptAnswer(value);
}

function load(value) {
  element("start").hidden = true;
  element("import").hidden = false;
  element("restart").hidden = false;
  if (value.type === "offer") {
    if (room) throw new Error("Start over before joining a different invitation.");
    pendingOffer = value;
    session = value.session;
    element("import-title").textContent = "1. Join your friend's invitation";
    element("import-help").textContent = "Select Join to create a response link, then send that link back to your friend.";
    element("remote").hidden = true;
    element("remote-label").hidden = true;
    element("import-button").textContent = "Join invitation";
    status("Invitation ready. Join when you are ready.");
  } else {
    response = value;
    element("import-title").textContent = "Complete the connection";
    element("import-help").textContent = "Keep the original creator tab open in this browser. Send the response to it below, or paste this URL into that tab.";
    element("remote").value = createShareURL(base, value.session, value);
    element("import-button").textContent = "Send to creator tab";
    status("Response ready for the original creator tab.");
  }
}

element("create").addEventListener("click", () => run(async () => {
  session = crypto.randomUUID();
  const next = makeRoom();
  element("start").hidden = true;
  status("Preparing your invitation. This can take up to 30 seconds...");
  share(await next.createOffer());
  element("import").hidden = false;
  element("import-title").textContent = "3. Complete the connection";
  element("import-help").textContent = "When your friend sends a response link, paste it here. You can also open it in another tab of this same browser.";
  element("import-button").textContent = "Connect";
  status("Waiting for your friend's response.");
}));

element("join").addEventListener("click", () => {
  element("start").hidden = true;
  element("import").hidden = false;
  element("restart").hidden = false;
  element("remote").focus();
});

element("import-form").addEventListener("submit", event => {
  event.preventDefault();
  run(async () => {
    if (pendingOffer) {
      const next = makeRoom();
      status("Preparing your response. This can take up to 30 seconds...");
      share(await next.createAnswer(pendingOffer));
      pendingOffer = null;
      element("import").hidden = true;
      if (!next.connected) status("Send your response link back to the creator.");
      return;
    }
    const value = parseShareURL(element("remote").value.trim());
    if (value.type === "offer") {
      load(value);
    } else if (room) {
      await accept(value);
    } else {
      response = value;
      if (!bridge) throw new Error("Paste this response URL into the original creator tab to connect.");
      bridge.postMessage({ kind: "answer", value });
      status("Response sent to open creator tabs. If nothing happens, paste it into the original creator tab.");
    }
  });
});

bridge?.addEventListener("message", event => {
  const data = event.data;
  if (data?.kind === "answer" && room?.phase === "awaiting-answer" && data.value?.session === session) {
    run(async () => {
      const value = parseShareURL(createShareURL(base, session, data.value));
      await accept(value);
      bridge.postMessage({ kind: "accepted", session });
    });
  } else if (data?.kind === "accepted" && response?.session === data.session) {
    status("Response accepted. Return to the original creator tab to chat.", "connected");
    element("import").hidden = true;
  }
});

element("copy").addEventListener("click", () => run(async () => {
  try {
    await navigator.clipboard.writeText(element("local").value);
    element("copy").textContent = "Copied!";
    setTimeout(() => { element("copy").textContent = "Copy link"; }, 2000);
  } catch {
    element("local").focus();
    element("local").select();
    throw new Error("Clipboard access was blocked. The link is selected; copy it manually.");
  }
}));

element("chat-form").addEventListener("submit", event => {
  event.preventDefault();
  run(() => {
    const text = element("message").value.trim();
    if (!text) throw new Error("Write a message first.");
    room.send(text);
    message("You", text);
    element("message").value = "";
  });
});

element("restart").addEventListener("click", () => {
  room?.close();
  location.replace(base);
});

function importLocation() {
  if (!location.hash) return;
  const url = location.href;
  history.replaceState(null, "", location.pathname + location.search);
  run(async () => {
    const value = parseShareURL(url);
    if (value.type === "answer" && room) await accept(value);
    else load(value);
  });
}

window.addEventListener("hashchange", importLocation);
importLocation();
