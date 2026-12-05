# StaticMesh

StaticMesh is an experimental, dependency-free browser ES module for exchanging
JSON between **two** peers over a WebRTC data channel. Use the included HTTP
handshake protocol to share a short invitation link, or exchange offers and
answers manually. A room is one connection, not a multiparty mesh.

## Get started

Serve `staticmesh.mjs` with your application and import it as a module:

```js
import { createRoom, createHandshake } from "./staticmesh.mjs";

const room = createRoom();
room.on("connected", () => room.send({ hello: "world" }));
room.on("message", message => console.log("Peer:", message));
room.on("disconnected", () => console.log("Connection lost"));
room.on("reconnecting", () => console.log("Trying to reconnect"));
room.on("reconnect-failed", error => console.error(error));
room.on("error", error => console.error(error));
```

For browsers, use HTTPS (or localhost for development). WebRTC,
`crypto.getRandomValues`, `fetch`, and ES modules must be available. The module
does not provide a Node.js WebRTC implementation.

### Connect with an invitation link

Start the reference handshake server locally with
`node handshake-server.mjs`; it listens on port 8080. Both applications must
use the **same configured server**. In production, use an HTTPS server:

```js
const handshake = createHandshake({
  serverUrl: "https://signal.example.com/",
  pollInterval: 1000, // milliseconds
  timeout: 120000,    // milliseconds for each handshake operation
});
```

The creator generates an invitation and starts waiting for an answer. Send the
link privately and keep the creator's page open:

```js
try {
  const invitation = await handshake.createInvitation(room, "https://app.example.com/");
  // Show or copy invitation to send it to the guest.
  console.log(invitation);
  await handshake.waitForAnswer(room, invitation);
} catch (error) {
  room.close();
  console.error("Could not establish the handshake:", error);
}
```

The guest opens that link, creates a **new** room with listeners as above, and
joins. Capture the URL before clearing the fragment so it is less likely to
remain in browser history:

```js
const invitation = location.href;
history.replaceState(null, "", location.pathname + location.search);
try {
  await handshake.joinInvitation(room, invitation);
} catch (error) {
  room.close();
  console.error("Could not join:", error);
}
```

Both sides must wait for `connected` before calling `room.send(value)`. The
handshake methods reject on network errors, invalid responses, cancellation, or
timeout; a successful handshake does **not** guarantee the data channel will
connect. Each method also accepts a final `{ signal: AbortSignal }` argument.
Timeouts and cancellation do not cancel WebRTC's in-progress ICE gathering;
close the room on failure or cancellation and create a new room to retry.
`room.close()` stops WebRTC; abort the signal as well to immediately stop an
in-flight handshake request or polling.

### Automatic reconnection

After a handshake succeeds, both peers poll the handshake server while the room
is open. If either peer loses its connection, StaticMesh emits `disconnected`
and `reconnecting`, allows five seconds by default for WebRTC to recover naturally, and
then uses the server to exchange a new offer and answer. Recovery can also
start when the other peer reports a failure. The original `room`, event
listeners, and ICE configuration are retained; its underlying
`RTCPeerConnection` and data channel are replaced. On recovery `connected`
fires again. If recovery does not succeed within **two minutes of the loss**
by default,
the room closes and emits `reconnect-failed` with an error. Close the room
explicitly to cancel recovery and stop polling.

Configure recovery independently on each peer when creating its handshake client:

```js
const handshake = createHandshake({
  serverUrl: "https://signal.example.com/",
  pollInterval: 1000, // initial answer polling
  timeout: 120000,    // initial handshake operation timeout
  recovery: {
    timeout: 120000,          // total time after loss, including grace period
    gracePeriod: 5000,        // wait for natural WebRTC recovery; 0 skips the wait
    pollInterval: 1000,       // server polling while room is open
    requestTimeout: 5000,     // maximum time for one recovery request
    offerRetryInterval: 10000 // wait after publishing an offer before making another
  }
});
```

All values are milliseconds. Recovery polling defaults to the top-level
`pollInterval`; other defaults are shown above. Values must be finite positive
numbers no larger than 2,147,483,647; `gracePeriod` may be zero and must be
less than the recovery timeout. Polling, ICE gathering, and browser scheduling
can delay attempts; the offer retry interval starts after an offer is
published and does not limit ICE gathering. Set `recovery: false` to disable
automatic recovery and all recovery polling on that client. For recovery to
work, enable it on **both** peers. Each side can use different timings, but
ensure its recovery polling interval is shorter than the server's session TTL
and allow enough time for ICE gathering and the other peer's polls.

The handshake server and both browser pages must remain available, and both
peers must use a server implementing the recovery extension below. Active
polling refreshes the reference server's session expiry; a server restart,
expired session, suspended page, or changed TURN credentials can prevent
recovery. Server errors are reported through `error`, and retries continue
until the deadline. Recovery does not guarantee delivery: `send` throws while
disconnected, messages are not buffered or replayed, and applications must
implement their own acknowledgements and retry/deduplication where needed.
Manual signaling does not automatically reconnect.

The invitation fragment contains a random bearer secret, not an offer or answer.
Anyone with the link can read the connection details or answer first. Share it
privately, do not log it, and only connect to trusted peers. The handshake
server can read the exchanged descriptions and is trusted; use HTTPS, restrict
access where appropriate, and avoid logging request paths, which contain the
secret. WebRTC encrypts transport but StaticMesh does not authenticate peer
identity or validate application messages. Links expire according to the
server and are not reusable room URLs.

### Manual signaling

No handshake server is needed if your application exchanges the descriptions
itself. The creator and guest each make a room and register listeners:

```js
// Creator: share the offer, then obtain the answer from the guest.
const offer = await room.createOffer();
// Send JSON.stringify(offer) privately and obtain answerText.
await room.acceptAnswer(JSON.parse(answerText));

// Guest: receive offerText from the creator and send the answer back.
const answer = await room.createAnswer(JSON.parse(offerText));
// Send JSON.stringify(answer) privately to the creator.
```

Offers and answers are plain `{ type, sdp }` objects returned after ICE gathering
completes. They include connection credentials and can include network
addresses. They are single-use: keep both original pages open. The separately
importable `sharing.mjs` module provides `createShareURL(base, session,
description)` and `parseShareURL(url)` for the manual demo's fragment links;
these links contain the complete description and can be long.

## Network configuration: STUN and TURN

WebRTC gathers local host candidates and can use configured ICE servers to
find routes:

- **Local candidates only** (`iceServers: []`) can connect peers on the same
  reachable network, and sometimes peers with directly reachable public
  addresses. This is not a guarantee of connectivity.
- **STUN** helps discover a public-facing address, so it can enable direct
  peer-to-peer connections **across the internet**, not just on the same
  network. It does not relay traffic and cannot traverse every NAT or firewall.
- **TURN** relays traffic when a direct route fails and is often needed on the
  open internet. It is not required for every internet connection and cannot
  guarantee connectivity through every firewall. TURN uses bandwidth and
  generally requires credentials and a service you operate or pay for.

Configure both with the standard WebRTC `RTCIceServer` format:

```js
const room = createRoom({
  iceServers: [
    { urls: ["stun:stun.example.com:3478", "stun:backup.example.com:3478"] },
    {
      urls: ["turn:turn.example.com:3478?transport=udp", "turns:turn.example.com:5349?transport=tcp"],
      username: "temporary-user",
      credential: "temporary-password",
    },
  ],
  iceTransportPolicy: "all", // "all" (default), or "relay" to require TURN
  iceGatheringTimeout: 30000,
});
```

These are illustrative addresses, not services supplied by StaticMesh. Configure
each peer separately and use short-lived TURN credentials issued by your own
backend; do not embed long-lived credentials in public client code. `turns:`
provides a TLS connection to the TURN server. Relay-only policy needs a working
TURN server. Consult your provider for supported URLs and ports.

When credentials expire, obtain new ones from your backend and call
`room.setIceServers(newIceServers)`. This applies them to the current
`RTCPeerConnection` and stores them for future automatic reconnection. It does
not itself restart ICE, refresh credentials, or renegotiate a live connection.
The browser may reject invalid configuration; on failure the previous
configuration remains in use.

The default `iceServers` contains `stun:stun.l.google.com:19302`, which sends
network discovery requests to Google. Supplying `iceServers` replaces the
default; set it explicitly to `[]` to avoid that request. The default gathering
timeout is 30 seconds; it must be a positive number of milliseconds. ICE server
configuration is passed to the browser's `RTCPeerConnection`, which performs
its own validation.

## API reference

- `createRoom(options)` / `new Room(options)`: create one connection. Options
  are `iceServers`, `iceTransportPolicy` (`"all"` or `"relay"`), and
  `iceGatheringTimeout`.
- `room.on(event, listener)`: subscribe to `connected`, `disconnected`,
  `reconnecting`, `reconnect-failed`, `message`, or `error`; returns an
  unsubscribe function. `message` receives
  decoded JSON, and `error` receives an error. A temporary `disconnected`
  event can be followed by `connected` on recovery; `reconnect-failed` receives
  an error after the retry deadline. The new recovery events apply to HTTP
  handshake rooms.
- `room.createOffer()`, `room.createAnswer(offer)`, and
  `room.acceptAnswer(answer)`: asynchronous manual signaling. A room supports
  one initial offer/answer exchange and one peer. HTTP recovery performs
  subsequent signaling internally.
- `room.send(value)`: send a JSON-serializable value after `connected`; throws
  if the channel is not open or serialization fails. `room.close()` closes the
  room and is idempotent.
- `room.setIceServers(iceServers)`: replace the WebRTC ICE server array for
  the current connection and future recovery connections; throws if closed or
  the browser rejects the configuration.
- `createHandshake({ serverUrl, pollInterval, timeout, recovery, fetch })`: create an
  HTTP signaling client. `serverUrl` is an absolute HTTP(S) base URL, optionally
  with a path prefix; it may not contain credentials, a query, or a fragment.
  `pollInterval` and `timeout` are positive milliseconds, defaulting to 1,000
  and 120,000. `recovery` is `false` or a configuration object described
  above; `fetch` optionally overrides the global implementation.
- `handshake.createInvitation(room, appUrl, { signal })` creates a short URL;
  it replaces the URL fragment but preserves its path and query.
  `handshake.joinInvitation(room, invitation, { signal })` joins it;
  `handshake.waitForAnswer(room, invitation, { signal })` completes the
  creator's signaling. `signal` and the options object are optional.
  Configure the same trusted `serverUrl` on each side; invitations do not choose
  or override it.

## HTTP handshake protocol v1

The client uses a cryptographically random 32-byte token, encoded as 64
lowercase hexadecimal characters. All paths below are relative to the
configured server base URL. Requests containing JSON use `Content-Type:
application/json`. Responses with JSON must contain `"version": 1`.

| Method and path | Request | Success response |
| --- | --- | --- |
| `PUT sessions/{token}` | `{"version":1,"offer":{"type":"offer","sdp":"..."}}` | `201 {"version":1}` |
| `GET sessions/{token}` | none | `200 {"version":1,"offer":{"type":"offer","sdp":"..."}}` |
| `PUT sessions/{token}/answer` | `{"version":1,"answer":{"type":"answer","sdp":"..."}}` | `201 {"version":1}` |
| `GET sessions/{token}/answer` | none | `204` while waiting; otherwise `200 {"version":1,"answer":{"type":"answer","sdp":"..."}}` |
| `GET sessions/{token}/recovery` | none | `200 {"version":1,"generation":0,"request":null,"id":null,"offer":null,"answer":null}` initially; refresh session expiry |
| `PUT sessions/{token}/recovery` | recovery operation described below | `201 {"version":1}` |

Implementations must reject invalid descriptions and versions, return `404`
for missing or expired sessions, and return `409` rather than overwrite an
existing session or answer. The first valid answer wins. Use bounded request
sizes, session lifetimes and storage, and return non-2xx errors for failures.
Browser deployments need CORS for `GET`, `PUT`, `OPTIONS`, and `Content-Type`.
The client omits cookies and credentials, disables caching, and rejects
redirects. Use TLS and `Cache-Control: no-store`; never put secrets in logs.
Initial answer polling stops on answer, error, abort, or timeout; recovery
polling continues while the room is open.

### Recovery extension

The two peers poll `GET sessions/{token}/recovery` throughout the room lifetime.
The response contains the current nonnegative integer `generation`, pending
guest `request` ID or `null`, current recovery offer `id` or `null`, and its
`offer` and `answer` descriptions or `null`. Recovery endpoints return `409`
until the initial answer exists and `404` after expiry. Successful recovery
GETs refresh the session TTL. Each operation has `"version":1`, an `"action"`,
an `"id"` (a new random 64-character lowercase hex token), and a `"generation"`:

- The guest sends `"action":"request"` with the current observed generation to
  ask the creator to reconnect. Ignore a request for a stale generation and
  deduplicate retries by request ID.
- The creator sends `"action":"offer"` with the **next** generation, a new ID,
  and `"offer":{"type":"offer","sdp":"..."}`. Atomically replace the previous
  recovery exchange, clear its answer and pending request, and reject stale or
  conflicting generations with `409`.
- The guest sends `"action":"answer"` with the offer's generation and ID and
  `"answer":{"type":"answer","sdp":"..."}`. Reject stale or conflicting
  answers with `409`.

Identical repeated offer and answer writes must succeed idempotently; clients
retry after lost responses. Keep only the latest exchange per session, enforce
the same body limit and expiration policy as initial signaling, and protect the
token and descriptions as carefully as the initial invitation. Servers that
only implement the original endpoints cannot provide automatic recovery and
will report recovery request errors.

`handshake-server.mjs` is a minimal, in-memory Node.js 18+ implementation for
development and as a protocol example. It defaults to a five-minute session
lifetime, 1,000 sessions, a 128 KiB request body limit, and permissive CORS.
Active clients refresh the lifetime through recovery polling.
Set `PORT` and `STATICMESH_ORIGIN` when running it, or import
`createHandshakeServer({ origin, sessionTtl, maxSessions })` to configure it.
State is lost on restart and is not shared across instances. It does not provide
TLS, authentication, rate limiting, abuse protection, or TURN; put suitable
controls and HTTPS in front of it before any public deployment. CORS is not
authentication. Avoid request-URL logging in proxies.

## Try the included demo

Run `python3 -m http.server 8000` and open `http://localhost:8000/` in two
independent browser windows. On separate devices, serve the demo over HTTPS.
This demo uses **manual** two-way signaling, not the handshake server.

1. Select **Create invitation**, copy the link, and privately send it to the
   guest. Keep the creator tab open.
2. The guest opens it, selects **Join invitation**, and sends the response link
   back, keeping their tab open.
3. Paste the response into the original creator tab and select **Connect**.
   Alternatively, open it in another tab of the same browser and select
   **Send to creator tab**, if `BroadcastChannel` is available.

The static host does not relay messages. Manual links can be long and truncated
by messaging tools. Fragments are not sent in requests to the static host, but
can remain in browser history or messaging apps. Reloading either live tab loses
its connection.

## Development and npm

Run `npm test` (or `node --test tests/*.test.mjs`) with Node.js 18 or newer.
Automated tests simulate WebRTC and exercise the real HTTP handshake server.
For a real-WebRTC smoke test, serve the directory and open
`/tests/browser.html`; use the two-browser demo to check real networks.
For recovery, also run `node handshake-server.mjs` and open
`http://localhost:8000/tests/recovery-browser.html`; this test deliberately
closes a live data channel and checks that a message arrives after recovery.

The package has npm-compatible ES module exports for `staticmesh`,
`staticmesh/sharing`, and `staticmesh/handshake-server`; it has no runtime
dependencies. StaticMesh is available under the [MIT License](LICENSE). The
manifest is intentionally **private**: verify package-name availability and
ownership, and review the release process before removing `private` and publishing. No package is
published by this repository's current workflow. Inspect the package locally
with `npm pack --dry-run`.

## GitHub Pages

The existing GitHub Actions workflow tests the library and deploys the static
demo on pushes to `main`. Enable **Settings → Pages → Build and deployment →
Source: GitHub Actions**. The workflow builds content-versioned demo scripts in
`_site/`, while preserving stable `staticmesh.mjs` and `sharing.mjs` URLs.
Preview with `node build.mjs` and `python3 -m http.server 8000 --directory
_site`. GitHub Pages does not run the handshake or TURN server.
