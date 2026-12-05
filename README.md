# StaticMesh

StaticMesh is an experimental, dependency-free browser module for exchanging JSON
between two browsers over a WebRTC DataChannel. This first implementation uses
manual, two-way signaling: there is no signaling service, server-side state,
matchmaking, or guarantee that every network will connect.

## Try it

From this directory, run `python3 -m http.server 8000` and open
`http://localhost:8000/` in two independent browser windows or devices. On
different devices, serve the files over HTTPS from a static host. The server
only serves files; it does not relay messages.

1. Select **Create invitation**, then **Copy link** and send the link privately
   to your friend. Keep this creator tab open.
2. Your friend opens the invitation URL and selects **Join invitation**, then
   copies the response link and sends it back. They must keep their tab open too.
3. Paste the response URL into the original creator tab and select **Connect**.
   Alternatively, open the response in another tab of the same browser and
   select **Send to creator tab**. Wait for both original tabs to show
   **Connected**, then send messages.

An invitation can also be pasted using **I have an invitation**. Links contain
the full offer or answer in the URL fragment (`#mesh=...`), not in a request to
the static host. They can be long; messaging tools may truncate them. The page
removes an imported fragment from its address bar, but links can still remain
in messaging apps or browser history. They are single-session connection
details, not reusable room URLs. No signaling state is stored in local storage.

The response must reach the original creator tab: replacing that tab or
reloading it loses its live WebRTC connection. Cross-tab delivery uses
`BroadcastChannel` on the same origin and browser profile when available;
pasting the URL into the original tab works without it.

Use a private channel to exchange the descriptions: they can contain network
addresses and connection credentials. Only connect with people you trust.
There is no application-level identity verification or encryption beyond WebRTC's
transport encryption. Do not treat messages from a peer as trusted input.

## API

Both peers create a room and register listeners:

```js
import { createRoom } from "./staticmesh.mjs";

const room = createRoom();
room.on("connected", () => console.log("ready"));
room.on("message", data => console.log("received", data));
room.on("disconnected", () => console.log("connection lost"));
room.on("error", error => console.error(error));
```

The creator generates an offer, sends it to the guest, and accepts the returned
answer:

```js
const offer = await room.createOffer();
// Share JSON.stringify(offer), then obtain the answer text from the guest.
await room.acceptAnswer(JSON.parse(answerText));
```

The guest imports the offer and returns an answer:

```js
const answer = await room.createAnswer(JSON.parse(offerText));
// Share JSON.stringify(answer) with the creator.
```

Once connected, either peer can send JSON and close the room:

```js
room.send({ type: "thrust", active: true });
room.close();
```

`createRoom({ iceServers, iceGatheringTimeout })` accepts a WebRTC `iceServers`
array and a timeout in milliseconds (default 30,000). The default STUN server is
`stun:stun.l.google.com:19302`; using it sends network discovery requests to
Google. Supply your own STUN and, where needed, TURN configuration, or `[]` for
local candidates only. TURN servers may relay traffic and require credentials.
Some NATs and firewalls prevent connections without a suitable TURN server.

Offers and answers are plain `{ type, sdp }` objects and are complete only
after ICE gathering finishes. Pass them through `JSON.stringify` / `JSON.parse`
when copying. Each room supports one offer/answer exchange and one peer; make a
new room after closing or a signaling failure. Signaling methods reject on
failure or timeout. `send` throws when the channel is not open or the value
cannot be serialized as JSON. Listeners receive the decoded JSON value or, for
`error`, an error; `on` returns an unsubscribe function. `disconnected` can be
followed by `connected` if the connection recovers.

This is the library stage of the v0.1 proposal, not the Vectrune game. The
included chat page is a small manual interoperability demo.

## Tests

Run `node --test tests/*.test.mjs` with Node.js 18 or newer. The automated tests
use a simulated WebRTC implementation; the two-browser procedure above checks
actual browser and network interoperability. `tests/browser.html` is an
additional real-WebRTC smoke test using two peers in the same browser; serve
the directory as above and open `/tests/browser.html` to run it.

## Publish the demo on GitHub Pages

Create an empty GitHub repository, then from this directory:

```sh
git add .
git commit -m "Initial StaticMesh implementation" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
git remote add origin https://github.com/OWNER/REPOSITORY.git
git push -u origin main
```

Replace `OWNER/REPOSITORY` with your repository's owner and name. The local
repository must use the `main` branch. Before committing, check `git config
user.name` and `git config user.email` if you want to control the author
identity visible in the public commit.

In the repository's **Settings → Pages**, set **Build and deployment → Source**
to **GitHub Actions**. The workflow tests the library and deploys the static
demo on pushes to `main`; it can also be started from the Actions tab. If the
first deployment fails because Pages is not configured yet, select **Run
workflow** after changing the setting. The deployed URL appears in the
workflow's `github-pages` deployment and the Pages settings.

The workflow runs `node build.mjs` to publish the demo's HTML and JavaScript
files to `_site/`. The demo and its imports use content-hashed filenames so
cached scripts cannot be mixed with a different deployment's HTML. The stable
`staticmesh.mjs` and `sharing.mjs` URLs remain available for library consumers.
To preview the deployment locally, run `node build.mjs` followed by
`python3 -m http.server 8000 --directory _site`.

The demo is static and does not provide a signaling or TURN service.
