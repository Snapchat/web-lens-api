# Multiplayer Plaza (PlayCanvas)

A small multiplayer game for a portrait Web Lens, and a working example of what every multiplayer Lens does. Everyone
walks their own Bitmoji around a shared plaza, the session host puts out a yellow orb, and whoever reaches it first
scores. Copy this folder to start your own game.

```bash
npm ci && npm run build && npm run build:examples
python3 -m http.server 8080   # then open /examples/multiplayer-plaza/ (the desktop stub: practice only)
```

`build:examples` copies `playcanvas.min.js`, `snap-api.js` and `meshopt_decoder.mjs` next to `index.html`; they are not
committed. To upload, zip `index.html`, all the `.js` files, `meshopt_decoder.mjs` and `assets/` with `index.html` at the
root of the zip. A Lens can load only its own files, so there is no CDN.

The Lens opens in **practice**, a solo game: the player walks their own Bitmoji to an orb of their own by touching and
dragging, and the start menu sits on top. The menu offers what `getActions()` lists: **Rejoin game**, **Play online**
and **Invite friends**. A session replaces practice when it joins, and a failed join or a disconnect brings practice
back. A Lens where multiplayer is not offered is practice only. `?bot=1` plays by itself and skips practice.

## What it does

- `main.js` is the game, in five parts: setup, Bitmoji, the save, netcode, and input and drawing.
- **Joining.** `host-net.js` (HostNet) asks `getActions()` and decides in this order: `joinInvitation` (a tapped
  invite) joins by itself; otherwise `inviteFriends` starts by itself and Snapchat opens its invite flow; otherwise
  `chooseAction` in `main.js` shows one button for each listed action. Nothing starts by itself after a failure or a
  disconnect: the buttons come back with a line saying why. While a start is under way (a search, an invite, a resume) the page shows a **Cancel** button: Snapchat shows none of its own, so HostNet's `onPending` shows it and `net.cancel()` aborts the join, which fails with `ERR_ABORTED` and brings the menu back. Every multiplayer Lens must support `findPublicMatch`.
- **Authority.** Each player sends their own position. The session host places the orb, decides who reached it first
  and sends the result. A new host carries on from the last state it received, so the game survives the host leaving,
  and a late joiner gets the current state. Deciding from reported positions favours the host when a pickup is
  contested, which is fine for one orb. A game with many pickups should let players claim them and have the host
  validate.
- **Bitmoji.** Every user in the session carries an `avatar` handle, and `player-bitmoji.js` passes the user to
  `snapchat.bitmoji`. Anyone with no Bitmoji, a request that rejects, the desktop stub or a bot gets the game's default
  character, a plain capsule in the player's own color. A game that wants a Bitmoji-like default adds its own model to
  `assets/` and loads it in `bitmojiFor()`.
- **The save** (`snapchat.storage`) is read before joining and written on every change and when the page hides, one
  write at a time.
- **Layout.** Snapchat can draw its own interface over the top of the Lens before the first tap, so everything at the top
  starts below the top tenth of the screen.

## URL switches

`?bot=1` plays by itself (and skips practice), `?debug=1` shows an overlay and logs the state every 5 seconds,
`?nohost=1` tries HostNet's fallback for a platform that reports no host, `?fresh=1` ignores the save.

## Testing it

`window.plaza.state()` returns `practice` (the solo game is on), the connection, the host, the players, the orb
(`star`), the scores and each player's Bitmoji source, for a test to read instead of pixels.

## Make it your game

- **Replace the game, keep the netcode.** Everything under "4. Netcode" in `main.js` is the contract with HostNet: what
  each player sends (`getInput`), what the host simulates and sends (`onAuthorityTick`, `encodeSnapshot`) and what
  everyone applies (`onSnapshot`). Replace the orb and the walking, not the roles.
- **A turn-based game** keeps its state where the plaza keeps the orb: the authority holds it and puts it in `meta`
  (`metaExtra`, `markMetaDirty`), and every client applies it in `onMeta`. A move is a message (`net.send`, arriving in
  `onMessage(body, from)`); the authority checks it, applies it and sends the new state.
- **Bitmoji quality** is set in one place, `BITMOJI_QUALITY` in `main.js`. `'medium'` suits most games; ask for `'high'`
  only when the camera gets very close to a few Bitmoji, and for `'low'` when many are on screen. A mesh below `'high'`
  is meshopt-compressed and needs the decoder (`pc.meshoptInitialize` in `main.js`, PlayCanvas 2.24 or later).
- **Keep** practice, the join, the save, the `visibilitychange` handling and `state()`.
- If the game adds files or folders, add them to the zip.
