import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createRoom } from "../staticmesh.mjs";

class FakeChannel extends EventTarget {
  readyState = "connecting";
  sent = [];
  open() { this.readyState = "open"; this.dispatchEvent(new Event("open")); }
  close() { this.readyState = "closed"; this.dispatchEvent(new Event("close")); }
  send(value) { this.sent.push(value); }
  receive(value) {
    const event = new Event("message");
    event.data = value;
    this.dispatchEvent(event);
  }
}

class FakeConnection extends EventTarget {
  iceGatheringState = "new";
  connectionState = "new";
  localDescription = null;
  remoteDescription = null;
  constructor(config) { super(); this.config = config; }
  setConfiguration(config) {
    if (config.iceServers.some(server => server.invalid)) throw new Error("Invalid ICE server");
    this.config = config;
  }
  createDataChannel() { return new FakeChannel(); }
  async createOffer() { return { type: "offer", sdp: "offer" }; }
  async createAnswer() { return { type: "answer", sdp: "answer" }; }
  async setLocalDescription(value) {
    this.localDescription = value;
    this.iceGatheringState = "gathering";
  }
  async setRemoteDescription(value) { this.remoteDescription = value; }
  finishGathering() {
    this.localDescription = { ...this.localDescription, sdp: `${this.localDescription.sdp}+candidate` };
    this.iceGatheringState = "complete";
    this.dispatchEvent(new Event("icegatheringstatechange"));
  }
  setState(value) {
    this.connectionState = value;
    this.dispatchEvent(new Event("connectionstatechange"));
  }
  close() { this.setState("closed"); }
}

const original = globalThis.RTCPeerConnection;
globalThis.RTCPeerConnection = FakeConnection;
after(() => { globalThis.RTCPeerConnection = original; });

async function waitForGathering(room) {
  while (room.connection.iceGatheringState !== "gathering") {
    await new Promise(resolve => setImmediate(resolve));
  }
  room.connection.finishGathering();
}

test("manual offer and answer contain gathered candidates", async () => {
  const options = { iceServers: [], iceGatheringTimeout: 1000 };
  const host = createRoom(options);
  const guest = createRoom(options);
  const offerPending = host.createOffer();
  await waitForGathering(host);
  const offer = await offerPending;
  assert.deepEqual(offer, { type: "offer", sdp: "offer+candidate" });
  const answerPending = guest.createAnswer(offer);
  await waitForGathering(guest);
  const answer = await answerPending;
  assert.deepEqual(answer, { type: "answer", sdp: "answer+candidate" });
  await host.acceptAnswer(answer);
  assert.deepEqual(host.connection.remoteDescription, answer);
  assert.deepEqual(guest.connection.remoteDescription, offer);
  assert.deepEqual(host.connection.config, { iceServers: [], iceTransportPolicy: "all" });
  await assert.rejects(host.createOffer(), /already started/);
  await assert.rejects(host.acceptAnswer(answer), /not awaiting/);
  host.close();
  guest.close();
});

test("validates signaling and permits retry after invalid input", async () => {
  const room = createRoom();
  await assert.rejects(room.createAnswer({ type: "answer", sdp: "x" }), /offer/);
  await assert.rejects(room.createAnswer({ type: "offer", sdp: "" }), /offer/);
  await assert.rejects(room.acceptAnswer(null), /answer/);
  assert.equal(room.phase, "new");
  room.close();
});

test("events, message parsing, sending, disconnect and recovery", () => {
  const room = createRoom();
  const channel = new FakeChannel();
  const event = new Event("datachannel");
  event.channel = channel;
  room.connection.dispatchEvent(event);
  const events = [];
  const unsubscribe = room.on("message", data => events.push(data));
  room.on("connected", () => events.push("connected"));
  room.on("disconnected", () => events.push("disconnected"));
  room.on("error", error => events.push(error.name));
  assert.throws(() => room.send("early"), /not open/);
  channel.open();
  room.connection.setState("connected");
  room.send({ hello: "world" });
  assert.deepEqual(channel.sent, ['{"hello":"world"}']);
  channel.receive('{"ok":true}');
  channel.receive("not json");
  channel.receive(new Uint8Array());
  unsubscribe();
  channel.receive('"ignored"');
  room.connection.setState("disconnected");
  room.connection.setState("connected");
  channel.close();
  room.close();
  assert.deepEqual(events, ["connected", { ok: true }, "SyntaxError", "TypeError",
    "disconnected", "connected", "disconnected"]);
  assert.throws(() => room.send(null), /not open/);
});

test("rejects unsupported messages and extra data channels", () => {
  const room = createRoom();
  const errors = [];
  room.on("error", error => errors.push(error.message));
  const channel = new FakeChannel();
  room.attachChannel(channel);
  channel.open();
  assert.throws(() => room.send(undefined), /JSON serializable/);
  const cyclic = {};
  cyclic.self = cyclic;
  assert.throws(() => room.send(cyclic), TypeError);
  const extra = new FakeChannel();
  const event = new Event("datachannel");
  event.channel = extra;
  room.connection.dispatchEvent(event);
  assert.equal(extra.readyState, "closed");
  assert.match(errors[0], /additional data channel/);
  room.close();
});

test("gathering timeout and close reject pending signaling", async () => {
  const timed = createRoom({ iceGatheringTimeout: 10 });
  await assert.rejects(timed.createOffer(), /Timed out/);
  assert.equal(timed.phase, "closed");
  const room = createRoom({ iceGatheringTimeout: 1000 });
  const pending = room.createOffer();
  while (room.connection.iceGatheringState !== "gathering") {
    await new Promise(resolve => setImmediate(resolve));
  }
  room.close();
  await assert.rejects(pending, /closed|failed/i);
  assert.equal(room.phase, "closed");
});

test("validates configuration and listener registration", () => {
  assert.throws(() => createRoom({ iceServers: null }), /array/);
  assert.throws(() => createRoom({ iceGatheringTimeout: 0 }), /positive/);
  assert.throws(() => createRoom({ iceTransportPolicy: "invalid" }), /iceTransportPolicy/);
  const relay = createRoom({
    iceServers: [{ urls: ["turn:turn.example.org:3478", "turns:turn.example.org:5349"],
      username: "user", credential: "password" }],
    iceTransportPolicy: "relay",
  });

  assert.equal(relay.connection.config.iceTransportPolicy, "relay");
  assert.equal(relay.connection.config.iceServers[0].credential, "password");
  relay.close();
  const room = createRoom();
  assert.throws(() => room.on("unknown", () => {}), /Unknown/);
  assert.throws(() => room.on("message", null), /function/);
  room.close();
});

test("updates ICE servers for the current connection and later replacements", () => {
  const room = createRoom({ iceServers: [], iceTransportPolicy: "relay" });
  const servers = [{ urls: "turn:relay.example", username: "user", credential: "new" }];
  room.setIceServers(servers);
  assert.deepEqual(room.connection.config, { iceServers: servers, iceTransportPolicy: "relay" });
  assert.throws(() => room.setIceServers(null), /array/);
  assert.throws(() => room.setIceServers([{ invalid: true }]), /Invalid ICE server/);
  room.replaceConnection();
  assert.deepEqual(room.connection.config, { iceServers: servers, iceTransportPolicy: "relay" });
  room.close();
  assert.throws(() => room.setIceServers([]), /closed/);
});
