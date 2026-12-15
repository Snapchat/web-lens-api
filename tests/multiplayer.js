// Copyright © 2026 Snap Inc. All rights reserved.
//
// Pins the public multiplayer API (the entry helpers → PendingSession → Session) and its wire contract,
// documented at the top of src/multiplayer.ts.
//
//   npm test

'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'dist', 'snap-api.js'), 'utf8');

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
    });
    return { promise, resolve, reject };
}

// Lets settled promises run and the SDK's setTimeout(0) replay of held pushes fire.
function flush() {
    return new Promise((resolve) => {
        setTimeout(resolve, 1);
    });
}

// Objects the SDK creates live in the vm realm, whose prototypes fail strict deep equality here.
function plain(value) {
    return JSON.parse(JSON.stringify(value));
}

// Deep equality across realms: compares the JSON form of the SDK's value.
function same(actual, expected) {
    assert.deepEqual(plain(actual), expected);
}

const user = (id, joinServerTimeMs = 1000) => ({ userId: `u-${id}`, connectionId: `c-${id}`, displayName: id, joinServerTimeMs });

const joinReply = (sessionId = 's1', extra = {}) => ({
    sessionId, localUser: user('me'), users: [user('me'), user('ana', 900)], clockSkewMs: 250, ...extra
});

// An iOS host. `routes` maps an action under app://multiplayer/ to a reply, a function of params, or an ERR_* string.
function load({ routes = {}, bridge = true, protocol = 'weblens:' } = {}) {
    const pushListeners = [];
    const requests = [];
    const window = {
        location: { protocol, hostname: 'lens' },
        console: { info() {}, warn() {}, error() {} },
        setTimeout,
        clearTimeout,
        addEventListener(type, listener) {
            if (type === 'snapWebLensPush') pushListeners.push(listener);
        }
    };
    if (bridge) {
        window.webkit = { messageHandlers: { snapWebLensBridge: { postMessage(message) {
            requests.push(message);
            if (message.uri === 'app://sdk/getCapabilities') return Promise.resolve({ capabilities: { multiplayer: 1 }, push: true });
            const reply = routes[message.uri.replace('app://multiplayer/', '')];
            if (reply === undefined) return Promise.resolve({});
            const value = typeof reply === 'function' ? reply(message.params) : reply;
            return typeof value === 'string' ? Promise.reject(new Error(value)) : Promise.resolve(value);
        } } } };
    }
    window.window = window;
    vm.runInNewContext(source, window);
    return {
        sdk: window.snapchat,
        requests,
        sent: action => requests.filter(r => r.uri === `app://multiplayer/${action}`).map(r => plain(r.params)),
        push(event, payload) {
            assert.equal(pushListeners.length, 1, 'SDK should register one shared push listener');
            pushListeners[0]({ data: { capability: 'multiplayer', event, json: JSON.stringify(payload) } });
        }
    };
}

const FIND = { min: 2, target: 8 };

async function rejectsWith(promise, code) {
    await assert.rejects(promise, error => error.message === code);
}

async function joined(options) {
    const host = load({ routes: { createSession: joinReply() }, ...options });
    const session = await host.sdk.multiplayer.findPublicMatch(FIND).session;
    // Pushes queue until the held-push replay has run.
    await flush();
    return { ...host, session };
}

const tests = [];
function test(name, fn) {
    tests.push([name, fn]);
}

test('errors expose the multiplayer codes', () => {
    const { sdk } = load();
    assert.equal(sdk.errors.ABORTED, 'ERR_ABORTED');
    assert.equal(sdk.errors.NO_MATCH, 'ERR_NO_MATCH');
    assert.equal(sdk.errors.SESSION_ENDED, 'ERR_SESSION_ENDED');
    assert.equal(sdk.errors.UNSUPPORTED_HOST, 'ERR_UNSUPPORTED_HOST');
    assert.equal(sdk.errors.ACTION_NOT_SUPPORTED, 'ERR_ACTION_NOT_SUPPORTED');
    assert.equal(sdk.errors.INVITE_CANCELLED, 'ERR_INVITE_CANCELLED');
    assert.equal(sdk.errors.INVITE_PLAYER_LIMIT_EXCEEDED, 'ERR_INVITE_PLAYER_LIMIT_EXCEEDED');
    assert.ok(Object.isFrozen(sdk.errors));
});

test('findPublicMatch returns synchronously and sends matchmaking with its requestId and action', async () => {
    const host = load({ routes: { createSession: joinReply() } });
    const pending = host.sdk.multiplayer.findPublicMatch({ min: 2, target: 4 });
    assert.equal(typeof pending.abort, 'function');
    assert.equal(typeof pending.session.then, 'function');
    await pending.session;
    const [params] = host.sent('createSession');
    assert.match(params.requestId, /^mp-/);
    assert.equal(params.action, 'findPublicMatch');
    same(params.matchmaking, { minPlayers: 2, maxPlayers: 4, targetPlayers: 4 });
});

test('createSession is not part of the public API', () => {
    const { multiplayer } = load().sdk;
    assert.equal('createSession' in multiplayer, false);
    same(Object.keys(multiplayer).sort(), ['findPublicMatch', 'getActions', 'inviteFriends', 'joinInvitation', 'resume']);
});
test('invalid player counts reject ERR_INVALID_PARAMS before reaching native', async () => {
    const host = load({ routes: { createSession: joinReply() } });
    const bad = [
        undefined, null, 'x', [],
        {},
        { min: 0, target: 2 },
        { min: 1, target: 1 },
        { min: 3, target: 2 },
        { min: 2, target: 65 },
        { min: 2.5, target: 4 },
        { min: 2, target: 4, max: 3 },
        { min: 2, target: 4, max: 65 },
        { min: '2', target: 4 },
        { min: 2 }
    ];
    for (const options of bad) await rejectsWith(host.sdk.multiplayer.findPublicMatch(options).session, 'ERR_INVALID_PARAMS');
    same(host.sent('createSession'), []);
    await host.sdk.multiplayer.findPublicMatch({ min: 1, target: 64 }).session;
});
test('native join failures reject pending.session with their code', async () => {
    for (const code of ['ERR_NO_MATCH', 'ERR_SERVICE_UNAVAILABLE', 'ERR_JOIN_RESTRICTED', 'ERR_INTERNAL']) {
        const host = load({ routes: { createSession: code } });
        await rejectsWith(host.sdk.multiplayer.findPublicMatch(FIND).session, code);
        // A failed join frees the slot for the next one.
        await rejectsWith(host.sdk.multiplayer.findPublicMatch(FIND).session, code);
    }
});

test('hosts without the capability or bridge reject with their usual codes', async () => {
    const host = load({ routes: { createSession: 'ERR_UNKNOWN_CAPABILITY' } });
    await rejectsWith(host.sdk.multiplayer.findPublicMatch(FIND).session, 'ERR_UNKNOWN_CAPABILITY');
    await rejectsWith(load({ bridge: false }).sdk.multiplayer.findPublicMatch(FIND).session, 'ERR_UNSUPPORTED_HOST');
});

test('a second createSession while joining or connected rejects ERR_ALREADY_IN_SESSION', async () => {
    const reply = deferred();
    const host = load({ routes: { createSession: () => reply.promise } });
    const first = host.sdk.multiplayer.findPublicMatch(FIND);
    await rejectsWith(host.sdk.multiplayer.findPublicMatch(FIND).session, 'ERR_ALREADY_IN_SESSION');
    reply.resolve(joinReply());
    const session = await first.session;
    await rejectsWith(host.sdk.multiplayer.findPublicMatch(FIND).session, 'ERR_ALREADY_IN_SESSION');
    await session.leave();
    assert.equal(host.sent('createSession').length, 1);
});

test('abort rejects ERR_ABORTED at once, tells native, and frees the slot', async () => {
    const reply = deferred();
    const host = load({ routes: { createSession: () => reply.promise } });
    const pending = host.sdk.multiplayer.findPublicMatch(FIND);
    pending.abort();
    pending.abort();
    await rejectsWith(pending.session, 'ERR_ABORTED');
    const { requestId } = host.sent('createSession')[0];
    same(host.sent('abort'), [{ requestId }]);
    // Native's own ERR_ABORTED reply for that join changes nothing.
    reply.reject(new Error('ERR_ABORTED'));
    await flush();
    assert.equal(host.sent('createSession').length, 1);
});

test('a join that wins the race with abort is left, not orphaned', async () => {
    const reply = deferred();
    const host = load({ routes: { createSession: () => reply.promise } });
    const pending = host.sdk.multiplayer.findPublicMatch(FIND);
    pending.abort();
    reply.resolve(joinReply('late'));
    await rejectsWith(pending.session, 'ERR_ABORTED');
    await flush();
    same(host.sent('leave'), [{ sessionId: 'late' }]);
});

test('abort is a no-op once the session resolved', async () => {
    const host = load({ routes: { createSession: joinReply() } });
    const pending = host.sdk.multiplayer.findPublicMatch(FIND);
    const session = await pending.session;
    pending.abort();
    same(host.sent('abort'), []);
    await session.send('still here');
});

test('session exposes frozen users, the local user and server time', async () => {
    const { session } = await joined();
    same(plain(session.localUser), user('me'));
    assert.ok(Object.isFrozen(session.localUser));
    assert.ok(Object.isFrozen(session.users));
    same(plain(session.users).map(u => u.connectionId).sort(), ['c-ana', 'c-me']);
    assert.ok(session.users.includes(session.localUser));
    const before = Date.now();
    const server = session.getServerTimestampMs();
    assert.ok(server >= before - 250 && server <= Date.now() - 250);
});

test('session users carry the host-issued avatar handle, and only when the host sent one', async () => {
    const reply = joinReply('s1', { localUser: { ...user('me'), avatar: 'h-me' }, users: [{ ...user('me'), avatar: 'h-me' }, user('ana', 900)] });
    const { session } = await joined({ routes: { createSession: reply } });
    assert.strictEqual(session.localUser.avatar, 'h-me');
    const ana = session.users.find(u => u.userId === 'u-ana');
    assert.ok(!('avatar' in ana), 'no handle from the host, no avatar field');
    assert.ok(Object.isFrozen(session.localUser));
});

test('a player is a Bitmoji target: its roster handle reaches the host as avatar, at any bitmoji version', async () => {
    const withHandle = id => ({ ...user(id), avatar: `h-${id}` });
    const host = load({ routes: {
        createSession: joinReply('s1', { localUser: withHandle('me'), users: [withHandle('me'), withHandle('ana')] }),
        'app://bitmoji/get3DAvatar': { url: '/__snap/media/p.glb' },
        'app://bitmoji/get2DAvatar': { url: '/__snap/media/p.png' },
        'app://bitmoji/getAvatarInfo': { hasAvatar: true }
    } });
    await host.sdk.init();
    const session = await host.sdk.multiplayer.findPublicMatch(FIND).session;
    await flush();
    const ana = session.users.find(u => u.userId === 'u-ana');
    same(await host.sdk.bitmoji.get3DAvatar(ana), { url: '/__snap/media/p.glb', isDefault: false });
    await host.sdk.bitmoji.get2DAvatar({ ...ana, size: 'medium', variant: '10226807' });
    await host.sdk.bitmoji.getAvatarInfo(session.localUser);
    await rejectsWith(host.sdk.bitmoji.get2DAvatar({ ...ana, size: 'normal' }), 'ERR_INVALID_PARAMS');
    host.push('presence', { sessionId: 's1', joined: [withHandle('bo')], left: [] });
    const bo = session.users.find(u => u.userId === 'u-bo');
    await host.sdk.bitmoji.get3DAvatar(bo);
    const bitmoji = host.requests.filter(r => r.uri.startsWith('app://bitmoji/')).map(r => ({ uri: r.uri, params: plain(r.params) }));
    same(bitmoji, [
        { uri: 'app://bitmoji/get3DAvatar', params: { avatar: 'h-ana' } },
        { uri: 'app://bitmoji/get2DAvatar', params: { avatar: 'h-ana', variant: '10226807', size: 'normal' } },
        { uri: 'app://bitmoji/getAvatarInfo', params: { avatar: 'h-me' } },
        { uri: 'app://bitmoji/get3DAvatar', params: { avatar: 'h-bo' } }
    ]);
});

test('roster handles stop being trusted once their session ends', async () => {
    const withHandle = id => ({ ...user(id), avatar: `h-${id}` });
    const host = load({ routes: {
        createSession: joinReply('s1', { localUser: withHandle('me'), users: [withHandle('me'), withHandle('ana')] }),
        'app://bitmoji/get3DAvatar': { url: '/__snap/media/p.glb' }
    } });
    await host.sdk.init();
    const session = await host.sdk.multiplayer.findPublicMatch(FIND).session;
    await flush();
    const ana = session.users.find(u => u.userId === 'u-ana');
    await host.sdk.bitmoji.get3DAvatar(ana);
    await session.leave();
    await rejectsWith(host.sdk.bitmoji.get3DAvatar(ana), 'ERR_INVALID_PARAMS');
});

test('send validates payloads and resolves with nothing once native accepts', async () => {
    const { session, sent } = await joined();
    assert.equal(await session.send('hi'), undefined);
    same(sent('send'), [{ sessionId: 's1', payload: 'hi' }]);
    await rejectsWith(session.send({ a: 1 }), 'ERR_INVALID_PARAMS');
    await rejectsWith(session.send('x'.repeat(96 * 1024 + 1)), 'ERR_INVALID_PARAMS');
    // Multi-byte characters count as their UTF-8 length.
    await rejectsWith(session.send('é'.repeat(48 * 1024 + 1)), 'ERR_INVALID_PARAMS');
    await session.send('x'.repeat(96 * 1024));
    assert.equal(sent('send').length, 2);
});

test('send measures a string with a lone surrogate without throwing, as 3 UTF-8 bytes', async () => {
    const { session, sent } = await joined();
    // The test realm has no TextEncoder, so this is the hand-counted path.
    await session.send('\uD800');
    await session.send('😀'.repeat(24 * 1024)); // a valid pair is 4 bytes: exactly the limit
    await rejectsWith(session.send('😀'.repeat(24 * 1024 + 1)), 'ERR_INVALID_PARAMS');
    await session.send('\uD800'.repeat(32 * 1024)); // 3 bytes each: exactly the limit
    await rejectsWith(session.send('\uD800'.repeat(32 * 1024 + 1)), 'ERR_INVALID_PARAMS');
    await rejectsWith(session.send('\uDC00x'.repeat(32 * 1024)), 'ERR_INVALID_PARAMS'); // 4 bytes per pair of units
    assert.equal(sent('send').length, 3);
});

test('send with a Uint8Array sends base64 with binary, under the same 96 KiB cap', async () => {
    const { session, sent } = await joined();
    const all = Uint8Array.from({ length: 256 }, (_, i) => i);
    const cases = [all, all.subarray(0, 1), all.subarray(0, 2), new Uint8Array(0)];
    for (const bytes of cases) await session.send(bytes);
    same(sent('send').map(p => [p.payload, p.binary]), cases.map(b => [Buffer.from(b).toString('base64'), true]));
    await session.send(new Uint8Array(96 * 1024));
    await rejectsWith(session.send(new Uint8Array(96 * 1024 + 1)), 'ERR_INVALID_PARAMS');
    // Only a Uint8Array: not its buffer or an array. A string stays text, even if it looks like base64.
    await rejectsWith(session.send(all.buffer), 'ERR_INVALID_PARAMS');
    await rejectsWith(session.send([1, 2]), 'ERR_INVALID_PARAMS');
    await session.send('AAE=');
    same(sent('send').slice(-1), [{ sessionId: 's1', payload: 'AAE=' }]);
    assert.equal(sent('send').length, 6);
    // One send for both kinds: there is no sendBytes.
    assert.equal(session.sendBytes, undefined);
    await session.leave();
    await rejectsWith(session.send(all), 'ERR_SESSION_ENDED');
});

test('binary messages arrive as Uint8Array; text ones say binary: false; bad base64 is dropped', async () => {
    const host = await joined();
    const got = [];
    host.session.onMessages(batch => got.push(...batch));
    const bytes = Buffer.from(Uint8Array.from({ length: 300 }, (_, i) => (i * 7) % 256));
    const messages = [
        { sender: user('ana'), payload: bytes.toString('base64'), sentServerTimeMs: 1, binary: true },
        { sender: user('ana'), payload: 'not base64!', sentServerTimeMs: 2, binary: true },
        { sender: user('ana'), payload: 'hi', sentServerTimeMs: 3, binary: false },
        { sender: user('ana'), payload: 'old host', sentServerTimeMs: 4 }
    ];
    host.push('messages', { sessionId: 's1', messages });
    assert.equal(got.length, 3);
    assert.equal(got[0].binary, true);
    assert.equal(Object.prototype.toString.call(got[0].payload), '[object Uint8Array]');
    assert.ok(Buffer.from(got[0].payload).equals(bytes));
    same(got.slice(1).map(m => [m.binary, m.payload]), [[false, 'hi'], [false, 'old host']]);
});

const hostOf = (u, sinceServerTimeMs = 100) => ({ user: u, sinceServerTimeMs });

test('host comes from the join reply as the roster user, or is null when native names none', async () => {
    const withHost = load({ routes: { createSession: joinReply('s1', { host: hostOf(user('ana', 900), 123) }) } });
    const session = await withHost.sdk.multiplayer.findPublicMatch(FIND).session;
    assert.equal(session.host, session.users.find(u => u.connectionId === 'c-ana'));
    assert.equal(session.isHost, false);
    // The host-since time stays on the wire; the SDK doesn't expose it.
    assert.equal(session.hostSinceServerTimeMs, undefined);
    const { session: bare } = await joined();
    assert.equal(bare.host, null);
    assert.equal(bare.isHost, false);
});

test('host pushes update host and fire onHostChanged once per move, as native orders them', async () => {
    const host = await joined();
    const { session } = host;
    const events = [];
    const off = session.onHostChanged(e => events.push([e.host && e.host.connectionId, e.previous && e.previous.connectionId, session.host === e.host]));
    const keys = [];
    session.onHostChanged(e => keys.push(Object.keys(e).join()));
    host.push('host', { sessionId: 's1', host: hostOf(user('ana', 900), 10) });
    host.push('host', { sessionId: 's1', host: hostOf(user('ana', 900), 11) }); // a repeat is not a move
    host.push('host', { sessionId: 's1', host: hostOf(user('me'), 20) });
    host.push('host', { sessionId: 's1', host: { user: { displayName: 'no id' }, sinceServerTimeMs: 30 } }); // malformed
    host.push('host', { sessionId: 's1', host: user('ana') }); // not native's shape: ignored
    host.push('host', { sessionId: 'other', host: hostOf(user('ana'), 40) });
    same(events, [['c-ana', null, true], ['c-me', 'c-ana', true]]);
    same(keys, ['host,previous', 'host,previous']);
    assert.equal(session.host, session.localUser);
    assert.equal(session.isHost, true);
    host.push('host', { sessionId: 's1', host: { user: { userId: '', connectionId: '', displayName: '', joinServerTimeMs: -1 }, sinceServerTimeMs: 21 } }); // empty id: no host
    same(events[2], [null, 'c-me', true]);
    host.push('host', { sessionId: 's1', host: null }); // already none: not a move
    assert.equal(events.length, 3);
    assert.equal(session.host, null);
    off();
    host.push('host', { sessionId: 's1', host: hostOf(user('ana', 900), 50) });
    assert.equal(events.length, 3);
    assert.equal(session.host.connectionId, 'c-ana');
});

test('requestHostSwitch sends the target connection, or none to let Snapchat pick', async () => {
    const { session, sent } = await joined();
    const ana = session.users.find(u => u.connectionId === 'c-ana');
    assert.equal(await session.requestHostSwitch(ana), undefined);
    await session.requestHostSwitch();
    same(sent('requestHostSwitch'), [{ sessionId: 's1', connectionId: 'c-ana' }, { sessionId: 's1' }]);
    await rejectsWith(session.requestHostSwitch('c-ana'), 'ERR_INVALID_PARAMS');
    await rejectsWith(session.requestHostSwitch({ connectionId: '' }), 'ERR_INVALID_PARAMS');
    await session.leave();
    await rejectsWith(session.requestHostSwitch(ana), 'ERR_SESSION_ENDED');
});

test('a host named before its join is the same object that later lands in users', async () => {
    const host = await joined();
    host.push('host', { sessionId: 's1', host: hostOf(user('bo'), 5) });
    const named = host.session.host;
    host.push('presence', { sessionId: 's1', joined: [user('bo')], left: [] });
    assert.equal(host.session.users.find(u => u.connectionId === 'c-bo'), named);
});

test('a host named before its join without a handle takes the handle the join carries, and keeps it without one', async () => {
    const withHandle = id => ({ ...user(id), avatar: `h-${id}` });
    const host = load({ routes: { createSession: joinReply(), 'app://bitmoji/get3DAvatar': { url: '/__snap/media/p.glb' } } });
    await host.sdk.init();
    const session = await host.sdk.multiplayer.findPublicMatch(FIND).session;
    await flush();
    host.push('host', { sessionId: 's1', host: hostOf(user('bo'), 5) });
    host.push('presence', { sessionId: 's1', joined: [withHandle('bo')], left: [] });
    const bo = session.users.find(u => u.connectionId === 'c-bo');
    assert.equal(bo.avatar, 'h-bo');
    assert.equal(session.host, bo);
    await host.sdk.bitmoji.get3DAvatar(bo);
    host.push('host', { sessionId: 's1', host: hostOf(user('cy'), 6) });
    host.push('presence', { sessionId: 's1', joined: [user('cy')], left: [] });
    const cy = session.users.find(u => u.connectionId === 'c-cy');
    assert.ok(!('avatar' in cy));
    assert.equal(session.host, cy);
});

test('a host native names before its join, with only connectionId, takes the join\'s user', async () => {
    const host = await joined();
    // iOS and Android send this placeholder when the host isn't in their roster yet.
    host.push('host', { sessionId: 's1', host: hostOf({ userId: '', connectionId: 'c-bo', displayName: '', joinServerTimeMs: 0 }, 5) });
    host.push('presence', { sessionId: 's1', joined: [user('bo', 1234)], left: [] });
    const bo = host.session.users.find(u => u.connectionId === 'c-bo');
    same(bo, user('bo', 1234));
    assert.equal(host.session.host, bo);
    host.push('messages', { sessionId: 's1', messages: [{ seq: 0, sender: { connectionId: 'c-bo' }, payload: 'hi', sentServerTimeMs: 0 }] });
    assert.equal(host.session.takeMessages()[0].sender, bo);
});

test('no host events after leave', async () => {
    const host = await joined();
    let fired = 0;
    host.session.onHostChanged(() => fired++);
    await host.session.leave();
    host.push('host', { sessionId: 's1', host: hostOf(user('ana'), 5) });
    assert.equal(fired, 0);
    assert.equal(host.session.onHostChanged(() => fired++)(), undefined);
});

test('lobbyMode goes to native only when given, and must be open or classic', async () => {
    const host = load({ routes: { createSession: joinReply() } });
    await (await host.sdk.multiplayer.findPublicMatch({ min: 2, target: 4, lobbyMode: 'classic' }).session).leave();
    await (await host.sdk.multiplayer.findPublicMatch({ min: 2, target: 4 }).session).leave();
    const [classic, unset] = host.sent('createSession');
    assert.equal(classic.matchmaking.lobbyMode, 'classic');
    assert.equal('lobbyMode' in unset.matchmaking, false, 'native defaults to open');
    for (const lobbyMode of ['closed', 'OPEN', 1, null]) {
        await rejectsWith(host.sdk.multiplayer.findPublicMatch({ min: 2, target: 4, lobbyMode }).session, 'ERR_INVALID_PARAMS');
    }
    assert.equal(host.sent('createSession').length, 2);
});
test('a session has no origin', async () => {
    const host = load({ routes: { createSession: joinReply('s1', { origin: 'chatInvite' }) } });
    assert.equal('origin' in await host.sdk.multiplayer.findPublicMatch(FIND).session, false);
});

test('getActions returns the offered actions and drops values this SDK does not know', async () => {
    const host = load({ routes: { getActions: { actions: ['joinInvitation', 'party', 'inviteFriends', 7, 'findPublicMatch', 'resume'] } } });
    same(await host.sdk.multiplayer.getActions(), { actions: ['joinInvitation', 'inviteFriends', 'findPublicMatch', 'resume'] });
    assert.equal(host.sent('getActions').length, 1);
    assert.equal(host.sent('createSession').length, 0, 'it joins nothing');
});

test('getActions rejects ERR_INTERNAL for a malformed reply and passes native errors through', async () => {
    for (const reply of [{}, { actions: 'inviteFriends' }, { actions: null }]) {
        await rejectsWith(load({ routes: { getActions: reply } }).sdk.multiplayer.getActions(), 'ERR_INTERNAL');
    }
    await rejectsWith(load({ routes: { getActions: 'ERR_UNSUPPORTED_HOST' } }).sdk.multiplayer.getActions(), 'ERR_UNSUPPORTED_HOST');
});

test('joinInvitation and resume send only their action', async () => {
    const host = load({ routes: { createSession: joinReply() } });
    await (await host.sdk.multiplayer.joinInvitation().session).leave();
    await (await host.sdk.multiplayer.resume().session).leave();
    const [join, resume] = host.sent('createSession');
    same(join, { requestId: join.requestId, action: 'joinInvitation' });
    same(resume, { requestId: resume.requestId, action: 'resume' });
    assert.notEqual(join.requestId, resume.requestId);
});

test('inviteFriends sends the invite limits and no matchmaking', async () => {
    const host = load({ routes: { createSession: joinReply() } });
    await (await host.sdk.multiplayer.inviteFriends({ min: 2, max: 8 }).session).leave();
    const [params] = host.sent('createSession');
    same(params, { requestId: params.requestId, action: 'inviteFriends', invite: { minPlayers: 2, maxPlayers: 8 } });
});

test('inviteFriends rejects ERR_INVALID_PARAMS without a native call for bad limits', async () => {
    const host = load({ routes: { createSession: joinReply() } });
    const bad = [undefined, null, {}, { min: 2 }, { max: 8 }, { min: 4, max: 2 }, { min: 0, max: 4 }, { min: 1.5, max: 4 },
        { min: '2', max: 4 }, { min: 2, max: 65 }, { min: 1, max: 1 }];
    for (const options of bad) {
        await rejectsWith(host.sdk.multiplayer.inviteFriends(options).session, 'ERR_INVALID_PARAMS');
    }
    assert.equal(host.sent('createSession').length, 0);
});

test('findPublicMatch maps min, target and max onto the matchmaking counts; max defaults to target', async () => {
    const host = load({ routes: { createSession: joinReply() } });
    await (await host.sdk.multiplayer.findPublicMatch({ min: 2, target: 8 }).session).leave();
    await (await host.sdk.multiplayer.findPublicMatch({ min: 2, target: 4, max: 8, lobbyMode: 'classic' }).session).leave();
    const [short, full] = host.sent('createSession');
    same(short, { requestId: short.requestId, action: 'findPublicMatch', matchmaking: { minPlayers: 2, maxPlayers: 8, targetPlayers: 8 } });
    same(full, {
        requestId: full.requestId,
        action: 'findPublicMatch',
        matchmaking: { minPlayers: 2, maxPlayers: 8, targetPlayers: 4, lobbyMode: 'classic' }
    });
});

test('findPublicMatch rejects ERR_INVALID_PARAMS without a native call for bad counts', async () => {
    const host = load({ routes: { createSession: joinReply() } });
    const bad = [undefined, null, {}, { min: 2 }, { target: 4 }, { min: 4, target: 2 }, { min: 2, target: 4, max: 3 },
        { min: 2, target: 70 }, { min: 1, target: 1 }, { min: 2, target: 4, lobbyMode: 'closed' },
        { min: '2', target: 4 }, { min: 2, max: 4 }];
    for (const options of bad) {
        await rejectsWith(host.sdk.multiplayer.findPublicMatch(options).session, 'ERR_INVALID_PARAMS');
    }
    assert.equal(host.sent('createSession').length, 0);
});

test('the action calls share the one-session rule and are abortable', async () => {
    const reply = deferred();
    const host = load({ routes: { createSession: () => reply.promise } });
    const first = host.sdk.multiplayer.inviteFriends({ min: 2, max: 4 });
    await rejectsWith(host.sdk.multiplayer.joinInvitation().session, 'ERR_ALREADY_IN_SESSION');
    await rejectsWith(host.sdk.multiplayer.findPublicMatch({ min: 2, target: 4 }).session, 'ERR_ALREADY_IN_SESSION');
    first.abort();
    await rejectsWith(first.session, 'ERR_ABORTED');
    const [params] = host.sent('createSession');
    same(host.sent('abort'), [{ requestId: params.requestId }]);
});

test('native action errors reach the lens', async () => {
    const codes = ['ERR_ACTION_NOT_SUPPORTED', 'ERR_INVITE_CANCELLED', 'ERR_INVITE_PLAYER_LIMIT_EXCEEDED', 'ERR_NO_MATCH'];
    for (const code of codes) {
        const host = load({ routes: { createSession: code } });
        await rejectsWith(host.sdk.multiplayer.inviteFriends({ min: 2, max: 4 }).session, code);
        await rejectsWith(host.sdk.multiplayer.joinInvitation().session, code);
    }
});

test('lobbyState comes from the join reply, and lobby pushes fire onLobbyStateChanged once per change', async () => {
    const plain = await joined();
    assert.equal(plain.session.lobbyState, null, 'null until a gate is confirmed');
    const host = load({ routes: { createSession: joinReply('s1', { lobbyState: 'open' }) } });
    const session = await host.sdk.multiplayer.findPublicMatch(FIND).session;
    await flush();
    assert.equal(session.lobbyState, 'open');
    const events = [];
    session.onLobbyStateChanged(e => events.push([e.lobbyState, e.previous, session.lobbyState]));
    host.push('lobby', { sessionId: 's1', lobbyState: 'open' }); // a repeat is not a change
    host.push('lobby', { sessionId: 's1', lobbyState: 'closed' });
    host.push('lobby', { sessionId: 's1', lobbyState: 'ajar' }); // malformed
    host.push('lobby', { sessionId: 'other', lobbyState: 'open' });
    host.push('lobby', { sessionId: 's1', lobbyState: 'open' });
    same(events, [['closed', 'open', 'closed'], ['open', 'closed', 'open']]);
});

test('a lobby push that beats the join reply reaches a listener registered after the await', async () => {
    const host = load({ routes: { createSession: () => {
        host.push('lobby', { sessionId: 's1', lobbyState: 'open' });
        return joinReply();
    } } });
    const session = await host.sdk.multiplayer.findPublicMatch(FIND).session;
    const events = [];
    session.onLobbyStateChanged(e => events.push(e.lobbyState));
    await flush();
    same(events, ['open']);
    assert.equal(session.lobbyState, 'open');
});

test('setLobbyState sends the gate, validates it, and rejects once the session ends', async () => {
    const { session, sent } = await joined();
    assert.equal(await session.setLobbyState('closed'), undefined);
    await session.setLobbyState('open');
    same(sent('setLobbyState'), [{ sessionId: 's1', lobbyState: 'closed' }, { sessionId: 's1', lobbyState: 'open' }]);
    for (const bad of ['ajar', 'OPEN', 2, undefined]) await rejectsWith(session.setLobbyState(bad), 'ERR_INVALID_PARAMS');
    assert.equal(sent('setLobbyState').length, 2);
    await session.leave();
    await rejectsWith(session.setLobbyState('open'), 'ERR_SESSION_ENDED');
});

test('no lobby events after leave', async () => {
    const host = await joined();
    let fired = 0;
    host.session.onLobbyStateChanged(() => fired++);
    await host.session.leave();
    host.push('lobby', { sessionId: 's1', lobbyState: 'closed' });
    assert.equal(fired, 0);
});

test('messages fan out to every listener with the roster user as sender', async () => {
    const host = await joined();
    const { session } = host;
    const a = [], b = [];
    const offA = session.onMessages(batch => a.push(batch));
    session.onMessages(batch => b.push(batch));
    host.push('messages', { sessionId: 's1',
        messages: [
            { sender: user('ana', 900), payload: 'one', sentServerTimeMs: 5 },
            { sender: user('ana', 900), payload: 'two', sentServerTimeMs: 6 }
        ] });
    assert.equal(a.length, 1);
    assert.equal(b.length, 1);
    same(a[0].map(m => m.payload), ['one', 'two']);
    assert.equal(a[0][0].sender, session.users.find(u => u.connectionId === 'c-ana'));
    assert.equal(a[0][0].sentServerTimeMs, 5);
    offA();
    host.push('messages', { sessionId: 's1', messages: [{ sender: user('ana', 900), payload: 'three', sentServerTimeMs: 7 }] });
    assert.equal(a.length, 1);
    assert.equal(b.length, 2);
    same(session.takeMessages(), []);
});

test('messages with no listener buffer for takeMessages', async () => {
    const host = await joined();
    host.push('messages', { sessionId: 's1', messages: [{ sender: user('ana'), payload: 'a', sentServerTimeMs: 1 }] });
    host.push('messages', { sessionId: 's1', messages: [{ sender: user('ana'), payload: 'b', sentServerTimeMs: 2 }] });
    same(plain(host.session.takeMessages()).map(m => m.payload), ['a', 'b']);
    same(host.session.takeMessages(), []);
});

test('messages buffered with no listener keep only the newest 256', async () => {
    const host = await joined();
    const batch = [];
    for (let i = 0; i < 300; i++) batch.push({ sender: user('ana'), payload: `m${i}`, sentServerTimeMs: i });
    host.push('messages', { sessionId: 's1', messages: batch });
    const kept = plain(host.session.takeMessages()).map(m => m.payload);
    assert.equal(kept.length, 256);
    assert.equal(kept[0], 'm44');
    assert.equal(kept[255], 'm299');
    same(host.session.takeMessages(), []);
});

test('pushes for other sessions or capabilities are ignored', async () => {
    const host = await joined();
    const got = [];
    host.session.onMessages(batch => got.push(batch));
    host.push('messages', { sessionId: 'other', messages: [{ sender: user('x'), payload: 'p', sentServerTimeMs: 1 }] });
    host.push('messages', { messages: [{ sender: user('x'), payload: 'p', sentServerTimeMs: 1 }] });
    same(got, []);
});

test('pushes that beat the join reply are replayed to listeners registered after await', async () => {
    const reply = deferred();
    const host = load({ routes: { createSession: () => reply.promise } });
    const pending = host.sdk.multiplayer.findPublicMatch(FIND);
    await flush();
    host.push('presence', { sessionId: 's1', joined: [user('bo')], left: [] });
    host.push('messages', { sessionId: 's1', messages: [{ sender: user('bo'), payload: 'early', sentServerTimeMs: 1 }] });
    reply.resolve(joinReply());
    const session = await pending.session;
    const got = [], presence = [];
    session.onMessages(batch => got.push(...batch.map(m => m.payload)));
    session.onPresence(e => presence.push(plain(e)));
    host.push('messages', { sessionId: 's1', messages: [{ sender: user('bo'), payload: 'later', sentServerTimeMs: 2 }] });
    await flush();
    same(got, ['early', 'later']);
    same(presence, [{ joined: [user('bo')], left: [] }]);
});

test('presence updates the live roster before listeners run', async () => {
    const host = await joined();
    const { session } = host;
    const events = [];
    session.onPresence(e => events.push({ e, users: session.users.map(u => u.connectionId).sort() }));
    host.push('presence', { sessionId: 's1', joined: [user('bo')], left: [user('ana', 900)] });
    assert.equal(events.length, 1);
    same(events[0].users, ['c-bo', 'c-me']);
    same(plain(events[0].e), { joined: [user('bo')], left: [user('ana', 900)] });
    assert.equal(events[0].e.joined[0], session.users.find(u => u.connectionId === 'c-bo'));
});

test('a throwing listener does not starve the others', async () => {
    const host = await joined();
    const got = [];
    host.session.onMessages(() => {
        throw new Error('boom');
    });
    host.session.onMessages(batch => got.push(batch.length));
    host.push('messages', { sessionId: 's1', messages: [{ sender: user('ana'), payload: 'x', sentServerTimeMs: 1 }] });
    same(got, [1]);
});

test('disconnect fires once, ends the session and frees the slot', async () => {
    const host = await joined();
    const { session } = host;
    const codes = [];
    session.onDisconnect(({ code }) => codes.push(code));
    const messages = [];
    session.onMessages(batch => messages.push(batch));
    host.push('disconnect', { sessionId: 's1', code: 'ERR_NETWORK' });
    host.push('disconnect', { sessionId: 's1', code: 'ERR_NETWORK' });
    host.push('messages', { sessionId: 's1', messages: [{ sender: user('ana'), payload: 'x', sentServerTimeMs: 1 }] });
    same(codes, ['ERR_NETWORK']);
    same(messages, []);
    await rejectsWith(session.send('x'), 'ERR_SESSION_ENDED');
    await session.leave();
    same(host.sent('leave'), []);
    await host.sdk.multiplayer.findPublicMatch(FIND).session;
});

test('disconnect codes that are not ERR_* surface as ERR_INTERNAL', async () => {
    const host = await joined();
    const codes = [];
    host.session.onDisconnect(({ code }) => codes.push(code));
    host.push('disconnect', { sessionId: 's1', code: 'socket closed' });
    same(codes, ['ERR_INTERNAL']);
});

test('leave is idempotent, never rejects, removes listeners and frees the slot', async () => {
    const host = load({ routes: { createSession: joinReply(), leave: 'ERR_INTERNAL' } });
    const session = await host.sdk.multiplayer.findPublicMatch(FIND).session;
    const got = [];
    session.onMessages(batch => got.push(batch));
    session.onDisconnect(() => got.push('disconnect'));
    const first = session.leave();
    assert.equal(session.leave(), first);
    assert.equal(await first, undefined);
    same(host.sent('leave'), [{ sessionId: 's1' }]);
    host.push('messages', { sessionId: 's1', messages: [{ sender: user('ana'), payload: 'x', sentServerTimeMs: 1 }] });
    host.push('disconnect', { sessionId: 's1', code: 'ERR_NETWORK' });
    same(got, []);
    await rejectsWith(session.send('x'), 'ERR_SESSION_ENDED');
    assert.equal(typeof session.onMessages(() => {}), 'function');
    await host.sdk.multiplayer.findPublicMatch(FIND).session;
});

test('listeners must be functions', async () => {
    const { session } = await joined();
    // TypeError from the vm realm, so match on name rather than prototype.
    const typeError = { name: 'TypeError' };
    assert.throws(() => session.onMessages('nope'), typeError);
    assert.throws(() => session.onPresence(), typeError);
    assert.throws(() => session.onDisconnect(null), typeError);
});

test('the doc\'s 2-player turn game runs against the API', async () => {
    const host = load({ routes: { createSession: joinReply() } });
    const snapchat = host.sdk;
    await snapchat.init();
    assert.equal(snapchat.isSupported('multiplayer'), true);
    const pending = snapchat.multiplayer.findPublicMatch({ min: 2, target: 2 });
    const session = await pending.session;
    await flush();
    const [first] = [...session.users].sort((a, b) => a.joinServerTimeMs - b.joinServerTimeMs || a.connectionId.localeCompare(b.connectionId));
    assert.equal(first.connectionId === session.localUser.connectionId, false);
    const moves = [];
    session.onMessages(messages => messages.forEach(m => moves.push([m.sender.displayName, JSON.parse(m.payload)])));
    let ended = null;
    session.onPresence(({ left }) => {
        if (left.length) ended = 'Opponent left';
    });
    await session.send(JSON.stringify({ x: 1 }));
    host.push('messages', { sessionId: 's1', messages: [{ sender: user('ana', 900), payload: '{"x":2}', sentServerTimeMs: 3 }] });
    host.push('presence', { sessionId: 's1', joined: [], left: [user('ana', 900)] });
    same(moves, [['ana', { x: 2 }]]);
    assert.equal(ended, 'Opponent left');
    await session.leave();
});

// ---------------------------------------------------------------------------------------------

test('a clock push moves getServerTimestampMs; bad values and other sessions are ignored', async () => {
    const { session, push } = await joined();
    const skew = () => Date.now() - session.getServerTimestampMs();
    assert.ok(Math.abs(skew() - 250) <= 2, 'starts at the join reply\'s clockSkewMs');
    push('clock', { sessionId: 's1', clockSkewMs: -40 });
    assert.ok(Math.abs(skew() + 40) <= 2, 'follows the clock push');
    push('clock', { sessionId: 's1', clockSkewMs: 'soon' });
    push('clock', { sessionId: 'other', clockSkewMs: 999 });
    assert.ok(Math.abs(skew() + 40) <= 2, 'ignores a non-number and another session');
});

const wire = (seq, payload) => ({ seq, sender: user('ana'), payload, sentServerTimeMs: 0 });

test('messages are delivered once each in seq order; repeats of an at-least-once push are dropped', async () => {
    const host = await joined();
    const got = [];
    host.session.onMessages(batch => got.push(...batch.map(m => m.payload)));
    host.push('messages', { sessionId: 's1', messages: [wire(0, 'a'), wire(1, 'b')] });
    host.push('messages', { sessionId: 's1', messages: [wire(1, 'b'), wire(2, 'c')] });
    host.push('messages', { sessionId: 's1', messages: [wire(2, 'c')] });
    host.push('messages', { sessionId: 's1', messages: [{ sender: user('ana'), payload: 'no seq', sentServerTimeMs: 0 }] });
    same(got, ['a', 'b', 'c', 'no seq']);
    assert.equal(host.sent('receiveMessages').length, 0);
});

test('a seq gap is fetched with receiveMessages, and what came after it waits so order holds', async () => {
    const store = [wire(0, 'a'), wire(1, 'b'), wire(2, 'c'), wire(3, 'd')];
    let release;
    const host = load({ routes: {
        createSession: joinReply(),
        receiveMessages: p => new Promise((r) => {
            release = () => r({ messages: store.filter(m => m.seq >= p.sinceSeq), nextSeq: 4 });
        })
    } });
    const session = await host.sdk.multiplayer.findPublicMatch(FIND).session;
    await flush();
    const got = [];
    session.onMessages(batch => got.push(...batch.map(m => m.payload)));
    host.push('messages', { sessionId: 's1', messages: [wire(0, 'a')] });
    host.push('messages', { sessionId: 's1', messages: [wire(3, 'd')] }); // 1 and 2 went missing
    host.push('messages', { sessionId: 's1', messages: [wire(4, 'e')] }); // arrives while catching up
    same(got, ['a']);
    same(host.sent('receiveMessages'), [{ sessionId: 's1', sinceSeq: 1, limit: 128 }]);
    release();
    await flush();
    same(got, ['a', 'b', 'c', 'd', 'e']);
});

test('leaving in a listener for the messages before a seq gap sends no receiveMessages', async () => {
    const host = await joined();
    host.session.onMessages(() => host.session.leave());
    host.push('messages', { sessionId: 's1', messages: [wire(0, 'a'), wire(2, 'c')] });
    await flush();
    assert.equal(host.sent('receiveMessages').length, 0);
});

test('a recovery page orders sequenced messages before unsequenced messages without losing either', async () => {
    const host = await joined({ routes: {
        createSession: joinReply(),
        receiveMessages: { messages: [wire(2, 'c'), wire(undefined, 'transient 1'), wire(0, 'a'), wire(undefined, 'transient 2'), wire(1, 'b')] }
    } });
    host.push('messages', { sessionId: 's1', messages: [wire(2, 'c')] });
    await flush();
    same(host.session.takeMessages().map(m => m.payload), ['a', 'b', 'c', 'transient 1', 'transient 2']);
});

test('a gap that arrives during recovery starts another recovery instead of skipping missing messages', async () => {
    const first = deferred();
    const host = await joined({ routes: {
        createSession: joinReply(),
        receiveMessages: p => (p.sinceSeq === 1 ? first.promise : { messages: [wire(4, 'e'), wire(5, 'f')] })
    } });
    host.push('messages', { sessionId: 's1', messages: [wire(0, 'a'), wire(3, 'd')] });
    host.push('messages', { sessionId: 's1', messages: [wire(5, 'f')] });
    first.resolve({ messages: [wire(1, 'b'), wire(2, 'c'), wire(3, 'd')] });
    await flush();
    same(host.session.takeMessages().map(m => m.payload), ['a', 'b', 'c', 'd', 'e', 'f']);
    same(host.sent('receiveMessages').map(p => p.sinceSeq), [1, 4]);
});

test('a stale held message does not stop paginated recovery of a later gap', async () => {
    const store = Array.from({ length: 301 }, (_, seq) => wire(seq, String(seq)));
    const first = deferred();
    const host = await joined({ routes: {
        createSession: joinReply(),
        receiveMessages: p => (p.sinceSeq === 0 ? first.promise : { messages: store.slice(p.sinceSeq, p.sinceSeq + p.limit) })
    } });
    // A listener, not takeMessages(): with none registered the SDK keeps only the newest 256 messages.
    const got = [];
    host.session.onMessages(batch => got.push(...batch));
    host.push('messages', { sessionId: 's1', messages: [store[1]] });
    host.push('messages', { sessionId: 's1', messages: [store[300]] });
    first.resolve({ messages: store.slice(0, 128) });
    await flush();
    same(got.map(m => m.payload), store.map(m => m.payload));
    same(host.sent('receiveMessages').map(p => p.sinceSeq), [0, 128, 256]);
});

for (const unavailable of ['empty', 'failed']) {
    test(`an unavailable history page (${unavailable}) skips only the original gap and still recovers later gaps`, async () => {
        const first = deferred();
        const host = await joined({ routes: {
            createSession: joinReply(),
            receiveMessages: p => (p.sinceSeq === 0 ? first.promise : { messages: [wire(2, 'c'), wire(3, 'd')] })
        } });
        host.push('messages', { sessionId: 's1', messages: [wire(1, 'b')] });
        host.push('messages', { sessionId: 's1', messages: [wire(3, 'd')] });
        if (unavailable === 'failed') first.reject(new Error('ERR_NETWORK'));
        else first.resolve({ messages: [] });
        await flush();
        same(host.session.takeMessages().map(m => m.payload), ['b', 'c', 'd']);
        same(host.sent('receiveMessages').map(p => p.sinceSeq), [0, 2]);
    });
}

test('history native no longer has is skipped, not fetched forever', async () => {
    const host = load({ routes: { createSession: joinReply(), receiveMessages: { messages: [wire(5, 'f')], nextSeq: 6 } } });
    const session = await host.sdk.multiplayer.findPublicMatch(FIND).session;
    await flush();
    const got = [];
    session.onMessages(batch => got.push(...batch.map(m => m.payload)));
    host.push('messages', { sessionId: 's1', messages: [wire(7, 'h')] });
    await flush();
    same(got, ['f', 'h']);
    host.push('messages', { sessionId: 's1', messages: [wire(8, 'i')] });
    same(got, ['f', 'h', 'i']);
    assert.equal(host.sent('receiveMessages').length, 1);
});

test('messages native pushed before the join reply (from seq 0) are not mistaken for repeats', async () => {
    const host = load({ routes: { createSession: joinReply('s1', { nextSeq: 2 }) } });
    const pending = host.sdk.multiplayer.findPublicMatch(FIND).session;
    const session = await pending;
    host.push('messages', { sessionId: 's1', messages: [wire(0, 'early'), wire(1, 'also early')] });
    await flush();
    same(session.takeMessages().map(m => m.payload), ['early', 'also early']);
});

(async () => {
    let failures = 0;
    for (const [name, fn] of tests) {
        try {
            await fn();
            console.log(`ok   ${name}`);
        } catch (e) {
            failures += 1;
            console.log(`FAIL ${name}\n     ${e && e.stack ? e.stack.split('\n').slice(0, 3).join('\n     ') : e}`);
        }
    }
    console.log(failures ? `\n${failures} of ${tests.length} failed` : `\nall ${tests.length} cases pass`);
    process.exitCode = failures ? 1 : 0;
})();
