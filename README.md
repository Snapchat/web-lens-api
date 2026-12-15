# Snapchat Web Lens API

`@snap/web-lens-api` is the one script a Web Lens includes to reach native Snapchat capabilities:
**leaderboards**, **Lens+ subscription**, the user's **Bitmoji**, account-bound **storage**, **haptics**, and
**multiplayer** sessions. It talks to
the native JS bridge on iOS and Android, and falls back to a built-in **desktop stub** so you can build
and debug the whole game in a normal browser, the [PlayCanvas Editor](https://playcanvas.com) launch page,
or any local dev server.

The source is TypeScript (`src/`), built to `dist/`:

| File | Use |
|---|---|
| `dist/snap-api.js` | Classic `<script>` include. Installs `window.snapchat`. Also exported as `@snap/web-lens-api/snap-api.js`. |
| `dist/snap-api.mjs` | The package entry, an ES module; the same singleton as `window.snapchat`. |
| `dist/types/` | TypeScript declarations (`index.d.mts`). They type-check under `bundler`, `node16`/`nodenext` and `node10` resolution. |

## Install

```bash
npm install @snap/web-lens-api
```

```js
import snapchat from '@snap/web-lens-api';    // ESM (Vite, esbuild, PlayCanvas ESM scripts)
```

```html
<script src="snap-api.js"></script>            <!-- classic include: window.snapchat -->
```

The package is ESM-only: there is no CommonJS build. Vitest loads it as is. Jest's default CommonJS mode
cannot, so run Jest in its ESM mode (`node --experimental-vm-modules node_modules/jest/bin/jest.js`) with test
files written as ES modules.

Put the file in your game's zip (the one you upload to My Lenses, with `index.html` at its root): the Lens CSP
intentionally blocks fetching it at runtime.
Including the script twice is safe; the second copy returns the first instance.

## Usage

```js
await snapchat.init();                                    // discovers what this host serves

if (snapchat.isSupported('leaderboards')) {
  // Lower-is-better games must pass ordering: 'ascending' on every submission. score is an integer.
  await snapchat.leaderboards.submitScore({ score: 42 });
  // Opens the Lens's own native leaderboard panel (trophy UI); submit first so it has data.
  await snapchat.leaderboards.show();
}

if (snapchat.isSupported('subscription')) {
  const { eligible } = await snapchat.subscription.getStatus();   // gate Lens+ content on this
  const outcome = await snapchat.subscription.requestUpgrade();   // Lens+ upgrade offer → Snapchat's paywall
  // Fires when the user's Lens+ status changes while the Lens is open, e.g. after subscribing elsewhere.
  const unsubscribe = snapchat.subscription.onStatusChanged(({ eligible }) => { /* react */ });
}

if (snapchat.isSupported('bitmoji')) {
  const { hasAvatar } = await snapchat.bitmoji.getAvatarInfo();
  const { variants } = await snapchat.bitmoji.getVariants();      // unnamed variant ids, server-curated
  const { url } = await snapchat.bitmoji.get2DAvatar({ variant: variants[0], size: 'large' });
  const pose = await snapchat.bitmoji.get2DAvatar({ variant: '10221961' }); // an id from bitmoji.com/stickers
  const glb = await snapchat.bitmoji.get3DAvatar();               // { url, isDefault }: rigged GLB on the Bitmoji rig, no clips
  const small = await snapchat.bitmoji.get3DAvatar({ meshQuality: 'medium', textureQuality: 'low' }); // smaller GLB; a mesh below high needs meshopt
}

// Friends' Bitmoji (bitmoji v2): opaque per-session handles, passed as `avatar`. Never store a handle.
if (snapchat.isSupported('bitmoji', 2)) {
  const { avatars } = await snapchat.bitmoji.getFriendAvatars({ count: 3 });   // ERR_INTERNAL: none right now
  for (const friend of avatars) {                                 // [{ avatar: handle, firstName? }]
    const { url } = await snapchat.bitmoji.get3DAvatar(friend);   // same calls, a friend's Bitmoji
    if (friend.firstName) nameTag.text = friend.firstName;        // bitmoji v3+, when available
  }
}
// The list is fixed for the session; an empty answer is kept for a cooldown (~30 s) before the host looks again.

// Stock NPC Bitmoji for crowds and opponents (bitmoji v3): same seed, same cast every launch.
if (snapchat.isSupported('bitmoji', 3)) {
  const { avatars: npcs } = await snapchat.bitmoji.getNpcAvatars({ count: 5, seed: 'level-1' });
  const { url: npcGlb } = await snapchat.bitmoji.get3DAvatar(npcs[0]);
}

if (snapchat.isSupported('storage')) {
  const { found, value } = await snapchat.storage.get('save');    // per-Lens, account-bound JSON store
  await snapchat.storage.set('save', { level: found ? value.level + 1 : 1 });
}

if (snapchat.isSupported('haptics')) {
  await snapchat.haptics.impact('heavy');                          // light | medium (default) | heavy | soft
  // Up to 16 taps and buzzes in 1 s; build success/warning/error feels from these.
  await snapchat.haptics.pattern([{ t: 0, type: 'tap', intensity: 0.5 }, { t: 80, type: 'tap' }]);
  // Plays nothing when device haptics are off, or within 50 ms of the last haptic (or while its pattern plays).
}
```

Capabilities are discovered at runtime, so call `init()` once and check `isSupported()` before using one; any call
can still reject (see [Errors](#errors)). A capability's contract only grows: its version goes up when it gains
actions, and a breaking change ships under a new capability name, so code written against one version keeps
working on newer hosts.

The `examples/` folder in the source repository has one runnable page per capability (not part of the npm package). Full reference docs are
generated from the source with `npm run build:docs` (see [Development](#development)).

## More resources

The npm package holds the SDK and this README. For multiplayer, the [Multiplayer page](https://developers.snap.com/web-lenses/multiplayer) in the developer docs walks
through the flow, game design and testing, and has guides, tools and agent skills for building and testing multiplayer Lenses.

The [repository](https://github.com/Snapchat/web-lens-api) has useful example projects and scripts.

## Lens+

Lens+ is a Snapchat subscription. With the `subscription` capability, a Web Lens can put some of its content, such as
a bonus level, behind Lens+: your game checks whether the user can use that content and, if they can't, asks
Snapchat to show the Lens+ upgrade offer. Snapchat runs the payment. Your game gets only yes-or-no answers and a
`reason` code: never the price, plan or payment details, and it can't take a payment itself.

### The three calls

| Call | What it does |
|---|---|
| `getStatus()` | Resolves `{ eligible }`: whether the user can use this Lens's Lens+ content right now. Lock the content when it's `false`. |
| `requestUpgrade()` | Shows the Lens+ upgrade offer, then Snapchat's paywall if the user taps through. Resolves `{ subscribed }` when they're done: whether they have Lens+ now. |
| `onStatusChanged(callback)` | Calls back with `{ eligible }` when the user's Lens+ status changes while the Lens is open, such as after subscribing in another Lens or in Settings. Returns a function that stops listening. Not every Snapchat version sends it, so unlock on the result of `requestUpgrade()`. |

When the upgrade offer didn't complete for a reason other than the user's choice, `requestUpgrade()` also returns a
`reason`:

| `reason` | Meaning |
|---|---|
| `too_soon` | It was called too soon after the Lens opened. Snapchat showed nothing, so try again a little later. |
| `already_in_flight` | Another upgrade offer is on screen. Snapchat showed nothing. |
| `user_ineligible` | The user can't buy Lens+ in the app, for example because their subscription is managed elsewhere. Snapchat tells them so. |

It rejects with `ERR_INTERNAL` when nothing could show the offer.

### Who can use your Lens+ content

Snapchat decides who is eligible, not your game, and it locks Lens+ content only on a Lens+ Lens. On a Lens+ Lens, only
users with Lens+ are eligible. On any other Lens, every user is eligible, and `requestUpgrade()` resolves
`{ subscribed: true }` at once without showing anything:

| | User with Lens+ | User without Lens+ |
|---|---|---|
| **Lens+ Lens** | Eligible | Not eligible until they subscribe |
| **Any other Lens** | Eligible | Eligible |

Snapchat may also make a Lens+ Lens free for everyone, for example during a promotion that brings it more players and
subscribers. Your game doesn't need to handle this: keep gating on `eligible`.

A Lens you push to your phone isn't a Lens+ Lens, so every user is eligible there. Build and test the locked path on the
[desktop stub](#the-three-environments) instead: its user starts without Lens+, and `requestUpgrade()` subscribes
them after a fake half-second offer.

### Submitting a Lens+ Lens

Only a Lens+ Lens can have Lens+ content. When the submission scan finds calls to `snapchat.subscription` (see
below), Snapchat enforces that:

- **A new Lens becomes a Lens+ Lens when you submit it.** Snapchat enrolls it in Lens+. The Lens+ requirements
  apply, and a submission that misses one is rejected with the reason:
  - a verified phone number and Lens+ program eligibility;
  - a video as the first preview;
  - a Lens+ submission left in your monthly quota;
  - no music or lyrics;
  - Public visibility: a Hidden or Offline Lens is made Public, and a Draft is rejected.
- **An update can't add Lens+.** An update that adds the calls to a Lens that isn't a Lens+ Lens is rejected. Decide
  before the first submission, or submit a new Lens.
- **Snapchat 14.33 or later.** Snapchat records 14.33 as the oldest version that can run the Lens, so users on older
  versions don't get it.

### Make sure the scan finds your calls

The submission scan finds `getStatus()`, `requestUpgrade()` and `onStatusChanged()` called on anything named
`subscription`, or on a variable assigned from it:

```js
snapchat.subscription.getStatus();               // found
this.subscription.getStatus();                   // found: named subscription

const sub = snapchat.subscription;
sub.requestUpgrade();                            // found: a variable assigned from it

this.lensPlus = snapchat.subscription;
this.lensPlus.getStatus();                       // missed: a property with another name

const check = (api) => api.getStatus();
check(snapchat.subscription);                    // missed: passed to a function
```

A Lens whose calls are all missed is never enrolled. Snapchat still serves it the `subscription` API, so every user is
eligible and its Lens+ content is open to everyone. Keep the name `subscription`, or assign it to a variable.
Bundling this API without calling it doesn't enroll a Lens.

## Multiplayer

Realtime sessions for Web Lens games, from Snapchat 14.36. Snapchat finds the players, shows the matchmaking progress
and carries the messages; your Lens joins, sends and receives, with no server of your own. Failures reject with a
stable `ERR_*` code, also available as `snapchat.errors.*`.

```js
await snapchat.init();
if (!snapchat.isSupported('multiplayer')) return showSoloMode();

const { actions } = await snapchat.multiplayer.getActions(); // e.g. ['inviteFriends', 'findPublicMatch']
const pending = snapchat.multiplayer.findPublicMatch({ min: 2, target: 4 });
cancelButton.onclick = () => pending.abort();

let session;
try {
    session = await pending.session;
} catch (e) {
    if (e.message === snapchat.errors.ABORTED) return showMenu();
    return showError(e.message); // e.g. 'ERR_NO_MATCH'
}

session.onMessages(messages => messages.forEach(m => applyMove(m.sender, JSON.parse(m.payload))));
session.onPresence(({ joined, left }) => showPlayers(session.users));
session.onDisconnect(({ code }) => endGame(code)); // the session is dead
board.onLocalMove = move => session.send(JSON.stringify(move));
```

Every multiplayer Lens works with both friends (the invite flow) and matchmaking, goes through Snapchat's multiplayer
review when you submit it, and must not offer in-game communication between players, which review blocks. A Lens that calls `snapchat.multiplayer` can't also call
`snapchat.bitmoji.getFriendAvatars()`: Snapchat rejects a Lens that does both when you submit it. The desktop stub does not advertise `multiplayer`: test with the tools in the Multiplayer documentation
([Testing multiplayer locally](#testing-multiplayer-locally)) or on a device.

New to multiplayer? The [Multiplayer page](https://developers.snap.com/web-lenses/multiplayer) walks through building one, designing for
dropped players and late joiners, and testing as several players on your computer.

### Start a session

`getActions()` says what your Lens can start now, and one call per action starts it. Which actions are offered depends
on where the player opened your Lens: from a chat they get `inviteFriends` or `joinInvitation`, from the camera or
Games Explorer `findPublicMatch`. `getActions()` joins nothing and takes no parameters. Call it again after a join
fails or a session ends, because the list changes with the state of the invite and of the session the player was in.

```js
const { actions } = await snapchat.multiplayer.getActions();
inviteButton.visible = actions.includes('inviteFriends');
playButton.visible = actions.includes('findPublicMatch');
inviteButton.onclick = () => snapchat.multiplayer.inviteFriends({ min: 2, max: 8 }).session.then(play, showMenu);
playButton.onclick = () => snapchat.multiplayer.findPublicMatch({ min: 2, target: 8 }).session.then(play, showMenu);
```

| Action | Call | What it does |
|---|---|---|
| `joinInvitation` | `joinInvitation()` | Joins the session of the invite message the player tapped. When that match is gone it rejects `ERR_NO_MATCH`, and the next `getActions()` no longer lists it |
| `resume` | `resume()` | Returns to the session the player is still in after the Lens closed without `leave()`. `leave()` ends that right, so `resume` is never offered after it |
| `inviteFriends` | `inviteFriends({ min, max })` | Opens Snapchat's invite flow, sends the invite and joins the new friends session. `min` and `max` are integers that include the local player, 1 ≤ `min` ≤ `max` ≤ 64, `max` ≥ 2 |
| `findPublicMatch` | `findPublicMatch({ min, target, max?, lobbyMode? })` | Joins a matched session through matchmaking: 1 ≤ `min` ≤ `target` ≤ `max` ≤ 64, `max` ≥ 2, and `max` defaults to `target`. The first time a player matchmakes, Snapchat asks for their consent |

You can't mix the two: a friends session never gets matched players, and a matched session never takes invites. Only one join or
session runs at a time: another call rejects `ERR_ALREADY_IN_SESSION` until the first fails, is aborted, is left or
disconnects. A call that `actions` does not list rejects `ERR_ACTION_NOT_SUPPORTED`. `getActions()` leaves out an
action name this SDK does not know.

Each call returns a `PendingSession`:

| `PendingSession` | |
|---|---|
| `session` | `Promise<Session>`. Rejects `ERR_NO_MATCH`, `ERR_SERVICE_UNAVAILABLE`, `ERR_JOIN_RESTRICTED`, `ERR_ALREADY_IN_SESSION`, `ERR_ABORTED`, `ERR_ACTION_NOT_SUPPORTED`, `ERR_INVITE_CANCELLED`, `ERR_INVITE_PLAYER_LIMIT_EXCEEDED`, `ERR_INVALID_PARAMS`, `ERR_INTERNAL` |
| `abort()` | Rejects `session` with `ERR_ABORTED` at once and cancels the search. No-op once settled |

If a session ends without `leave()` (a disconnect, or the Lens closes), Snapchat keeps the player's place only for a
short window (seconds), and only until `leave()`. `resume()` returns to it inside that window, and `localUser` gets a
new `connectionId`. Do not rely on it to continue a game: nothing replays the messages the player missed, so ask the
host for the current state after a resume. Snapchat can also end a session while the app is in the background: `onDisconnect`
fires with `ERR_NETWORK`.

### Open lobby

By default a matched session is an open lobby: it starts at `min` players, and the matchmaker adds players while it is
below `target`, also to fill the slot of a player who leaves. The session host can close the lobby gate (no more
players from the matchmaker) and open it again. `lobbyMode: 'classic'` asks for the server's default for the Lens
instead: the session forms once `min` or `target` players are found, and takes no players after it forms. Matchmaking
looks for `target` players and can form with fewer, at least `min`, after a wait, so `findPublicMatch()` can stay pending
for a while: show a "finding match" indicator and offer a cancel button that calls `abort()`.

In an open lobby (the default) the session starts as soon as `min` players are found, and the matchmaker keeps adding
players while it has fewer than `target`. So `min` is the fewest players your game can start with, and `target` is the
size matchmaking fills the session to. A session can fall below `min` when players leave and nobody arrives, so show that
the game is waiting for more players. `max` defaults to `target`.

| | |
|---|---|
| `session.lobbyState` | `'open'`, `'closed'`, or `null` until Snapchat confirms the gate (always `null` in a classic session) |
| `session.setLobbyState(state)` | Host only. Resolves when Snapchat accepts the request; the new gate arrives through `onLobbyStateChanged`. Rejects `ERR_INVALID_PARAMS` (not the host, not an open lobby, bad value) or `ERR_SESSION_ENDED` |
| `session.onLobbyStateChanged(cb)` | `{ lobbyState, previous }` on each real change; `lobbyState` is already updated. Returns an unsubscribe function |

Make the game accept a new player at any time: the host sends the current state when `onPresence` reports a join.
Players the matchmaker sent before a close can still arrive for a few seconds. A closed gate stops the matchmaker only.

```js
const session = await snapchat.multiplayer.findPublicMatch({ min: 2, target: 4, max: 6 }).session;
session.onLobbyStateChanged(({ lobbyState }) => showGate(lobbyState));
startButton.onclick = () => session.isHost && session.setLobbyState('closed'); // no late joiners mid-round
```

### Session

| `Session` | |
|---|---|
| `localUser` | This device's `SessionUser` |
| `users` | Frozen array of everyone, local user included; replaced on presence. Order unspecified |
| `host` | The session host, the same user on every device, or `null` until there is one. Use it as the game's authority |
| `isHost` | Whether `host` is this device's user |
| `requestHostSwitch(user?)` | Asks to move the host. Development sessions only: on a published Lens it does nothing. The change arrives through `onHostChanged` |
| `send(payload)` | Broadcast a UTF-8 string or a `Uint8Array`, at most 96 KiB either way, to the others; receivers get a text or binary `Message` to match. Resolves when Snapchat accepts it, not on delivery. Rejects `ERR_INVALID_PARAMS`, `ERR_SESSION_ENDED` |
| `getServerTimestampMs()` | Server time estimate in ms, the same clock on every device |
| `onMessages(cb)` | Batches of `Message`, in arrival order; every listener gets every batch. Returns an unsubscribe function |
| `takeMessages()` | Drains messages that arrived while no `onMessages` listener was registered |
| `onPresence(cb)` | `{ joined, left }`; `users` is already updated. Returns an unsubscribe function |
| `onHostChanged(cb)` | `{ host, previous }`; `host` is already updated. If the host leaves, a new host is chosen at once; if it stops responding, that can take around 8 to 10 seconds. Returns an unsubscribe function |
| `onDisconnect(cb)` | `{ code }`: `ERR_NETWORK`, `ERR_SESSION_TERMINATED` or `ERR_INTERNAL`. Returns an unsubscribe function |
| `leave()` | Idempotent, never rejects, removes every listener. Later `send()` rejects `ERR_SESSION_ENDED` |

A `SessionUser` is a frozen `{ userId, connectionId, displayName, joinServerTimeMs }`, and the same connection is the
same object for the session's lifetime, so `message.sender === session.users[i]` holds. `userId` is an id for the
player that is specific to your Lens and stays the same for that player across sessions and devices; use it to recognise
a player (to give a returning player their seat back, say), never to look one up elsewhere. `displayName` is
a version of the player's name that you can show to other players. `connectionId` is new each time a player joins. A `Message` is
`{ sender, payload, sentServerTimeMs, binary }`: `payload` is a string, or a `Uint8Array` when `binary` is true.
Listener exceptions are logged and do not stop other listeners. Listeners registered right after
`await pending.session` miss no event. Delivery is at most once and in the order Snapchat received the messages, with no acknowledgement.

| Limit | Value |
|---|---|
| Players per session | 64 |
| Message size | 96 KiB |
| Send rate | 250 messages per 5 seconds per player, and about 1,280 messages per second per session; messages past either limit are refused or dropped |
| Inbound buffer | 256 messages; the oldest are dropped silently when it is full |
| Inactivity | Players who are inactive for some time are removed from the match |

### Players' Bitmoji

A `SessionUser` is a Bitmoji target, like a `getFriendAvatars()` entry: pass the user itself to
`snapchat.bitmoji.get3DAvatar(user)`, `get2DAvatar({ ...user, size, variant })` or `getAvatarInfo(user)`. Every user in
the roster, the local user included, carries `avatar`, an opaque handle Snapchat issued for this session; no user id or
avatar id reaches the Bitmoji calls, and the reply is the same media URL as for the local user. Leaving the target out
still means the local user.

| Outcome | |
|---|---|
| A player with a Bitmoji | `{ url }`, plus `isDefault: false` from `get3DAvatar()`. Load it soon: the URL expires after about 5 minutes |
| A player with no Bitmoji | Rejects `ERR_INTERNAL`, or answers with Snap's default Bitmoji and `isDefault: true` where the host serves it |
| A player who left, or a session that ended | Rejects `ERR_INVALID_PARAMS` |
| A host that issues no handles (`user.avatar` absent) | Rejects `ERR_INVALID_PARAMS`, never the local user's avatar |

```js
// Catch each call apart: a player with no Bitmoji rejects get2DAvatar(), and that must not skip the model.
async function showBitmoji(u) {
    try {
        showChip(u, (await snapchat.bitmoji.get2DAvatar({ ...u, size: 'small' })).url);
    } catch (e) {
        showDefaultChip(u); // ERR_INTERNAL: no Bitmoji; ERR_INVALID_PARAMS: the player already left
    }
    try {
        showModel(u, (await snapchat.bitmoji.get3DAvatar(u)).url);
    } catch (e) {
        showModel(u, bundledDefaultModelUrl);
    }
}

// The players already there, then each one who joins.
session.users.forEach(showBitmoji);
session.onPresence(({ joined }) => joined.forEach(showBitmoji));
```

### Testing multiplayer locally

The [Multiplayer page](https://developers.snap.com/web-lenses/multiplayer#test-your-multiplayer-lens-on-your-computer) in the developer docs has utilities, tools and guides for testing a multiplayer Lens as several players on your computer, with no phone.

## PlayCanvas

### Setup

- **Editor projects.** Upload `snap-api.js` as a Script asset and set its *Loading Type* to **Before Engine**. Take it
  from `node_modules/@snap/web-lens-api/dist/` after `npm install`, or download it from
  [jsDelivr](https://cdn.jsdelivr.net/npm/@snap/web-lens-api/dist/snap-api.js). `window.snapchat` is then ready before
  any of your scripts initialize, and the file is part of every build you download, so zip the downloaded build as it is
  (with `index.html` at the root) and upload it to My Lenses. Don't add it under *Settings → External Scripts*: those
  load from a URL at runtime, which the Lens CSP blocks. The Editor's Launch page (`launch.playcanvas.com`) is not a
  Lens origin, so there every call answers with the desktop stub's canned data and logs to the console: iterate there,
  then test on a device.
- **Engine-only / ESM projects.** `import snapchat from '@snap/web-lens-api'` alongside `playcanvas`; your
  bundler inlines it, so nothing is fetched at runtime.
- **Worked example.** `examples/bitmoji-dance/` in the source repository renders the
  user's Bitmoji with the PlayCanvas engine and plays a dance clip from a GLB on it through the standard anim
  component. It is three script tags and one short `main.js`, with the engine and this API copied in as files,
  which is also what a real upload looks like: everything the game needs is in the zip, so nothing is fetched
  at runtime. `examples/bitmoji-low-poly/` does the same with the smaller, meshopt-compressed model from
  `get3DAvatar({ meshQuality: 'low' })`, decoded by `pc.meshoptInitialize`.

### Recipes

Plain Engine code: `app` is your `pc.Application` (`this.app` inside a script), `snapchat.init()` has resolved
once at startup, and with ES modules the same names come from `playcanvas` instead of the `pc` global.
`isSupported()` is false until `init()` resolves, so a check in a script's `initialize()` that doesn't await it
reads as "not supported". Every recipe has a fallback, because a capability can be missing, the user may have no
Bitmoji, and any call can reject.

**Loading and freeing assets.** Bitmoji URLs are opaque and expire after about five minutes, so load each one as
soon as you get it, and call the API again for the next load rather than keeping the URL. Neither needs a file
extension: the asset type is enough. An explicit asset keeps loading and freeing side by side:

```js
// Registers and loads an asset; resolves when it is ready, and rejects (unregistering it) on error.
function loadAsset(name, type, url) {
  const asset = new pc.Asset(name, type, { url });
  return new Promise((resolve, reject) => {
    asset.ready(() => resolve(asset));
    asset.once('error', (err) => {
      app.assets.remove(asset);
      reject(err);
    });
    app.assets.add(asset);
    app.assets.load(asset);
  });
}

// Frees an asset from loadAsset. Destroy the entities that use it first.
function unloadAsset(asset) {
  asset.unload();                // for a GLB, this also frees its meshes, materials and textures
  app.assets.remove(asset);
}
```

**Bitmoji as a 3D character.** Bitmoji GLBs share one rig, Snap's own rather than a humanoid one, and have no
animations, so play clips authored on that rig: a clip made for another skeleton, such as a Mixamo character's,
leaves the avatar in its bind pose. For a user without a Bitmoji, a host serving `bitmoji` v3 may answer
`get3DAvatar()` with Snap's default Bitmoji, flagged `isDefault: true`; other hosts reject `ERR_INTERNAL`. So keep a
default avatar on the same rig in your game's zip, for those hosts, failed fetches and the desktop stub (whose GLB is
an empty placeholder). If you need one, download Snap's public default Bitmoji (about 2.5 MB) once and add it to the
zip: `https://cf-st.sc-cdn.net/3d/glb/99084526856_24?atlas=false&lod=0&ua=2&usePbr=true`. A Lens can't fetch it at
runtime.

```js
async function loadAvatar() {
  if (snapchat.isSupported('bitmoji') && !snapchat.isStub) {
    try {
      return await loadAsset('avatar', 'container', (await snapchat.bitmoji.get3DAvatar()).url);
    } catch (e) {
      console.warn('Using the default avatar:', e.message);
    }
  }
  return loadAsset('avatar', 'container', 'assets/avatar_default.glb');
}

const [avatarAsset, danceAsset] = await Promise.all([loadAvatar(), loadAsset('dance', 'container', 'assets/dance.glb')]);
const avatar = avatarAsset.resource.instantiateRenderEntity();
avatar.addComponent('anim');
avatar.anim.assignAnimation('Dance', danceAsset.resource.animations[0].resource);
app.root.addChild(avatar);
```

When the character leaves the game, or before loading a different avatar (keep `danceAsset` loaded for the next one,
and pass it to `unloadAsset` once the game is done with the clip):

```js
avatar.destroy();                // first, so nothing still renders the freed meshes
unloadAsset(avatarAsset);
```

**Bitmoji as a UI image.** On an image element, here `portrait` (an entity with an `element` component of type
`'image'`); keep your own placeholder (`placeholderTexture` below) on it for when there is no Bitmoji:

```js
async function loadAvatarImage() {
  if (!snapchat.isSupported('bitmoji')) return null;
  try {
    const { url } = await snapchat.bitmoji.get2DAvatar({ size: 'large' });   // rejects without a Bitmoji
    return await loadAsset('avatar-image', 'texture', url);
  } catch (e) {
    console.warn('No Bitmoji image:', e.message);
    return null;
  }
}

const imageAsset = await loadAvatarImage();
if (imageAsset) portrait.element.texture = imageAsset.resource;
```

And to free it:

```js
portrait.element.texture = placeholderTexture;
unloadAsset(imageAsset);
```

**Bitmoji sticker poses.** Pass a sticker id from the [Bitmoji sticker library](https://www.bitmoji.com/stickers/)
as `variant` to get the user's own avatar in that pose. The id is the number in the sticker's image URL: the file name in
`sdk.bitmoji.com/me/sticker/…/<id>.png?…`, or the first number in `sdk.bitmoji.com/render/panel/<id>-…`
([preview](https://sdk.bitmoji.com/render/panel/10221961-99084526856_24-v1.png?transparent=1&palette=1)). Apps without stickers reject it
`ERR_INVALID_PARAMS`, so keep your bundled picture as the fallback. An unknown id, or a call while 16 stickers are
waiting, rejects `ERR_INTERNAL`.

**Friends' Bitmoji as characters.** A Lens that uses multiplayer can't call `getFriendAvatars()`: Snapchat rejects a Lens that
uses both when you submit it. In a multiplayer Lens, show the players in the session instead (see
[Players' Bitmoji](#players-bitmoji)). Hosts serving `bitmoji` v2 also serve the user's friends: `getFriendAvatars()`
returns opaque handles, and each one passed as `avatar` to `get3DAvatar()`, `get2DAvatar()` or `getAvatarInfo()`
answers for that friend. No full name, user id or avatar id crosses the bridge: only the handle and, from `bitmoji` v3
hosts, the friend's first name. What the host does:

- **Who.** Up to `maxBatchCount` (from `getAvatarInfo()`, 20 by default, never above 50) of the user's most recent
  friends who are mutual, not blocked, have a Bitmoji and share it in Friendmoji. Never the user.
- **Order.** It shuffles them once and keeps that list for the session, so every call returns the first `count` of
  the same list and the order says nothing about who the user talks to most. Ask once for the most you will show;
  a later call with a bigger `count` returns the same first handles plus more.
- **Fewer friends.** A short pool gives a shorter list, or an empty one. It is never padded, so fill the rest of
  the scene with your own characters.
- **Cooldown.** When it finds no eligible friends, or can't read the friend list (`ERR_INTERNAL`), it keeps that
  answer for a cooldown, 30 seconds by default, before it looks again, so the friend list can finish syncing
  without being re-read on every call. A call within the cooldown gets the same result; ask again at a natural
  break, such as the next round, not in a loop.
- **Handles.** Valid only in the Lens session that got them: a new session, or another Lens, gets new ones, and an
  old handle rejects `ERR_INVALID_PARAMS` rather than answering with the user. Never store or parse one. Pass the
  entry itself, `get3DAvatar(friend)`, not `get3DAvatar(friend.avatar)`: a bare string target rejects
  `ERR_INVALID_PARAMS`. Entries never carry a field named like a call option, so `{ ...friend, size }` is safe. A call
  that passes a handle, and `getFriendAvatars()` itself, before `init()` has resolved rejects `ERR_NOT_INITIALIZED`
  (and logs a warning), on the desktop stub too, so a missing `init()` shows up while you build, not on a device.
- **First name.** Since `bitmoji` v3, entries may include the friend's first name (`firstName`) when it's available.
  Handle it being absent.
- **Support.** Check `isSupported('bitmoji', 2)`, as for any capability. After that, `ERR_INVALID_PARAMS` means a
  bug in the call, such as a bad `count`, and `ERR_INTERNAL` means the friend list is unavailable right now: play
  solo this round.

Each friend is a full avatar GLB (about 1–3 MB), so load only the friends you show, and free each one when it
leaves the scene:

```js
async function loadFriends(count) {
  if (!snapchat.isSupported('bitmoji', 2) || snapchat.isStub) return [];   // the stub's GLBs are empty
  let avatars = [];
  try {
    ({ avatars } = await snapchat.bitmoji.getFriendAvatars({ count }));
  } catch (e) {
    if (e.message !== snapchat.errors.INTERNAL) throw e;                      // ERR_INVALID_PARAMS: fix the call
    console.warn('No friends this round:', e.message);                         // the list is unavailable right now
  }
  const assets = await Promise.all(avatars.map(async (friend, i) => {
    try {
      return await loadAsset(`friend-${i}`, 'container', (await snapchat.bitmoji.get3DAvatar(friend)).url);
    } catch (e) {
      console.warn('Skipping a friend:', e.message);
      return null;
    }
  }));
  return assets.filter(Boolean);
}

const friendAssets = await loadFriends(3);                                  // may be fewer than 3, or none
for (const asset of friendAssets) app.root.addChild(asset.resource.instantiateRenderEntity());
```

**Stock NPCs.** `getNpcAvatars({ count, seed })` returns handles for stock NPC Bitmoji, for crowds, opponents, or
to pad a short friend list. Pass a `seed` (a level name works) to get the same NPCs in the same order on every
launch; leave it out for a random pick. No NPC repeats, and a `count` above what the host has returns all of them.
Hosts serving `bitmoji` v3 serve NPCs: check `isSupported('bitmoji', 3)`. Like `getFriendAvatars()`, it needs `init()`
first, and the handles work like friends'.

**Save game.** Storage is per Lens and per account. The first call of a session opens the store and can take
seconds on a cold start, so await it behind a loading state rather than timing it out, and write nothing until it
has answered: a write before then replaces the save that is still being read. Save when the state changes and when
the page is hidden, since a Lens is closed by a swipe with no teardown of its own, but not once per frame: the
host bounds how many calls can be in flight, so a burst rejects `ERR_QUOTA_EXCEEDED`. Chaining writes through one
promise keeps one in flight:

```js
let loaded = false;                                // no writes until the first read has answered
let pending = Promise.resolve();

// If the first read fails, saving stays off for the session rather than writing over a save it couldn't read.
async function loadSave() {
  if (!snapchat.isSupported('storage')) return null;
  await pending;                                   // a later re-read waits for queued saves to land
  try {
    const result = await snapchat.storage.get('save');
    loaded = true;
    return result.found ? result.value : null;
  } catch (e) {
    console.warn('No save:', e.message);           // e.g. ERR_STORAGE_UNAVAILABLE
    return null;
  }
}

// Resolves true once the save lands, false if it was refused or saving is off.
function writeSave(state) {
  if (!loaded) return Promise.resolve(false);
  // Handling the rejection keeps the chain alive: one failed save must not reject every save after it.
  pending = pending
    .then(() => snapchat.storage.set('save', state))      // any JSON up to 32 KiB
    .then(() => true, (e) => {
      console.warn('Save failed:', e.message);            // the previous save is unchanged
      return false;
    });
  return pending;
}

// gameState is your game's current progress, the same value you pass to writeSave() as it changes.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') writeSave(gameState);
});
```

A `get` answers for the account signed in at that moment, so a value read at startup is a copy: write what
changed as it changes, rather than writing that copy back later over saves made since.

**Lens+ gated content.** Lock the content on `getStatus()`, and unlock it when `requestUpgrade()` resolves
`subscribed`. [Lens+](#lens) explains when content is locked and how a Lens becomes a Lens+ Lens:

```js
async function unlockBonusLevel() {
  if (!snapchat.isSupported('subscription')) return false;
  try {
    if ((await snapchat.subscription.getStatus()).eligible) return true;
    const { subscribed, reason } = await snapchat.subscription.requestUpgrade();
    if (reason) console.info('Upgrade offer not completed:', reason);   // 'too_soon' | 'already_in_flight' | 'user_ineligible'
    return subscribed;
  } catch (e) {
    console.warn('Lens+ unavailable:', e.message);           // ERR_INTERNAL: nothing could show the offer
    return false;
  }
}

// A subscription completed elsewhere (another Lens, Settings) arrives here when the host reports it.
snapchat.subscription.onStatusChanged(({ eligible }) => setBonusLevelLocked(!eligible));
```

**Leaderboard at game over.** Submit first so the panel has data:

```js
async function showLeaderboard(score) {
  if (!snapchat.isSupported('leaderboards')) return;
  try {
    // Integer scores only; a lower-is-better game also passes ordering: 'ascending' every time.
    await snapchat.leaderboards.submitScore({ score: Math.round(score) });
    await snapchat.leaderboards.show();
  } catch (e) {
    console.warn('Leaderboard unavailable:', e.message);
  }
}
```

## Errors

Every call returns a Promise and never throws synchronously. Failures reject with an `Error` whose `message` is
one of `snapchat.errors.*`; there is no native error text to parse, and a failure the API cannot classify (such as
params that cannot be serialized) is `ERR_INTERNAL`:

| Code | Meaning |
|---|---|
| `ERR_MALFORMED_REQUEST` | The request envelope or `app://<capability>/<action>` URI failed validation (API bug — file it). |
| `ERR_UNKNOWN_CAPABILITY` | Not served on this app version / surface / Lens. Check `isSupported()` first. |
| `ERR_INVALID_PARAMS` | Params rejected against the capability's allowlist (bad `ordering`, a retired `variant` or a sticker id on an app without stickers, a reserved parameter, non-integer `score`, a `count` below 1, an unknown or expired `avatar` handle, a bare string where a target object belongs, unknown action…). |
| `ERR_INTERNAL` | The capability failed natively; nothing to parse, retry or degrade. For `getFriendAvatars()` it is kept for a cooldown before the host retries. Also an unknown sticker id, or a sticker call while 16 are waiting. |
| `ERR_QUOTA_EXCEEDED` | A `storage` write would exceed the byte or key quota, or too many `storage` calls are in flight; the store is unchanged. |
| `ERR_STORAGE_UNAVAILABLE` | `storage` has no durable backing on this device or session, or the Lens is closing (a save fired as it's swiped away). |
| `ERR_UNSUPPORTED_HOST` | API-only: inside Snapchat, but this app version or its WebView can't serve the API (see below). |
| `ERR_NOT_INITIALIZED` | API-only: a friend or NPC Bitmoji call (`getFriendAvatars()`, `getNpcAvatars()`, or any call passing `avatar`) ran before `init()` resolved. Nothing reached the host; await `init()` at startup. Other calls don't need it. |
| `ERR_NO_MATCH` | `multiplayer`: matchmaking found no match in time, or the invite or session you tried to join is gone. |
| `ERR_SERVICE_UNAVAILABLE` | `multiplayer`: the matchmaking or multiplayer service can't be reached right now. |
| `ERR_JOIN_RESTRICTED` | `multiplayer`: this player may not join the session (full, blocked, or not permitted). |
| `ERR_ALREADY_IN_SESSION` | `multiplayer`: a session is already joining or connected; leave it first. |
| `ERR_ABORTED` | `multiplayer`: `pending.abort()` cancelled the join. |
| `ERR_SESSION_ENDED` | `multiplayer`: the session was left or disconnected, so `send()` and the other session calls reject. |
| `ERR_SESSION_TERMINATED` | `multiplayer` disconnect code: Snapchat ended the session. |
| `ERR_NETWORK` | `multiplayer` disconnect code: the connection to Snapchat was lost. |
| `ERR_ACTION_NOT_SUPPORTED` | `multiplayer`: Snapchat doesn't offer that action here. Ask `getActions()` first. |
| `ERR_INVITE_CANCELLED` | `multiplayer`: the player left the invite flow without sending an invite. |
| `ERR_INVITE_PLAYER_LIMIT_EXCEEDED` | `multiplayer`: the requested player range (`min` to `max`) exceeds the limit Snapchat allows for invites. |

## The three environments

| Environment | Transport | Notes |
|---|---|---|
| iOS Snapchat | `webkit.messageHandlers.snapWebLensBridge` (`WKScriptMessageHandlerWithReply` → Promise) | On app versions without the bridge the handler is absent and the API reports **no capabilities**; it does not fall back to the stub. |
| Android Snapchat | `window.snapWebLensBridge` (`WebViewCompat.addWebMessageListener`): fire-and-forget `postMessage` + one shared reply event; the API correlates replies by `requestId` | Needs a WebView with `WEB_MESSAGE_LISTENER`; otherwise **no capabilities**. Lens pages load from `https://wl<hash>.web-lens.snap.local`. |
| **Desktop browser** | **built-in stub with canned data** | Build and debug the whole game in Chrome DevTools or the PlayCanvas Editor. `snapchat.isStub === true`, and it logs a `console.warn` so a stubbed run is never mistaken for a live one. |

**The stub only runs in an ordinary browser.** It is chosen when neither bridge is present *and* the page is not
served from a Lens origin (`weblens:` on iOS, a `web-lens.snap.local` subdomain on Android), so Chrome device
emulation still gets the stub. Inside Snapchat without a bridge, every call rejects `ERR_UNSUPPORTED_HOST` and
`isSupported()` is `false`, so a well-behaved game hides the feature.

**What the stub can and can't tell you.** It rejects bad params with the same `ERR_*` codes a device returns and
echoes submitted scores, so parameter mistakes show up on the desktop. It can't reproduce what depends on the user or
the device: a user without a Bitmoji (so `isDefault` is always `false`), an expired media URL, `ERR_INTERNAL`,
durable storage (it stores in memory), or the limit on `storage` calls in flight, so a save every frame only fails on
a device.
Its 3D avatar is an empty placeholder, so show your default avatar there (see the recipes). It serves `bitmoji` v2
with three fixed friends that wear the same placeholders, and no cooldown, so a user without friends and the
cooldown only show up on a device. It draws any numeric `variant` outside its four as a sticker, so a retired variant
and the sticker limits only show up on a device. Its user starts without Lens+: `getStatus()` resolves
`{ eligible: false }`, and `requestUpgrade()` subscribes them after a fake 500 ms upgrade offer and fires
`onStatusChanged`; it never declines or throttles. Its `haptics` checks params like a device but vibrates
nothing, so how a pattern feels only shows on a device. Test those paths on a device.

iOS and Android serve the same capabilities; what differs is the app version, so check `isSupported()` rather
than the platform.

Both hosts speak the same wire format, so one bundle runs on both:

```
request  {"requestId","uri":"app://<capability>/<action>","params":{...}}
reply    {"requestId","ok":true,"payload":{...}} | {"requestId","ok":false,"error":"ERR_..."}
```

On the wire, capabilities keep their API names except `storage`, which the hosts serve as `games_storage`; the
API translates between the two.

## Development

```bash
npm install
npm run build        # dist/snap-api.js, dist/snap-api.mjs, dist/types/  (esbuild + tsc)
npm test             # builds, then runs tests/transport-selection.js, tests/api-behaviour.js and tests/types.js
npm run build:docs   # TypeDoc → docs/  (open docs/index.html)
npm run build:examples  # copies the engine, the API and the meshopt decoder into the PlayCanvas examples
npm run fetch-avatar    # refreshes the committed default Bitmoji GLB (add `-- --low` for the low-poly one)
npm run typecheck    # tsc --noEmit
npm run lint         # ESLint with @playcanvas/eslint-config (`npx eslint . --fix` applies the fixable rules),
                     # then checks package-lock.json only downloads from registry.npmjs.org
```

Installing through a private npm mirror writes the mirror's URLs into `package-lock.json`, which breaks `npm ci`
for anyone outside that network. Keep using your mirror: run `node scripts/check-lockfile.mjs --fix` before
committing and npm will still route the public URLs through it.

Layout:

```
src/
  index.ts      public singleton, init/isSupported, capability namespaces, global install
  types.ts      every exported interface (this is what TypeDoc renders)
  errors.ts     ERR_* codes and rejection normalisation
  transport.ts  iOS / Android / no-bridge transports and origin-based selection
  stub.ts       desktop stub with native-equivalent validation
  push.ts       host events (snapWebLensPush) behind subscription.onStatusChanged
scripts/build.mjs   esbuild (IIFE + ESM) then tsc declarations; fails if VERSION ≠ package.json
tests/              framework-free node tests that load dist/snap-api.js like a browser would
examples/           one HTML page per capability, runnable against the stub; bitmoji-dance/ and bitmoji-low-poly/ use PlayCanvas
scripts/build-examples.mjs      copies the engine and the API into the PlayCanvas examples
scripts/fetch-default-avatar.mjs  downloads + strips the public default Bitmoji GLB
scripts/check-lockfile.mjs        fails (or --fix rewrites) lockfile URLs outside registry.npmjs.org
```

The tests run anywhere node does: `transport-selection.js` pins which transport each origin gets;
`api-behaviour.js` pins the runtime contract (Android reply correlation across a double include, `onStatusChanged`
delivery, iOS synchronous-throw handling, `init()` degradation, stub fidelity); `types.js` type-checks consumer code against
the built package under each module resolution, so the declarations keep matching what the package exports.
`dist/` isn't committed: `prepare` builds it on `npm install` and `npm ci`, and `prepack` rebuilds it, so a
published tarball always matches its source.

## Publishing

The npm package contains `dist/`, this README and the LICENSE only; examples, scripts, tests and source stay in the repo.
`npm publish` runs from a clean checkout of `main` (a guard refuses otherwise), rebuilds `dist/`, runs the tests,
and publishes publicly under the `@snap` scope on npmjs.org (`publishConfig`).

## License

MIT. See `LICENSE`. The built files in `dist/` carry the notice in a `/*! … */` banner, which bundlers keep by
default, so it survives when a game's bundler builds the API into the game.
