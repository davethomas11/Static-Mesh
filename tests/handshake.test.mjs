import { test, after } from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { createHandshake, createRoom } from "../staticmesh.mjs";
import { createHandshakeServer } from "../handshake-server.mjs";

const cryptoDescriptor = Object.getOwnPropertyDescriptor(globalThis, "crypto");
if (!globalThis.crypto) {
  Object.defineProperty(globalThis, "crypto", { configurable: true, value: webcrypto });
  after(() => {
    if (cryptoDescriptor) Object.defineProperty(globalThis, "crypto", cryptoDescriptor);
    else delete globalThis.crypto;
  });
}

async function server(options) {
  const instance = createHandshakeServer(options);
  await new Promise(resolve => instance.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${instance.address().port}/`,
    close: () => new Promise((resolve, reject) => {
      instance.close(error => error ? reject(error) : resolve());
      instance.closeIdleConnections?.();
    }),
  };
}

function room() {
  return {
    phase: "new",
    async createOffer() {
      this.phase = "awaiting-answer";
      return { type: "offer", sdp: "test offer" };
    },
    async createAnswer(offer) {
      this.offer = offer;
      this.phase = "answer-created";
      return { type: "answer", sdp: "test answer" };
    },
    async acceptAnswer(answer) {
      this.answer = answer;
      this.phase = "answer-accepted";
    },
  };
}

test("HTTP handshake exchanges descriptions using a short invitation", async () => {
  const service = await server();
  try {
    const handshake = createHandshake({ serverUrl: service.url, pollInterval: 5, timeout: 1000 });
    const host = room();
    const guest = room();
    const invitation = await handshake.createInvitation(host, "https://app.example/path?x=1");
    const url = new URL(invitation);
    assert.equal(url.search, "?x=1");
    assert.match(url.hash, /^#staticmesh=[a-f0-9]{64}$/);
    assert.ok(!invitation.includes("test offer"));
    const waiting = handshake.waitForAnswer(host, invitation);
    await handshake.joinInvitation(guest, invitation);
    await waiting;
    assert.deepEqual(guest.offer, { type: "offer", sdp: "test offer" });
    assert.deepEqual(host.answer, { type: "answer", sdp: "test answer" });
    await assert.rejects(handshake.joinInvitation(room(), invitation), /HTTP 409/);
  } finally {
    await service.close();
  }
});

test("HTTP handshake drives real Room signaling", async () => {
  const service = await server();
  const previous = globalThis.RTCPeerConnection;
  class Connection extends EventTarget {
    iceGatheringState = "complete";
    connectionState = "new";
    createDataChannel() {
      const channel = new EventTarget();
      channel.readyState = "connecting";
      channel.close = () => { channel.readyState = "closed"; };
      return channel;
    }
    async createOffer() { return { type: "offer", sdp: "offer from Room" }; }
    async createAnswer() { return { type: "answer", sdp: "answer from Room" }; }
    async setLocalDescription(value) { this.localDescription = value; }
    async setRemoteDescription(value) { this.remoteDescription = value; }
    close() { this.connectionState = "closed"; }
  }
  globalThis.RTCPeerConnection = Connection;
  const host = createRoom({ iceServers: [] });
  const guest = createRoom({ iceServers: [] });
  try {
    const handshake = createHandshake({ serverUrl: service.url, pollInterval: 5, timeout: 1000 });
    const invitation = await handshake.createInvitation(host, "https://app.example/");
    const waiting = handshake.waitForAnswer(host, invitation);
    await handshake.joinInvitation(guest, invitation);
    await waiting;
    assert.deepEqual(guest.connection.remoteDescription, { type: "offer", sdp: "offer from Room" });
    assert.deepEqual(host.connection.remoteDescription, { type: "answer", sdp: "answer from Room" });
    assert.equal(host.phase, "answer-accepted");
  } finally {
    host.close();
    guest.close();
    globalThis.RTCPeerConnection = previous;
    await service.close();
  }
});

test("server handles expiry, conflicts, malformed input, capacity and CORS", async () => {
  const service = await server({ origin: "https://app.example", sessionTtl: 250, maxSessions: 1 });
  try {
    const token = "a".repeat(64);
    const endpoint = `${service.url}sessions/${token}`;
    const put = body => fetch(endpoint, { method: "PUT", body: JSON.stringify(body) });
    assert.equal((await fetch(endpoint)).status, 404);
    assert.equal((await fetch(endpoint, { method: "POST" })).status, 405);
    assert.equal((await fetch(endpoint, { method: "PUT", body: "{" })).status, 400);
    assert.equal((await fetch(endpoint, { method: "PUT", body: "x".repeat(128 * 1024 + 1) })).status, 413);
    assert.equal((await put({ version: 1, offer: { type: "answer", sdp: "x" } })).status, 400);
    const offer = { version: 1, offer: { type: "offer", sdp: "x" } };
    const created = await put(offer);
    assert.equal(created.status, 201);
    assert.equal(created.headers.get("access-control-allow-origin"), "https://app.example");
    assert.equal((await put(offer)).status, 409);
    assert.equal((await fetch(`${service.url}sessions/${"b".repeat(64)}`, {
      method: "PUT", body: JSON.stringify(offer),
    })).status, 503);
    assert.equal((await fetch(`${endpoint}/answer`)).status, 204);
    assert.equal((await fetch(endpoint, { method: "OPTIONS" })).status, 204);
    await new Promise(resolve => setTimeout(resolve, 270));
    assert.equal((await fetch(endpoint)).status, 404);
  } finally {
    await service.close();
  }
});

test("handshake timeout, cancellation, validation and server errors are surfaced", async () => {
  const service = await server();
  try {
    const client = createHandshake({ serverUrl: service.url, pollInterval: 5, timeout: 100 });
    const invitation = await client.createInvitation(room(), "https://app.example");
    await assert.rejects(client.waitForAnswer(room(), invitation), /timed out/);
    const controller = new AbortController();
    controller.abort(new Error("cancelled"));
    await assert.rejects(client.waitForAnswer(room(), invitation, { signal: controller.signal }), /cancelled/);
    const untouched = room();
    await assert.rejects(client.createInvitation(untouched, "https://app.example", { signal: controller.signal }), /cancelled/);
    assert.equal(untouched.phase, "new");
    await assert.rejects(client.joinInvitation(room(), "https://app.example/#bad"), /invitation/);
    await assert.rejects(client.joinInvitation(room(), `https://app.example/#staticmesh=${"f".repeat(64)}`), /HTTP 404/);
    assert.throws(() => createHandshake({ serverUrl: "file:///test" }), /HTTP/);
    assert.throws(() => createHandshake({ serverUrl: service.url, pollInterval: 0 }), /positive/);
    const invalidServer = createHandshake({
      serverUrl: service.url,
      fetch: async () => new Response(null, { status: 204 }),
    });
    await assert.rejects(invalidServer.createInvitation(room(), "https://app.example"), /Unexpected.*204/);
  } finally {
    await service.close();
  }
});

test("aborting while generating an answer prevents late publication", async () => {
  const service = await server();
  try {
    const client = createHandshake({ serverUrl: service.url, pollInterval: 5, timeout: 1000 });
    const invitation = await client.createInvitation(room(), "https://app.example");
    const guest = room();
    let release;
    let started;
    const startedPromise = new Promise(resolve => { started = resolve; });
    guest.createAnswer = async () => {
      started();
      await new Promise(resolve => { release = resolve; });
      return { type: "answer", sdp: "late" };
    };
    const controller = new AbortController();
    const joining = client.joinInvitation(guest, invitation, { signal: controller.signal });
    await startedPromise;
    controller.abort(new Error("cancelled"));
    await assert.rejects(joining, /cancelled/);
    release();
    await new Promise(resolve => setTimeout(resolve, 10));
    const token = new URLSearchParams(new URL(invitation).hash.slice(1)).get("staticmesh");
    assert.equal((await fetch(`${service.url}sessions/${token}/answer`)).status, 204);
  } finally {
    await service.close();
  }
});
