const DEFAULT_ICE_SERVERS = [{ urls: "stun:stun.l.google.com:19302" }];

function description(value, type) {
  if (!value || typeof value !== "object" || value.type !== type ||
      typeof value.sdp !== "string" || !value.sdp.trim()) {
    throw new TypeError(`Expected a WebRTC ${type} description with a non-empty sdp`);
  }
  return { type, sdp: value.sdp };
}

function waitForIceGathering(connection, timeout) {
  if (connection.iceGatheringState === "complete") return Promise.resolve();

  return new Promise((resolve, reject) => {
    let timer;
    const cleanup = () => {
      clearTimeout(timer);
      connection.removeEventListener("icegatheringstatechange", onGathering);
      connection.removeEventListener("connectionstatechange", onConnection);
    };
    const onGathering = () => {
      if (connection.iceGatheringState === "complete") {
        cleanup();
        resolve();
      }
    };
    const onConnection = () => {
      if (connection.connectionState === "closed" || connection.connectionState === "failed") {
        cleanup();
        reject(new Error("Connection closed or failed while gathering ICE candidates"));
      }
    };
    connection.addEventListener("icegatheringstatechange", onGathering);
    connection.addEventListener("connectionstatechange", onConnection);
    timer = setTimeout(() => {
      cleanup();
      reject(new Error("Timed out gathering ICE candidates"));
    }, timeout);
    onGathering();
    onConnection();
  });
}

export class Room {
  constructor({ iceServers = DEFAULT_ICE_SERVERS, iceTransportPolicy = "all", iceGatheringTimeout = 30000 } = {}) {
    if (!Array.isArray(iceServers)) throw new TypeError("iceServers must be an array");
    if (!["all", "relay"].includes(iceTransportPolicy)) {
      throw new TypeError('iceTransportPolicy must be "all" or "relay"');
    }
    if (!Number.isFinite(iceGatheringTimeout) || iceGatheringTimeout <= 0) {
      throw new TypeError("iceGatheringTimeout must be a positive number of milliseconds");
    }
    if (typeof globalThis.RTCPeerConnection !== "function") {
      throw new Error("WebRTC RTCPeerConnection is not available in this environment");
    }
    this.configuration = { iceServers, iceTransportPolicy };
    this.iceGatheringTimeout = iceGatheringTimeout;
    this.listeners = new Map();
    this.channel = null;
    this.phase = "new";
    this.disconnected = false;
    this.connected = false;
    this.recovery = null;
    this.replaceConnection();
  }

  replaceConnection() {
    const previous = this.connection;
    this.connection = new RTCPeerConnection(this.configuration);
    this.channel = null;
    this.phase = "new";
    if (previous) previous.close();
    const connection = this.connection;
    connection.addEventListener("datachannel", (event) => {
      if (connection !== this.connection || this.phase === "closed") {
        event.channel.close();
        return;
      }
      if (this.channel) {
        event.channel.close();
        this.emit("error", new Error("Unexpected additional data channel"));
        return;
      }
      this.attachChannel(event.channel);
    });
    connection.addEventListener("connectionstatechange", () => {
      if (connection !== this.connection || this.phase === "closed") return;
      const state = connection.connectionState;
      if (state === "failed") this.emit("error", new Error("WebRTC connection failed"));
      if (state === "disconnected" || state === "failed" || state === "closed") {
        this.emitDisconnected();
      } else if (state === "connected" && this.channel?.readyState === "open") {
        this.emitConnected();
      }
    });
  }

  on(event, listener) {
    if (!["connected", "disconnected", "reconnecting", "reconnect-failed", "message", "error"].includes(event)) {
      throw new TypeError(`Unknown event: ${event}`);
    }
    if (typeof listener !== "function") throw new TypeError("listener must be a function");
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event).add(listener);
    return () => this.listeners.get(event)?.delete(listener);
  }

  emit(event, value) {
    for (const listener of this.listeners.get(event) || []) listener(value);
  }

  emitDisconnected() {
    this.connected = false;
    if (!this.disconnected) {
      this.disconnected = true;
      this.emit("disconnected");
    }
  }

  emitConnected() {
    if (!this.connected && this.phase !== "closed") {
      this.connected = true;
      this.disconnected = false;
      this.emit("connected");
    }
  }

  attachChannel(channel) {
    this.channel = channel;
    channel.addEventListener("open", () => {
      if (channel === this.channel && this.phase !== "closed" &&
          !["disconnected", "failed", "closed"].includes(this.connection.connectionState)) {
        this.emitConnected();
      }
    });
    channel.addEventListener("close", () => {
      if (channel === this.channel && this.phase !== "closed") this.emitDisconnected();
    });
    channel.addEventListener("error", (event) => {
      if (channel === this.channel && this.phase !== "closed") {
        this.emit("error", event.error || new Error("Data channel error"));
      }
    });
    channel.addEventListener("message", (event) => {
      if (channel !== this.channel || this.phase === "closed") return;
      let data;
      try {
        if (typeof event.data !== "string") throw new TypeError("Expected a JSON text message");
        data = JSON.parse(event.data);
      } catch (error) {
        this.emit("error", error);
        return;
      }
      this.emit("message", data);
    });
  }

  async localDescription() {
    await waitForIceGathering(this.connection, this.iceGatheringTimeout);
    this.assertOpen();
    return description(this.connection.localDescription, this.connection.localDescription?.type);
  }

  assertOpen() {
    if (this.phase === "closed") throw new Error("Room is closed");
  }

  async createOffer() {
    if (this.phase !== "new") throw new Error("Room has already started signaling");
    this.phase = "creating-offer";
    try {
      this.attachChannel(this.connection.createDataChannel("staticmesh"));
      await this.connection.setLocalDescription(await this.connection.createOffer());
      this.assertOpen();
      const offer = await this.localDescription();
      this.assertOpen();
      this.phase = "awaiting-answer";
      return offer;
    } catch (error) {
      if (!this.recovery?.attempting) this.close();
      throw error;
    }
  }

  async createAnswer(offer) {
    const remote = description(offer, "offer");
    if (this.phase !== "new") throw new Error("Room has already started signaling");
    this.phase = "creating-answer";
    try {
      await this.connection.setRemoteDescription(remote);
      this.assertOpen();
      await this.connection.setLocalDescription(await this.connection.createAnswer());
      this.assertOpen();
      const answer = await this.localDescription();
      this.assertOpen();
      this.phase = "answer-created";
      return answer;
    } catch (error) {
      if (!this.recovery?.attempting) this.close();
      throw error;
    }
  }

  async acceptAnswer(answer) {
    const remote = description(answer, "answer");
    if (this.phase !== "awaiting-answer") throw new Error("Room is not awaiting an answer");
    this.phase = "accepting-answer";
    try {
      await this.connection.setRemoteDescription(remote);
      this.assertOpen();
      this.phase = "answer-accepted";
    } catch (error) {
      if (!this.recovery?.attempting) this.close();
      throw error;
    }
  }

  setIceServers(iceServers) {
    this.assertOpen();
    if (!Array.isArray(iceServers)) throw new TypeError("iceServers must be an array");
    const configuration = { ...this.configuration, iceServers };
    this.connection.setConfiguration(configuration);
    this.configuration = configuration;
  }

  send(data) {
    if (!this.connected || !this.channel || this.channel.readyState !== "open") {
      throw new Error("Data channel is not open");
    }
    const message = JSON.stringify(data);
    if (message === undefined) throw new TypeError("Message must be JSON serializable");
    this.channel.send(message);
  }

  close() {
    if (this.phase === "closed") return;
    this.phase = "closed";
    this.recovery?.stop();
    if (this.channel && this.channel.readyState !== "closed") this.channel.close();
    this.connection.close();
    this.emitDisconnected();
  }
}

export function createRoom(options) {
  return new Room(options);
}

function sessionFromURL(input) {
  let url;
  try {
    url = new URL(input);
  } catch {
    throw new TypeError("Expected a complete invitation URL");
  }
  const session = new URLSearchParams(url.hash.slice(1)).get("staticmesh");
  if (!session || !/^[a-f0-9]{64}$/.test(session)) {
    throw new TypeError("Invalid StaticMesh handshake invitation");
  }
  return session;
}

function sessionToken() {
  if (typeof globalThis.crypto?.getRandomValues !== "function") {
    throw new Error("Secure random numbers are required to create an invitation");
  }
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(32));
  return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
}

function abortError(signal) {
  return signal.reason ?? new DOMException("Operation aborted", "AbortError");
}

function delay(milliseconds, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(abortError(signal));
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, milliseconds);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function startRecovery(room, session, role, request, options) {
  if (!(room instanceof Room)) return;
  const { timeout, gracePeriod, pollInterval, requestTimeout, offerRetryInterval } = options;
  room.recovery?.stop();
  const controller = new AbortController();
  const recovery = { attempting: false, stop };
  room.recovery = recovery;
  let deadline;
  let grace;
  let requestId;
  let requested = false;
  let attempt;
  let answer;
  let lastHandled;
  let lastError;
  let reportedServerError = false;

  function stop() {
    controller.abort();
    clearTimeout(deadline);
    clearTimeout(grace);
    offDisconnected();
    offConnected();
    if (room.recovery === recovery) room.recovery = null;
  }

  function begin() {
    if (deadline || controller.signal.aborted) return;
    room.emit("reconnecting");
    if (controller.signal.aborted) return;
    deadline = setTimeout(() => {
      const error = new Error(`Reconnection failed after ${timeout} ms`, { cause: lastError });
      stop();
      room.close();
      room.emit("reconnect-failed", error);
    }, timeout);
  }

  function disconnected() {
    if (controller.signal.aborted || deadline) return;
    if (gracePeriod > 0) {
      grace = setTimeout(() => {
        grace = null;
      }, gracePeriod);
    }
    begin();
  }

  function connected() {
    clearTimeout(grace);
    grace = null;
    clearTimeout(deadline);
    deadline = null;
    requestId = null;
    requested = false;
    attempt = null;
    if (answer) lastHandled = answer.id;
    answer = null;
    lastError = null;
  }

  const offDisconnected = room.on("disconnected", disconnected);
  const offConnected = room.on("connected", connected);
  if (["failed", "disconnected", "closed"].includes(room.connection.connectionState)) disconnected();

  async function call(method, body) {
    const active = new AbortController();
    const cancel = () => active.abort(controller.signal.aborted
      ? abortError(controller.signal) : new Error("Recovery request timed out"));
    controller.signal.addEventListener("abort", cancel, { once: true });
    const timer = setTimeout(cancel, requestTimeout);
    try {
      if (controller.signal.aborted) throw abortError(controller.signal);
      const cancelled = new Promise((_, reject) => {
        active.signal.addEventListener("abort", () => reject(abortError(active.signal)), { once: true });
      });
      return await Promise.race([request(session, "/recovery", method, body, active.signal), cancelled]);
    } finally {
      clearTimeout(timer);
      controller.signal.removeEventListener("abort", cancel);
    }
  }

  async function step() {
    const state = await call("GET");
    if (controller.signal.aborted) return;
    if (!Number.isSafeInteger(state.generation) || state.generation < 0 ||
        state.generation >= Number.MAX_SAFE_INTEGER) {
      throw new Error("Invalid recovery generation");
    }
    if (role === "host") {
      if (state.request && !deadline) {
        room.emitDisconnected();
        begin();
      }
      if (state.request && grace) {
        clearTimeout(grace);
        grace = null;
      }
      if (!deadline) return;
      if (grace) return;
      if (attempt && !attempt.published && state.generation >= attempt.generation &&
          state.id !== attempt.id) attempt = null;
      if (!attempt || (attempt.published && Date.now() - attempt.started >= offerRetryInterval)) {
        recovery.attempting = true;
        try {
          room.replaceConnection();
          const offer = await room.createOffer();
          if (controller.signal.aborted || !deadline) return;
          attempt = { id: sessionToken(), generation: state.generation + 1,
            offer, published: false, started: Date.now(), accepted: false };
        } finally {
          recovery.attempting = false;
        }
      }
      if (!attempt.published) {
        await call("PUT", { version: 1, action: "offer", id: attempt.id,
          generation: attempt.generation, offer: attempt.offer });
        if (controller.signal.aborted || !deadline) return;
        attempt.published = true;
        attempt.started = Date.now();
      }
      if (state.id === attempt.id && state.answer && !attempt.accepted) {
        recovery.attempting = true;
        try {
          await room.acceptAnswer(description(state.answer, "answer"));
          if (attempt) attempt.accepted = true;
        } finally {
          recovery.attempting = false;
        }
      }
    } else {
      if (deadline && !grace && !requested && (!state.id || state.id === lastHandled)) {
        requestId ||= sessionToken();
        await call("PUT", { version: 1, action: "request", id: requestId, generation: state.generation });
        requested = true;
      }
      if (state.id && state.id !== lastHandled) {
        if (!/^[a-f0-9]{64}$/.test(state.id)) throw new Error("Invalid recovery attempt ID");
        const offer = description(state.offer, "offer");
        if (!answer || answer.id !== state.id) {
          room.emitDisconnected();
          begin();
          clearTimeout(grace);
          grace = null;
          recovery.attempting = true;
          try {
            room.replaceConnection();
            const local = await room.createAnswer(offer);
            if (controller.signal.aborted || !deadline) return;
            answer = { id: state.id, generation: state.generation, value: local };
          } finally {
            recovery.attempting = false;
          }
        }
        await call("PUT", { version: 1, action: "answer", id: answer.id,
          generation: answer.generation, answer: answer.value });
        lastHandled = state.id;
        answer = null;
      }
    }
  }

  async function loop() {
    while (!controller.signal.aborted) {
      try {
        await step();
        reportedServerError = false;
      } catch (error) {
        if (controller.signal.aborted) break;
        lastError = error;
        if (!reportedServerError) {
          reportedServerError = true;
          room.emit("error", new Error("Handshake recovery request failed", { cause: error }));
        }
      }
      if (controller.signal.aborted) break;
      await delay(pollInterval, controller.signal).catch(error => {
        if (!controller.signal.aborted) throw error;
      });
    }
  }
  void loop().catch(error => {
    if (!controller.signal.aborted) room.emit("error", error);
  });
}

/**
 * Create a client for the StaticMesh HTTP handshake protocol.
 * The server URL is application configuration and is not taken from invitations.
 */
export function createHandshake({ serverUrl, pollInterval = 1000, timeout = 120000,
  recovery = {}, fetch: fetchImpl = globalThis.fetch } = {}) {
  let server;
  try {
    server = new URL(serverUrl);
  } catch {
    throw new TypeError("serverUrl must be an absolute HTTP(S) URL");
  }
  if (!["http:", "https:"].includes(server.protocol) || server.username || server.password ||
      server.search || server.hash) {
    throw new TypeError("serverUrl must be an HTTP(S) URL without credentials, query, or fragment");
  }
  if (typeof fetchImpl !== "function") throw new TypeError("fetch must be a function");
  if (!Number.isFinite(pollInterval) || pollInterval <= 0 ||
      !Number.isFinite(timeout) || timeout <= 0) {
    throw new TypeError("pollInterval and timeout must be positive milliseconds");
  }
  let recoveryOptions = null;
  if (recovery !== false) {
    if (!recovery || typeof recovery !== "object" || Array.isArray(recovery)) {
      throw new TypeError("recovery must be false or an options object");
    }
    const defaults = { timeout: 120000, gracePeriod: 5000, pollInterval,
      requestTimeout: 5000, offerRetryInterval: 10000 };
    for (const key of Object.keys(recovery)) {
      if (!Object.hasOwn(defaults, key)) throw new TypeError(`Unknown recovery option: ${key}`);
    }
    recoveryOptions = { ...defaults, ...recovery };
    for (const [key, value] of Object.entries(recoveryOptions)) {
      if (!Number.isFinite(value) || value > 2147483647 ||
          (key === "gracePeriod" ? value < 0 : value <= 0)) {
        throw new TypeError(`recovery.${key} must be ${key === "gracePeriod" ? "a non-negative" : "a positive"} number of milliseconds up to 2147483647`);
      }
    }
    if (recoveryOptions.gracePeriod >= recoveryOptions.timeout) {
      throw new TypeError("recovery.gracePeriod must be less than recovery.timeout");
    }
  }
  if (!server.pathname.endsWith("/")) server.pathname += "/";

  async function request(session, suffix, method, body, signal) {
    const response = await fetchImpl(new URL(`sessions/${session}${suffix}`, server), {
      method, signal, cache: "no-store", redirect: "error", credentials: "omit",
      ...(body === undefined ? {} : {
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    });
    if (!response.ok) throw new Error(`Handshake server returned HTTP ${response.status}`);
    if (method === "GET" && suffix === "/answer" && response.status === 204) return null;
    if (response.status !== (method === "PUT" ? 201 : 200)) {
      throw new Error(`Unexpected handshake server HTTP ${response.status}`);
    }
    const value = await response.json();
    if (!value || value.version !== 1) throw new Error("Invalid handshake server response");
    return value;
  }

  async function run(signal, action) {
    const controller = new AbortController();
    const forwardAbort = () => controller.abort(abortError(signal));
    if (signal?.aborted) forwardAbort();
    else signal?.addEventListener("abort", forwardAbort, { once: true });
    const timer = setTimeout(() => controller.abort(new Error("Handshake timed out")), timeout);
    try {
      if (controller.signal.aborted) throw abortError(controller.signal);
      const cancelled = new Promise((_, reject) => {
        controller.signal.addEventListener("abort", () => reject(abortError(controller.signal)), { once: true });
      });
      return await Promise.race([action(controller.signal), cancelled]);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", forwardAbort);
    }
  }

  return {
    async createInvitation(room, baseUrl, { signal } = {}) {
      const url = new URL(baseUrl);
      const session = sessionToken();
      url.hash = new URLSearchParams({ staticmesh: session }).toString();
      await run(signal, async inner => {
        const offer = await room.createOffer();
        if (inner.aborted) throw abortError(inner);
        await request(session, "", "PUT", { version: 1, offer }, inner);
      });
      return url.href;
    },

    async joinInvitation(room, invitation, { signal } = {}) {
      const session = sessionFromURL(invitation);
      return run(signal, async inner => {
        const result = await request(session, "", "GET", undefined, inner);
        if (!result) throw new Error("Handshake server did not return an offer");
        const answer = await room.createAnswer(description(result.offer, "offer"));
        if (inner.aborted) throw abortError(inner);
        await request(session, "/answer", "PUT", { version: 1, answer }, inner);
        if (!inner.aborted && recoveryOptions) startRecovery(room, session, "guest", request, recoveryOptions);
      });
    },

    async waitForAnswer(room, invitation, { signal } = {}) {
      const session = sessionFromURL(invitation);
      return run(signal, async inner => {
        for (;;) {
          if (inner.aborted) throw abortError(inner);
          if (room.phase === "closed") throw new Error("Room is closed");
          const result = await request(session, "/answer", "GET", undefined, inner);
          if (result) {
            if (inner.aborted) throw abortError(inner);
            await room.acceptAnswer(description(result.answer, "answer"));
            if (!inner.aborted && recoveryOptions) startRecovery(room, session, "host", request, recoveryOptions);
            return;
          }
          await delay(pollInterval, inner);
        }
      });
    },
  };
}
