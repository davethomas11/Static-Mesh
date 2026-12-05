import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

const TOKEN = /^[a-f0-9]{64}$/;
const MAX_BODY = 128 * 1024;

function validDescription(value, type) {
  return value && value.type === type && typeof value.sdp === "string" && value.sdp.trim();
}

function readJSON(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let tooLarge = false;
    const chunks = [];
    req.on("data", chunk => {
      size += chunk.length;
      if (size > MAX_BODY) {
        if (!tooLarge) reject(Object.assign(new Error("Request too large"), { status: 413 }));
        tooLarge = true;
      } else {
        chunks.push(chunk);
      }
    });
    req.on("end", () => {
      if (tooLarge) return;
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(Object.assign(new Error("Invalid JSON"), { status: 400 }));
      }
    });
    req.on("error", reject);
  });
}

export function createHandshakeServer({ origin = "*", sessionTtl = 300000, maxSessions = 1000 } = {}) {
  if (typeof origin !== "string" || !origin || !Number.isFinite(sessionTtl) || sessionTtl <= 0 ||
      !Number.isInteger(maxSessions) || maxSessions <= 0) {
    throw new TypeError("Invalid handshake server configuration");
  }
  const sessions = new Map();
  return createServer(async (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Access-Control-Allow-Methods", "GET, PUT, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    const respond = (status, value) => {
      res.statusCode = status;
      if (value !== undefined) {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify(value));
      } else {
        res.end();
      }
    };
    if (req.method === "OPTIONS") return respond(204);
    let path;
    try {
      path = new URL(req.url, "http://localhost").pathname;
    } catch {
      return respond(400, { error: "Invalid request URL" });
    }
    const match = /^\/sessions\/([a-f0-9]{64})(\/answer|\/recovery)?$/.exec(path);
    if (!match || !TOKEN.test(match[1])) return respond(404, { error: "Not found" });
    const [, token, suffix] = match;
    const now = Date.now();
    for (const [key, session] of sessions) {
      if (session.expires <= now) sessions.delete(key);
    }
    const session = sessions.get(token);
    if (req.method === "GET") {
      if (!session) return respond(404, { error: "Session not found or expired" });
      if (suffix === "/recovery") {
        if (!session.answer) return respond(409, { error: "Session is not answered" });
        session.expires = Date.now() + sessionTtl;
        const recovery = session.recovery;
        return respond(200, {
          version: 1, generation: recovery.generation, request: recovery.request,
          id: recovery.id, offer: recovery.offer, answer: recovery.answer,
        });
      }
      if (!suffix) return respond(200, { version: 1, offer: session.offer });
      return session.answer ? respond(200, { version: 1, answer: session.answer }) : respond(204);
    }
    if (req.method !== "PUT") return respond(405, { error: "Method not allowed" });
    try {
      const body = await readJSON(req);
      if (suffix === "/recovery") {
        const current = sessions.get(token);
        if (!current || current.expires <= Date.now()) {
          sessions.delete(token);
          return respond(404, { error: "Session not found or expired" });
        }
        if (!current.answer) return respond(409, { error: "Session is not answered" });
        if (!body || body.version !== 1 || typeof body.id !== "string" || !TOKEN.test(body.id) ||
            !["request", "offer", "answer"].includes(body.action) ||
            !Number.isSafeInteger(body.generation) || body.generation < 0 ||
            (body.action === "offer" && !validDescription(body.offer, "offer")) ||
            (body.action === "answer" && !validDescription(body.answer, "answer"))) {
          return respond(400, { error: "Invalid recovery request" });
        }
        const recovery = current.recovery;
        if (body.action === "request") {
          if (body.generation === recovery.generation && body.id !== recovery.lastRequest) {
            recovery.request = body.id;
            recovery.lastRequest = body.id;
          }
        } else if (body.action === "offer") {
          if (body.generation === recovery.generation && body.id === recovery.id &&
              body.offer.sdp === recovery.offer.sdp) {
            return respond(201, { version: 1 });
          }
          if (body.generation !== recovery.generation + 1) {
            return respond(409, { error: "Stale recovery offer" });
          }
          recovery.generation = body.generation;
          recovery.id = body.id;
          recovery.offer = { type: "offer", sdp: body.offer.sdp };
          recovery.answer = null;
          recovery.request = null;
        } else {
          if (body.generation !== recovery.generation || body.id !== recovery.id) {
            return respond(409, { error: "Stale recovery answer" });
          }
          if (recovery.answer && recovery.answer.sdp !== body.answer.sdp) {
            return respond(409, { error: "Recovery already answered" });
          }
          recovery.answer = { type: "answer", sdp: body.answer.sdp };
        }
        return respond(201, { version: 1 });
      }
      if (!body || body.version !== 1 ||
          !validDescription(suffix ? body.answer : body.offer, suffix ? "answer" : "offer")) {
        return respond(400, { error: "Invalid description or protocol version" });
      }
      if (suffix) {
        const current = sessions.get(token);
        if (!current || current.expires <= Date.now()) {
          sessions.delete(token);
          return respond(404, { error: "Session not found or expired" });
        }
        if (current.answer) return respond(409, { error: "Session already answered" });
        current.answer = { type: "answer", sdp: body.answer.sdp };
      } else {
        if (sessions.has(token)) return respond(409, { error: "Session already exists" });
        if (sessions.size >= maxSessions) return respond(503, { error: "Session capacity reached" });
        sessions.set(token, {
          offer: { type: "offer", sdp: body.offer.sdp },
          answer: null,
          recovery: { generation: 0, request: null, lastRequest: null, id: null, offer: null, answer: null },
          expires: Date.now() + sessionTtl,
        });
      }
      return respond(201, { version: 1 });
    } catch (error) {
      return respond(error.status || 500, { error: error.status ? error.message : "Server error" });
    }
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 8080);
  const origin = process.env.STATICMESH_ORIGIN || "*";
  createHandshakeServer({ origin }).listen(port, () => {
    console.log(`StaticMesh handshake server listening on port ${port}`);
  });
}
