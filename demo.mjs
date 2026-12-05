import { createRoom } from "./staticmesh.mjs";

const element = id => document.getElementById(id);
const status = element("status");
const log = text => { element("log").textContent += `${text}\n`; };
const room = createRoom();

room.on("connected", () => {
  status.textContent = "Connected";
  element("send").disabled = false;
});
room.on("disconnected", () => {
  status.textContent = "Disconnected";
  element("send").disabled = true;
});
room.on("message", data => log(`Peer: ${JSON.stringify(data)}`));
room.on("error", error => log(`Error: ${error.message}`));

async function run(action) {
  try {
    await action();
  } catch (error) {
    status.textContent = "Action failed; see the error below.";
    log(`Error: ${error.message}`);
  }
}

element("offer").addEventListener("click", () => run(async () => {
  status.textContent = "Gathering offer...";
  element("local").value = JSON.stringify(await room.createOffer());
  status.textContent = "Share the offer, then paste and accept the answer.";
}));
element("answer").addEventListener("click", () => run(async () => {
  const offer = JSON.parse(element("remote").value);
  status.textContent = "Gathering answer...";
  element("local").value = JSON.stringify(await room.createAnswer(offer));
  if (room.channel?.readyState !== "open") status.textContent = "Share the answer with the creator.";
}));
element("accept").addEventListener("click", () => run(async () => {
  await room.acceptAnswer(JSON.parse(element("remote").value));
  if (room.channel?.readyState !== "open") status.textContent = "Connecting...";
}));
element("send").addEventListener("click", () => run(() => {
  const text = element("message").value;
  room.send(text);
  log(`You: ${text}`);
  element("message").value = "";
}));
element("close").addEventListener("click", () => room.close());
