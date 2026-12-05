import { test, after } from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { createRoom, createHandshake } from "../staticmesh.mjs";
import { createHandshakeServer } from "../handshake-server.mjs";

const cryptoDescriptor = Object.getOwnPropertyDescriptor(globalThis, "crypto");
if (!globalThis.crypto) {
  Object.defineProperty(globalThis, "crypto", { configurable: true, value: webcrypto });
  after(() => {
    if (cryptoDescriptor) Object.defineProperty(globalThis, "crypto", cryptoDescriptor);
    else delete globalThis.crypto;
  });
}

class Channel extends EventTarget {
  readyState = "connecting";
  sent = [];
  open() { this.readyState = "open"; this.dispatchEvent(new Event("open")); }
  close() { this.readyState = "closed"; this.dispatchEvent(new Event("close")); }
  send(value) { this.sent.push(value); }
}

const offers = new Map();
let sequence = 0;
class Connection extends EventTarget {
  iceGatheringState = "complete";
  connectionState = "new";
  constructor(config) { super(); this.config = config; }
  setConfiguration(config) { this.config = config; }
  createDataChannel() { return this.channel = new Channel(); }
  async createOffer() {
    this.id = String(++sequence);
    offers.set(this.id, this);
    return { type: "offer", sdp: this.id };
  }
  async createAnswer() { return { type: "answer", sdp: this.remoteDescription.sdp }; }
  async setLocalDescription(value) { this.localDescription = value; }
  async setRemoteDescription(value) {
    this.remoteDescription = value;
    if (value.type !== "answer") return;
    const guest = this.guest;
    if (!guest) throw new Error("Missing guest");
    const event = new Event("datachannel");
    event.channel = guest.channel = new Channel();
    guest.dispatchEvent(event);
    this.setState("connected");
    guest.setState("connected");
    this.channel.open();
    guest.channel.open();
  }
  setState(value) {
    this.connectionState = value;
    this.dispatchEvent(new Event("connectionstatechange"));
  }
  close() { this.setState("closed"); }
}

const setRemote = Connection.prototype.setRemoteDescription;
Connection.prototype.setRemoteDescription = async function(value) {
  if (value.type === "offer") offers.get(value.sdp).guest = this;
  return setRemote.call(this, value);
};

function next(room, event, timeout = 9000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { off(); reject(new Error(`Timed out waiting for ${event}`)); }, timeout);
    const off = room.on(event, value => { clearTimeout(timer); off(); resolve(value); });
  });
}

test("both one-sided failures recover using the same Room and ignore stale events", { timeout: 20000 }, async () => {
  const original = globalThis.RTCPeerConnection;
  globalThis.RTCPeerConnection = Connection;
  const server = createHandshakeServer({ sessionTtl: 300, maxSessions: 1 });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  let loseOfferResponse = true;
  const client = createHandshake({ serverUrl: `http://127.0.0.1:${server.address().port}/`,
    pollInterval: 20, timeout: 1000,
    recovery: { gracePeriod: 80, timeout: 1500, pollInterval: 20, offerRetryInterval: 200, requestTimeout: 200 },
    fetch: async (url, options) => {
      const response = await fetch(url, options);
      if (loseOfferResponse && url.pathname.endsWith("/recovery") && options.method === "PUT" &&
          JSON.parse(options.body).action === "offer" && response.ok) {
        loseOfferResponse = false;
        return new Response(null, { status: 503 });
      }
      return response;
    },
  });
  const host = createRoom({ iceServers: [] });
  const guest = createRoom({ iceServers: [] });
  const errors = [];
  host.on("error", error => errors.push(error));
  guest.on("error", error => errors.push(error));
  try {
    const invitation = await client.createInvitation(host, "https://app.example/");
    const waiting = client.waitForAnswer(host, invitation);
    await client.joinInvitation(guest, invitation);
    await waiting;
    assert.equal(host.connected, true);
    assert.equal(guest.connected, true);
    const updatedServers = [{ urls: "turn:example.test", username: "user", credential: "renewed" }];
    host.setIceServers(updatedServers);
    const originalConnection = host.connection;
    const reconnecting = next(host, "reconnecting");
    host.connection.setState("disconnected");
    await reconnecting;
    host.connection.setState("connected");
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(host.connection, originalConnection, "brief outages should recover without replacing WebRTC");
    // The active recovery polls extend the otherwise short server session TTL.
    await new Promise(resolve => setTimeout(resolve, 400));
    for (const failed of [host, guest]) {
      const old = failed.connection;
      const oldChannel = failed.channel;
      const reconnecting = next(failed, "reconnecting");
      const hostConnected = next(host, "connected");
      const guestConnected = next(guest, "connected");
      failed.connection.setState("disconnected");
      assert.throws(() => failed.send("offline"), /not open/);
      await reconnecting;
      await Promise.all([hostConnected, guestConnected]);
      assert.notEqual(failed.connection, old);
      assert.deepEqual(failed.connection.config.iceServers, failed === host ? updatedServers : []);
      old.setState("failed");
      oldChannel.dispatchEvent(new Event("close"));
      assert.equal(failed.connected, true);
      host.send({ recovered: true });
      assert.equal(host.channel.sent.at(-1), '{"recovered":true}');
    }
    assert.equal(loseOfferResponse, false);
    assert.equal(errors.length, 1);
    assert.match(errors[0].message, /recovery request failed/);
  } finally {
    host.close();
    guest.close();
    await new Promise((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
      server.closeIdleConnections?.();
    });
    globalThis.RTCPeerConnection = original;
  }
});

test("recovery protocol rejects stale and conflicting updates and permits retries", async () => {
  const server = createHandshakeServer();
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const root = `http://127.0.0.1:${server.address().port}/sessions/${"a".repeat(64)}`;
  const put = (path, body) => fetch(root + path, { method: "PUT", body: JSON.stringify(body) });
  try {
    await put("", { version: 1, offer: { type: "offer", sdp: "initial" } });
    await put("/answer", { version: 1, answer: { type: "answer", sdp: "initial" } });
    const id = "b".repeat(64);
    const offer = { version: 1, action: "offer", generation: 1, id, offer: { type: "offer", sdp: "new" } };
    assert.equal((await put("/recovery", offer)).status, 201);
    assert.equal((await put("/recovery", offer)).status, 201);
    assert.equal((await put("/recovery", { ...offer, id: "c".repeat(64) })).status, 409);
    const answer = { version: 1, action: "answer", generation: 1, id, answer: { type: "answer", sdp: "new" } };
    assert.equal((await put("/recovery", answer)).status, 201);
    assert.equal((await put("/recovery", answer)).status, 201);
    assert.equal((await put("/recovery", { ...answer, answer: { type: "answer", sdp: "other" } })).status, 409);
    assert.equal((await put("/recovery", { version: 1, action: "request",
      generation: 0, id: "d".repeat(64) })).status, 201);
    const state = await (await fetch(root + "/recovery")).json();
    assert.equal(state.request, null);
    assert.equal(state.answer.sdp, "new");
  } finally {
    await new Promise((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
      server.closeIdleConnections?.();
    });
  }
});

test("recovery honors the configured budget and request timeout and stops on close", async () => {
  const original = globalThis.RTCPeerConnection;
  globalThis.RTCPeerConnection = Connection;
  const server = createHandshakeServer();
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  let unavailable = false;
  let attempts = 0;
  const client = createHandshake({
    serverUrl: `http://127.0.0.1:${server.address().port}/`,
    pollInterval: 10,
    timeout: 1000,
    recovery: { timeout: 120, gracePeriod: 0, requestTimeout: 15 },
    fetch: (url, options) => {
      if (unavailable && url.pathname.endsWith("/recovery")) {
        attempts++;
        return new Promise(() => {});
      }
      return fetch(url, options);
    },
  });
  const host = createRoom({ iceServers: [] });
  const guest = createRoom({ iceServers: [] });
  const errors = [];
  host.on("error", error => errors.push(error));
  guest.on("error", error => errors.push(error));
  try {
    const invitation = await client.createInvitation(host, "https://app.example/");
    const waiting = client.waitForAnswer(host, invitation);
    await client.joinInvitation(guest, invitation);
    await waiting;
    unavailable = true;
    const failed = next(host, "reconnect-failed");
    const start = Date.now();
    host.connection.setState("disconnected");
    const error = await failed;
    const elapsed = Date.now() - start;
    assert.ok(elapsed >= 100 && elapsed < 1000, `configured timeout elapsed: ${elapsed} ms`);
    assert.match(error.message, /120 ms/);
    assert.equal(host.phase, "closed");
    assert.ok(attempts > 1, "hung signaling requests should time out and be retried");
    assert.ok(errors.some(item => /recovery request failed/.test(item.message)));
    guest.close();
    const stoppedAt = attempts;
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(attempts, stoppedAt);
  } finally {
    host.close();
    guest.close();
    await new Promise((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
      server.closeIdleConnections?.();
    });
    globalThis.RTCPeerConnection = original;
  }
});

test("recovery configuration rejects invalid or misspelled options", () => {
  const base = { serverUrl: "https://signal.example/" };
  for (const recovery of [null, true, [], { timeout: 0 }, { gracePeriod: -1 },
    { pollInterval: NaN }, { requestTimeout: Infinity }, { offerRetryInterval: 2147483648 },
    { timeout: 50, gracePeriod: 50 }, { pollInteral: 100 }]) {
    assert.throws(() => createHandshake({ ...base, recovery }), /recovery/i);
  }
  assert.doesNotThrow(() => createHandshake({ ...base, recovery: false }));
  assert.doesNotThrow(() => createHandshake({ ...base, recovery: { timeout: 1, gracePeriod: 0 } }));
});

test("disabling recovery prevents polling and automatic reconnection", async () => {
  const original = globalThis.RTCPeerConnection;
  globalThis.RTCPeerConnection = Connection;
  const server = createHandshakeServer();
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  let recoveryRequests = 0;
  const client = createHandshake({
    serverUrl: `http://127.0.0.1:${server.address().port}/`, pollInterval: 10, recovery: false,
    fetch: (url, options) => {
      if (url.pathname.endsWith("/recovery")) recoveryRequests++;
      return fetch(url, options);
    },
  });
  const host = createRoom({ iceServers: [] });
  const guest = createRoom({ iceServers: [] });
  try {
    const invitation = await client.createInvitation(host, "https://app.example/");
    const waiting = client.waitForAnswer(host, invitation);
    await client.joinInvitation(guest, invitation);
    await waiting;
    const connection = host.connection;
    let reconnecting = false;
    host.on("reconnecting", () => { reconnecting = true; });
    connection.setState("disconnected");
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.equal(host.connection, connection);
    assert.equal(reconnecting, false);
    assert.equal(recoveryRequests, 0);
  } finally {
    host.close();
    guest.close();
    await new Promise((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
      server.closeIdleConnections?.();
    });
    globalThis.RTCPeerConnection = original;
  }
});

test("recovery polling and offer retry intervals are independently configurable", async () => {
    const original = globalThis.RTCPeerConnection;
    globalThis.RTCPeerConnection = Connection;
    const server = createHandshakeServer();
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const serverUrl = `http://127.0.0.1:${server.address().port}/`;
    const offerTimes = [];
    const hostClient = createHandshake({
      serverUrl, pollInterval: 1000,
      recovery: { pollInterval: 10, timeout: 1000, gracePeriod: 0, offerRetryInterval: 100 },
      fetch: (url, options) => {
        if (url.pathname.endsWith("/recovery") && options.method === "PUT" &&
            JSON.parse(options.body).action === "offer") offerTimes.push(Date.now());
        return fetch(url, options);
      },
    });
    const guestClient = createHandshake({ serverUrl, recovery: false });
    const host = createRoom({ iceServers: [] });
    const guest = createRoom({ iceServers: [] });
    try {
      const invitation = await hostClient.createInvitation(host, "https://app.example/");
      await guestClient.joinInvitation(guest, invitation);
      await hostClient.waitForAnswer(host, invitation);
      host.connection.setState("disconnected");
      const start = Date.now();
      while (offerTimes.length < 2 && Date.now() - start < 800) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.ok(offerTimes.length >= 2, "short recovery polling must not use the initial poll interval");
      assert.ok(offerTimes[1] - offerTimes[0] >= 100, "offers must not be retried before the interval");
    } finally {
      host.close();
      guest.close();
      await new Promise((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
        server.closeIdleConnections?.();
      });
      globalThis.RTCPeerConnection = original;
    }
});
