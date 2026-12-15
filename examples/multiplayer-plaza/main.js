// Copyright © 2026 Snap Inc.
// SPDX-License-Identifier: MIT
//
// Bitmoji Plaza, a multiplayer example: copy it to begin a game. Each player walks their own Bitmoji (touch and drag where to go); the
// session host runs the one shared thing, a yellow orb, and decides who reached it first. In order:
//   1. Setup: the URL switches, the PlayCanvas scene.
//   2. Bitmoji: your own 3D Bitmoji and portrait (player-bitmoji.js: every user in the session
//      carries an avatar handle, so every player's own Bitmoji), and the default character (a plain capsule) for anyone whose Bitmoji
//      doesn't come.
//   3. The save: read before joining, written on every change and when the page hides, one write at a time.
//   4. Netcode (HostNet): each player sends their own position as input; the host (the authority) places the orb,
//      awards it, and sends both in meta. A new host carries on from the last meta.
//   5. Input, the bot, drawing, sound, and window.plaza.state() for tests.
//
// Practice: the lens opens as a solo game (you, your Bitmoji, an orb of your own) and the start menu sits on top of it.
// A session replaces practice when it joins; a failed join or a disconnect brings practice back. So there is always
// something to play, and a lens where multiplayer is not offered is still a game.
//
// URL switches: bot=1 (walks to the orb by itself, and skips practice), debug=1 (an overlay, and `[plaza] state {...}` every 5 s),
// nohost=1 (HostNet's no-host fallback), fresh=1 (ignore the save).

// `pc` (PlayCanvas) and `snapchat` (the SDK) are globals: index.html loads playcanvas.min.js and snap-api.js, and
// host-net.js and player-bitmoji.js use window.snapchat too.

// ---- 1. setup -------------------------------------------------------------------------------------------------

const params = new URLSearchParams(location.search);
const BOT = params.get('bot') === '1';
const DEBUG = params.get('debug') === '1';
const FRESH = params.get('fresh') === '1';
const LOCAL = 'practice'; // the connectionId of our own player in practice, before a session gives us one
const HINT = 'Touch and drag to walk. Grab the yellow orbs!';
const PLAZA = 4; // the plaza's half-width, in meters
const SPEED = 3; // walking, m/s
const REACH = 0.9; // how close counts as reaching the orb
const HEIGHT = 1.6; // every Bitmoji is drawn this tall (their models' own sizes vary)

const canvas = document.createElement('canvas');
document.body.prepend(canvas);
const app = new pc.Application(canvas, { graphicsDeviceOptions: { antialias: true } });
app.setCanvasFillMode(pc.FILLMODE_FILL_WINDOW);
app.setCanvasResolution(pc.RESOLUTION_AUTO);
app.graphicsDevice.maxPixelRatio = Math.min(2, devicePixelRatio || 1);
addEventListener('resize', () => app.resizeCanvas());
app.scene.ambientLight = new pc.Color(0.6, 0.62, 0.66);

const camera = new pc.Entity('camera');
// A portrait screen is narrow: set the field of view across it, and look down at about 50°, not from overhead.
camera.addComponent('camera', { clearColor: new pc.Color(0.62, 0.85, 0.96), fov: 70, horizontalFov: true });
camera.setPosition(0, 6.5, 6.5);
camera.lookAt(0, 0, 0.6);
app.root.addChild(camera);
const sun = new pc.Entity('sun');
// Shadows: the map covers only the plaza (14 m reaches its far corner from the camera), at 2048 px, with a soft edge.
// A wider distance or a smaller map gives stair-stepped edges. To drop shadows altogether (a slow phone), set
// castShadows: false here: it also saves the shadow pass.
sun.addComponent('light', { type: 'directional', intensity: 1.4, castShadows: true, shadowDistance: 14, shadowResolution: 2048, shadowType: pc.SHADOW_PCF5_32F, normalOffsetBias: 0.05 });
sun.setEulerAngles(55, 30, 0);
app.root.addChild(sun);

function flat(r, g, b) {
    const m = new pc.StandardMaterial();
    m.diffuse = new pc.Color(r, g, b);
    m.update();
    return m;
}
const ground = new pc.Entity('ground');
ground.addComponent('render', { type: 'plane', material: flat(0.93, 0.87, 0.74), castShadows: false });
ground.setLocalScale(PLAZA * 2, 1, PLAZA * 2);
app.root.addChild(ground);
// The orb to collect. The code calls it `star` (world.star, state().star, the saved `stars`): only the words people read say orb.
const star = new pc.Entity('star');
star.addComponent('render', { type: 'sphere', material: flat(1, 0.84, 0.1) });
star.setLocalScale(0.5, 0.5, 0.5);
star.enabled = false;
app.root.addChild(star);
app.start();

// ---- 2. Bitmoji -----------------------------------------------------------------------------------------------

// The quality of every player's Bitmoji, in one place ('low' | 'medium' | 'high'). 'medium' suits most games, and up to 8
// avatars are drawn at once here. 'high' is for a camera that gets very close to a Bitmoji with only a few on screen;
// the more Bitmoji a game expects at once, the lower to ask ('low' for many). Only a mesh below 'high' is
// meshopt-compressed and needs the decoder below; a texture quality needs nothing. Snapchat before 14.33 ignores both
// and sends the full model, which loads the same.
const BITMOJI_QUALITY = { meshQuality: 'medium', textureQuality: 'medium' };
// The engine imports the decoder when the first compressed model needs it. `npm run build:examples` copies it next to
// this file.
pc.meshoptInitialize({ url: new URL('meshopt_decoder.mjs', location.href).href });

// url → { url, promise of the PlayCanvas container, its asset, how many players use it }. A player's model is dropped
// when its last user leaves (releaseGlb), so a lobby that takes players all day does not keep every Bitmoji it ever saw.
// A load that fails is dropped at once, so the same URL can be tried again.
const containers = new Map();
function glbEntry(url, name = 'avatar.glb') {
    let entry = containers.get(url);
    if (!entry) {
        // A Bitmoji URL is opaque (no file name): give PlayCanvas one, so it knows the format.
        const asset = new pc.Asset(name, 'container', { url, filename: name });
        entry = { url, asset, users: 0, promise: null };
        const created = entry;
        entry.promise = new Promise((resolve, reject) => {
            asset.ready(() => resolve(asset.resource));
            asset.once('error', (e) => {
                if (containers.get(url) === created) containers.delete(url);
                app.assets.remove(asset);
                reject(e);
            });
        });
        containers.set(url, entry);
        app.assets.add(asset);
        app.assets.load(asset);
    }
    return entry;
}
const loadGlb = (url, name) => glbEntry(url, name).promise;
// A player starts using a model (count it before waiting for the load, so a player who leaves meanwhile cannot unload
// what another is about to use); releaseGlb ends it, and the last one out unloads the model. The clips are never held.
function releaseGlb(entry) {
    if (!entry || --entry.users > 0) return;
    if (containers.get(entry.url) === entry) containers.delete(entry.url);
    app.assets.remove(entry.asset);
    entry.asset.unload();
}
const clips = Promise.all([loadGlb('assets/idle.glb', 'idle.glb'), loadGlb('assets/walk.glb', 'walk.glb')]);

// A player's 3D Bitmoji: the player's own (player-bitmoji.js says which to ask for), else the
// default. Load the URL at once: it expires after about 5 minutes.
async function bitmojiFor(user, mine) {
    // The game's default character: standIn(), below.
    if (!snapchat.isSupported('bitmoji')) return { glb: null, source: 'default', hold: null };
    let hold = null;
    try {
        if (mine && !(await snapchat.bitmoji.getAvatarInfo()).hasAvatar) throw new Error('no Bitmoji');
        hold = glbEntry(await PlayerBitmoji.url3D(user, mine, BITMOJI_QUALITY));
        hold.users++; // released when the player leaves (releaseGlb)
        const glb = await hold.promise;
        if (!glb.renders || !glb.renders.length) throw new Error('an empty GLB'); // the SDK's stub serves one
        return { glb, source: 'theirs', hold };
    } catch (e) {
        releaseGlb(hold);
        console.info(`[plaza] ${mine ? 'my' : `${user.connectionId}'s`} Bitmoji: ${e.message || e.code}; the default`);
        return { glb: null, source: 'default', hold: null };
    }
}

// The default character: a plain capsule and head, 1.6 m tall like every drawn Bitmoji, in a color of the player's own. It
// has no skeleton, so it moves without playing the clips. A game that wants a Bitmoji-like default ships its own model in
// assets/ (a lens can't fetch one from the network): load it with loadGlb() in bitmojiFor() and return it as
// { glb, source: 'default' }; the clips play on it if it has the Bitmoji rig.
function standIn(user) {
    let hue = 0;
    for (const ch of user.displayName) hue = (hue * 31 + ch.charCodeAt(0)) % 360;
    const color = new pc.Color().fromString(hslToHex(hue, 0.6, 0.55));
    const body = new pc.Entity('body');
    body.addComponent('render', { type: 'capsule', material: flat(color.r, color.g, color.b), castShadows: true });
    body.setLocalScale(0.6, 0.6, 0.6); // radius 0.3, height 1.2
    body.setLocalPosition(0, 0.6, 0);
    const head = new pc.Entity('head');
    head.addComponent('render', { type: 'sphere', material: flat(color.r, color.g, color.b), castShadows: true });
    head.setLocalScale(0.4, 0.4, 0.4);
    head.setLocalPosition(0, 1.4, 0);
    const root = new pc.Entity('stand-in');
    root.addChild(body);
    root.addChild(head);
    return root;
}
function hslToHex(h, s, l) {
    const a = s * Math.min(l, 1 - l);
    const f = (n) => {
        const k = (n + h / 30) % 12;
        return Math.round(255 * (l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1)))).toString(16).padStart(2, '0');
    };
    return `#${f(0)}${f(8)}${f(4)}`;
}

// A head-and-shoulders portrait for the roster; null if there's none (no Bitmoji).
async function portraitFor(user, mine) {
    if (!snapchat.isSupported('bitmoji')) return null;
    try {
        return (await PlayerBitmoji.image2D(user, mine, { size: 'small' })).url;
    } catch (_) {
        return null;
    }
}

// ---- 3. the save ----------------------------------------------------------------------------------------------

const SAVE_KEY = 'plaza';
const save = { loaded: false, stars: 0, writes: 0, error: '' };
let writing = Promise.resolve();
let dirty = false;

async function loadSave() {
    if (!snapchat.isSupported('storage')) return;
    try {
        const r = await snapchat.storage.get(SAVE_KEY);
        if (r.found && r.value && !FRESH) Object.assign(save, { stars: r.value.stars || 0 });
        save.loaded = true;
    } catch (e) {
        save.error = e.message; // not loaded: never write over what's there
    }
}

// One write in flight; a burst of changes is one or two writes.
function store() {
    if (!save.loaded) return;
    dirty = true;
    writing = writing.then(async () => {
        if (!dirty) return;
        dirty = false;
        try {
            await snapchat.storage.set(SAVE_KEY, { stars: save.stars });
            save.writes++;
        } catch (e) {
            save.error = e.message;
            // Written again with the next change: nothing changed it in between that this would lose.
            dirty = true;
        }
    });
}
document.addEventListener('visibilitychange', () => document.hidden && store());
addEventListener('pagehide', store);

// ---- 4. netcode -----------------------------------------------------------------------------------------------

const me = { x: (Math.random() - 0.5) * 4, z: (Math.random() - 0.5) * 4, h: 0, tx: null, tz: null, moving: false };
// The shared world, as the authority says: the orb and who has how many (by connectionId).
let world = { star: null, scores: {} };
const remote = HostNet.interpolator({ delayMs: 150, keys: ['x', 'z'], angles: ['h'] });
const players = new Map(); // connectionId → { user, entity, model, tag, source, portrait, clip, lastAt }
let smooth = null; // our own player between ticks: net.smoother(), once net exists

function placeStar() {
    world.star = { id: (world.star ? world.star.id : 0) + 1, x: (Math.random() - 0.5) * (PLAZA * 2 - 2), z: (Math.random() - 0.5) * (PLAZA * 2 - 2) };
}
// The scoring rule, for the session's authority and for practice alike: a player within REACH of the orb gets it.
const reaches = p => Math.hypot(p.x - world.star.x, p.z - world.star.z) < REACH;
// Our own player's walk, one step: both modes use it (the session on HostNet's tick, practice on every frame).
function walk(dt) {
    me.moving = me.tx !== null && Math.hypot(me.tx - me.x, me.tz - me.z) > 0.05;
    if (me.moving) {
        const d = Math.hypot(me.tx - me.x, me.tz - me.z), step = Math.min(d, SPEED * dt);
        me.h = Math.atan2(me.tx - me.x, me.tz - me.z);
        me.x += ((me.tx - me.x) / d) * step;
        me.z += ((me.tz - me.z) / d) * step;
    }
}
const isMine = conn => conn === LOCAL || conn === net.me();

// ---- practice: a solo game under the start menu -------------------------------------------------------------------
// No session, so no host: our own player and an orb of our own, scored by the same rule and counted into the save.
// The Bitmoji comes the way our own always does (mine = true asks for the local player's, no session user needed).
// A bot never practices.
let practice = false;
function startPractice() {
    if (practice || BOT) return;
    practice = true;
    world = { star: null, scores: {} };
    placeStar();
    addPlayer({ connectionId: LOCAL, displayName: 'You' });
}
function endPractice() {
    if (!practice) return;
    practice = false;
    removePlayer(LOCAL);
    world = { star: null, scores: {} }; // the session's orb and scores arrive in its meta
}
function practiceTick(dt) {
    walk(dt);
    if (world.star && reaches(me)) {
        world.scores[LOCAL] = (world.scores[LOCAL] || 0) + 1;
        placeStar();
        save.stars++;
        chime();
        store();
        renderRoster();
    }
}

// The start buttons, in the order HostNet offers them, and the line shown when it asks again.
const ACTION_LABELS = { resume: 'Rejoin game', findPublicMatch: 'Play online', inviteFriends: 'Invite friends' };
function whyText({ action, code }) {
    if (!action) return 'You were disconnected';
    if (code === 'ERR_INVITE_CANCELLED' || code === 'ERR_ABORTED') return 'Cancelled';
    if (action === 'joinInvitation') return 'That invite is full or gone';
    if (action === 'resume') return 'That game has ended';
    if (code === 'ERR_NO_MATCH') return 'No match found';
    return 'Could not join';
}

let lastFailure = ''; // the code of the last failed join, for the line shown when nothing is left to offer
const net = HostNet.create({
    tickHz: 30,
    inputHz: 12,
    retryJoinMs: BOT ? 1000 : 0,
    tickerUrl: './ticker.js',
    logTag: 'plaza',
    ignoreHost: params.get('nohost') === '1',
    // Always pass matchmaking: HostNet joins an invite or a session to return to if there is one, and otherwise
    // searches with findPublicMatch from it (every multiplayer lens must support that). The plaza has no rounds, so
    // its open lobby takes players any time (a game with rounds closes it while one runs: HostNet's lobbyOpen option).
    matchmaking: { minPlayers: 1, maxPlayers: 8, targetPlayers: 8 },
    // How to start, from what getActions() lists (see HostNet's "Joining"): a tapped invite joins by itself, and with
    // no invite to join, inviteFriends starts by itself (Snapchat opens its invite flow). Otherwise there is one
    // button per offered action, even when only one is offered, and the same buttons come back after a failure or a
    // disconnect, over practice (below). To join a match at once instead of showing the Play online button, resolve with it here when it is
    // offered (`if (offered.includes('findPublicMatch') && !why) return resolve('findPublicMatch');`) before the buttons.
    // A bot never asks.
    invite: { minPlayers: 1, maxPlayers: 8 },
    chooseAction: BOT ? undefined : (offered, why) => new Promise((resolve) => {
        const offer = document.getElementById('offer');
        offer.replaceChildren(...offered.map((action) => {
            const button = document.createElement('button');
            button.textContent = ACTION_LABELS[action];
            button.onclick = () => {
                offer.hidden = true; document.getElementById('why').textContent = ''; document.getElementById('hint').textContent = 'Joining…'; resolve(action);
            };
            return button;
        }));
        document.getElementById('why').textContent = why ? whyText(why) : '';
        document.getElementById('hint').textContent = HINT;
        offer.hidden = false;
    }),
    // Our own position is our input: every client gets every player's.
    getInput: () => ({ x: +me.x.toFixed(2), z: +me.z.toFixed(2), h: +me.h.toFixed(2), m: me.moving ? 1 : 0, at: Math.round(performance.now()) }),
    onAuthorityTick() {
        if (!world.star) placeStar();
        // A score is kept only for a player who is here: a connection that left takes its entry with it.
        let pruned = false;
        for (const conn of Object.keys(world.scores)) {
            if (!players.has(conn)) {
                delete world.scores[conn];
                pruned = true;
            }
        }
        if (pruned) net.markMetaDirty();
        const at = [[net.me(), me], ...[...net.inputs].filter(([c]) => players.has(c))];
        const winner = at.find(([, p]) => reaches(p));
        if (winner) {
            world.scores[winner[0]] = (world.scores[winner[0]] || 0) + 1;
            placeStar();
            net.markMetaDirty();
            onScores();
        }
    },
    // Every client, every tick (on a worker's clock, so a hidden page keeps time): our own player walks here.
    onTick(dt) {
        botThink();
        walk(dt);
        smooth.track('me', me);
    },
    metaExtra: () => world,
    onMeta(body) {
        world = { star: body.star, scores: body.scores || {} };
        onScores(); // anyone's may have changed: the roster shows them all
    },
    encodeSnapshot: () => null, // everything shared is in meta
    onJoining() {
        document.getElementById('hint').textContent = 'Joining…';
    },
    // The start is under way (a search, an invite, a resume). Snapchat shows no cancel of its own, so the game offers one.
    onPending() {
        document.getElementById('cancelRow').hidden = false;
    },
    // Nothing is left to offer (getActions() lists nothing usable): practice is the whole game, with no menu. If a join
    // had just failed, say why: that was an invite (the only start that is not asked first), and a gone invite is no
    // longer listed, so the menu has nothing to show and chooseAction is not asked again.
    onJoinFailed(e) {
        const code = (e && e.message) || '';
        document.getElementById('cancelRow').hidden = true;
        // "Joining…" must not stay on screen when nothing asks again (getActions() itself can fail).
        document.getElementById('hint').textContent = HINT;
        if (code !== 'ERR_ACTION_NOT_SUPPORTED') {
            lastFailure = code;
            return;
        }
        document.getElementById('why').textContent = lastFailure ? whyText({ action: 'joinInvitation', code: lastFailure }) : '';
        document.getElementById('hint').textContent = HINT;
    },
    onJoined(session) {
        lastFailure = '';
        document.getElementById('cancelRow').hidden = true;
        document.getElementById('why').textContent = '';
        document.getElementById('hint').textContent = HINT;
        endPractice(); // the session's players and orb replace ours
        clearSession(); // nothing from an earlier session stays, whether it ended by a disconnect or net.leave()
        mineSeen = 0; // this session's scores start from nothing
        for (const u of session.users) addPlayer(u);
    },
    onPresence({ joined, left }) {
        for (const u of joined) addPlayer(u);
        for (const u of left) removePlayer(u.connectionId);
    },
    // HostNet asks how to start again (above). A bot never asks: retryJoinMs makes it join again by itself.
    onDisconnected: () => {
        if (BOT) document.getElementById('hint').textContent = 'Disconnected: joining again'; // a player sees it above the menu
        // The session's players and orb go; practice comes back under the menu HostNet asks for next.
        clearSession();
        startPractice();
    }
});

smooth = net.smoother({ angles: ['h'], snapDist: 3 });

let mineSeen = 0; // stars of ours already counted into the save
function onScores() {
    const mine = world.scores[net.me()] || 0;
    if (mine > mineSeen) {
        save.stars += mine - mineSeen;
        mineSeen = mine;
        chime();
        store();
    }
    renderRoster();
}

async function addPlayer(user) {
    if (players.has(user.connectionId)) return;
    const mine = isMine(user.connectionId);
    const p = { user, entity: new pc.Entity(user.displayName), model: null, tag: document.createElement('div'), source: 'loading', portrait: null, clip: '' };
    p.tag.className = 'tag';
    p.tag.textContent = user.connectionId === LOCAL ? user.displayName : mine ? `${user.displayName} (you)` : user.displayName;
    document.getElementById('tags').append(p.tag);
    app.root.addChild(p.entity);
    players.set(user.connectionId, p);
    renderRoster();
    portraitFor(user, mine).then((url) => {
        p.portrait = url;
        renderRoster();
    });
    const [{ glb, source, hold }, [idle, walk]] = await Promise.all([bitmojiFor(user, mine), clips]);
    if (players.get(user.connectionId) !== p) { // left while it loaded
        releaseGlb(hold);
        return;
    }
    p.glbHold = hold;
    if (glb) {
        p.model = glb.instantiateRenderEntity({ castShadows: true });
        fit(p.model);
        p.model.addComponent('anim', { activate: true });
        // Snap's clips are authored on the Bitmoji rig, so they play on anyone's Bitmoji.
        p.model.anim.assignAnimation('idle', idle.animations[0].resource);
        p.model.anim.assignAnimation('walk', walk.animations[0].resource);
    } else {
        p.model = standIn(user);
    }
    p.entity.addChild(p.model);
    p.source = source;
}

// Scales a model to HEIGHT, standing on the ground at its holder's origin.
function fit(model) {
    const box = new pc.BoundingBox(), part = new pc.BoundingBox();
    let first = true;
    for (const r of model.findComponents('render')) {
        for (const mi of r.meshInstances) {
            part.setFromTransformedAabb(mi.mesh.aabb, mi.node.getWorldTransform());
            if (first) box.copy(part);
            else box.add(part);
            first = false;
        }
    }
    const k = HEIGHT / (box.halfExtents.y * 2 || 1);
    model.setLocalScale(k, k, k);
    model.setLocalPosition(-box.center.x * k, -(box.center.y - box.halfExtents.y) * k, -box.center.z * k);
}

// The session's players and orb. net.leave() fires no onDisconnected, so onJoined calls this too.
function clearSession() {
    for (const conn of [...players.keys()]) removePlayer(conn);
    world = { star: null, scores: {} };
    // Positions of the session that ended must not carry into the next one.
    remote.clear();
    if (smooth) smooth.clear();
}

function removePlayer(conn) {
    const p = players.get(conn);
    if (!p) return;
    p.entity.destroy();
    releaseGlb(p.glbHold);
    p.tag.remove();
    players.delete(conn);
    renderRoster();
}

function renderRoster() {
    const el = document.getElementById('roster');
    el.replaceChildren(...[...players].map(([conn, p]) => {
        const who = document.createElement('div');
        who.className = isMine(conn) ? 'who me' : 'who';
        const pic = document.createElement(p.portrait ? 'img' : 'i');
        if (p.portrait) pic.src = p.portrait;
        who.append(pic, `${p.user.displayName} 🟡${world.scores[conn] || 0}`);
        return who;
    }));
}

// ---- 5. input, the bot, drawing, sound, state ---------------------------------------------------------------------

// Touch the ground to walk there, and keep the finger down to keep steering: the ray through the touch, where it
// meets y = 0, sets the target on the first touch and again on every move while the finger (or button) is down.
function aim(e) {
    const near = camera.camera.screenToWorld(e.clientX, e.clientY, camera.camera.nearClip);
    const far = camera.camera.screenToWorld(e.clientX, e.clientY, camera.camera.farClip);
    if (!(far.y < near.y)) return; // a touch at or above the horizon never meets the ground
    const k = near.y / (near.y - far.y);
    me.tx = Math.max(-PLAZA, Math.min(PLAZA, near.x + (far.x - near.x) * k));
    me.tz = Math.max(-PLAZA, Math.min(PLAZA, near.z + (far.z - near.z) * k));
}
canvas.addEventListener('pointerdown', aim);
canvas.addEventListener('pointermove', (e) => {
    if (e.buttons) aim(e); // a touch counts as the primary button while it is down
});

// The bot only sets what a tap does: where to walk. It heads for the orb, noticing a new one after a moment.
let botSeen = null;
function botThink() {
    if (!BOT || !world.star) return;
    if (!botSeen || botSeen.id !== world.star.id) botSeen = { id: world.star.id, at: performance.now() };
    if (performance.now() - botSeen.at > 500) Object.assign(me, { tx: world.star.x, tz: world.star.z });
}

function play(p, clip) {
    if (p.clip === clip || !p.model || !p.model.anim) return;
    p.clip = clip;
    p.model.anim.baseLayer.transition(clip, 0.15);
}

const head = new pc.Vec3(), onScreen = new pc.Vec3();
// Drawing, every frame. Never straight from tick state: our own player between its last two ticks (the smoother),
// the others from a buffer of their inputs some time back (the interpolator).
app.on('update', (dt) => {
    if (practice) practiceTick(dt);
    // Each new input once, stamped with the sender's own clock (arrival times bunch up).
    for (const [conn, body] of net.inputs) {
        const p = players.get(conn);
        if (p && p.lastAt !== body.at) {
            p.lastAt = body.at;
            remote.add(conn, body, body.at, conn);
        }
    }
    for (const [conn, p] of players) {
        const mine = isMine(conn);
        const s = mine ? (practice ? me : smooth.get('me', me)) : remote.get(conn, null);
        p.entity.enabled = !!s; // until their first input, we don't know where they are
        if (!s) {
            p.tag.style.display = 'none';
            continue;
        }
        p.tag.style.display = '';
        p.entity.setPosition(s.x, 0, s.z);
        p.entity.setEulerAngles(0, (s.h * 180) / Math.PI, 0);
        play(p, (mine ? me.moving : (net.inputs.get(conn) || {}).m) ? 'walk' : 'idle');
        // The name tag, after the camera: above the head, in screen space.
        camera.camera.worldToScreen(head.set(s.x, HEIGHT + 0.25, s.z), onScreen);
        p.tag.style.left = `${onScreen.x}px`;
        p.tag.style.top = `${onScreen.y}px`;
    }
    star.enabled = !!world.star;
    if (world.star) {
        star.setPosition(world.star.x, 0.5 + 0.15 * Math.sin(performance.now() / 300), world.star.z);
    }
});

// Sound: a page can't play until it's been touched, so the context resumes on the first tap.
let audio = null;
addEventListener('pointerdown', () => {
    audio = audio || new AudioContext();
    if (audio.state === 'suspended') audio.resume();
}, { capture: true });
// In the background the sound stops; the game itself keeps running, because the host's simulation is everyone's.
document.addEventListener('visibilitychange', () => {
    if (!audio) return;
    if (document.hidden) audio.suspend();
    else audio.resume();
});
function chime() {
    if (!audio) return;
    const o = audio.createOscillator(), g = audio.createGain();
    o.frequency.setValueAtTime(880, audio.currentTime);
    o.frequency.exponentialRampToValueAtTime(1760, audio.currentTime + 0.15);
    g.gain.setValueAtTime(0.2, audio.currentTime);
    g.gain.exponentialRampToValueAtTime(0.001, audio.currentTime + 0.3);
    o.connect(g).connect(audio.destination);
    o.start();
    o.stop(audio.currentTime + 0.3);
}

document.getElementById('cancel').onclick = () => net.cancel();

// What a test reads: one counter per thing that can happen.
window.plaza = {
    state: () => ({
        practice, // the solo game under the menu: no session yet
        inSession: !!net.session,
        me: net.me(),
        amAuthority: net.amAuthority,
        host: net.session && net.session.host ? net.session.host.connectionId : null,
        players: players.size,
        // Each player's Bitmoji: 'theirs', 'default' (it didn't come: the capsule), or 'loading'; and whether a portrait came.
        bitmoji: Object.fromEntries([...players].map(([c, p]) => [c, { model: p.source, portrait: !!p.portrait }])),
        // Our own player: where it is and where it is walking to (null until the first touch).
        position: { x: +me.x.toFixed(2), z: +me.z.toFixed(2), tx: me.tx === null ? null : +me.tx.toFixed(2), tz: me.tz === null ? null : +me.tz.toFixed(2) },
        star: world.star,
        scores: world.scores,
        save: { ...save }
    })
};
if (DEBUG) {
    const el = document.getElementById('debug');
    el.hidden = false;
    setInterval(() => {
        el.textContent = JSON.stringify(window.plaza.state(), null, 1);
    }, 500);
    setInterval(() => console.info(`[plaza] state ${JSON.stringify(window.plaza.state())}`), 5000);
}

// Start: the save before joining (a write before the read answers would replace it), then the session.
(async () => {
    await snapchat.init();
    await loadSave();
    // Practice first, so the player is in the plaza at once; the menu (or a join) comes over it.
    startPractice();
    document.getElementById('hint').textContent = HINT;
    if (snapchat.isSupported('multiplayer')) net.start();
})();
