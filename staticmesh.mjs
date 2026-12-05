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
  constructor({ iceServers = DEFAULT_ICE_SERVERS, iceGatheringTimeout = 30000 } = {}) {
    if (!Array.isArray(iceServers)) throw new TypeError("iceServers must be an array");
    if (!Number.isFinite(iceGatheringTimeout) || iceGatheringTimeout <= 0) {
      throw new TypeError("iceGatheringTimeout must be a positive number of milliseconds");
    }
    if (typeof globalThis.RTCPeerConnection !== "function") {
      throw new Error("WebRTC RTCPeerConnection is not available in this environment");
    }
    this.connection = new RTCPeerConnection({ iceServers });
    this.iceGatheringTimeout = iceGatheringTimeout;
    this.listeners = new Map();
    this.channel = null;
    this.phase = "new";
    this.disconnected = false;
    this.connected = false;
    this.connection.addEventListener("datachannel", (event) => {
      if (this.channel) {
        event.channel.close();
        this.emit("error", new Error("Unexpected additional data channel"));
        return;
      }
      this.attachChannel(event.channel);
    });
    this.connection.addEventListener("connectionstatechange", () => {
      const state = this.connection.connectionState;
      if (state === "failed") this.emit("error", new Error("WebRTC connection failed"));
      if (state === "disconnected" || state === "failed" || state === "closed") {
        this.emitDisconnected();
      } else if (state === "connected" && this.channel?.readyState === "open") {
        this.emitConnected();
      }
    });
  }

  on(event, listener) {
    if (!["connected", "disconnected", "message", "error"].includes(event)) {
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
    channel.addEventListener("open", () => this.emitConnected());
    channel.addEventListener("close", () => this.emitDisconnected());
    channel.addEventListener("error", (event) => {
      this.emit("error", event.error || new Error("Data channel error"));
    });
    channel.addEventListener("message", (event) => {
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
      this.close();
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
      this.close();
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
      this.close();
      throw error;
    }
  }

  send(data) {
    if (!this.channel || this.channel.readyState !== "open") {
      throw new Error("Data channel is not open");
    }
    const message = JSON.stringify(data);
    if (message === undefined) throw new TypeError("Message must be JSON serializable");
    this.channel.send(message);
  }

  close() {
    if (this.phase === "closed") return;
    this.phase = "closed";
    if (this.channel && this.channel.readyState !== "closed") this.channel.close();
    this.connection.close();
    this.emitDisconnected();
  }
}

export function createRoom(options) {
  return new Room(options);
}
