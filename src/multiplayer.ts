// Copyright © 2026 Snap Inc.
// SPDX-License-Identifier: MIT
//
// Wire contract (capability `multiplayer`):
//   app://multiplayer/createSession {requestId, matchmaking?: {minPlayers, maxPlayers, targetPlayers?, lobbyMode?},
//                                    action?, invite?: {minPlayers, maxPlayers}}
//                                    → {sessionId, localUser, users, clockSkewMs, host?, nextSeq?, lobbyState?}
//     action is 'joinInvitation' | 'resume' | 'inviteFriends' | 'findPublicMatch'. Without it, Snapchat picks the
//     session from where the user started. joinInvitation and resume take no other field; inviteFriends takes
//     invite, findPublicMatch takes matchmaking.
//   app://multiplayer/getActions    {}                         → {actions: ['joinInvitation' | 'resume' |
//                                                                 'inviteFriends' | 'findPublicMatch', ...]}
//   app://multiplayer/abort         {requestId}                → {}
//   app://multiplayer/send          {sessionId, payload, binary?} → {}   (binary: payload is base64)
//   app://multiplayer/leave         {sessionId}                → {}
//   app://multiplayer/requestHostSwitch {sessionId, connectionId?} → {}   (dev sessions only; the result is a host push)
//   app://multiplayer/setLobbyState {sessionId, lobbyState: 'open'|'closed'} → {ok}   (host only; the result is a lobby push)
//   app://multiplayer/receiveMessages {sessionId, sinceSeq?, limit?} → {count, messages, nextSeq, users, localUser}
// Pushes arrive as `snapWebLensPush` events, {capability: 'multiplayer', event, json}, where json is
//   messages:   {sessionId, messages: [{sender, payload, sentServerTimeMs, binary?}]}  (binary: base64)
//   presence:   {sessionId, joined: [user], left: [user]}
//   disconnect: {sessionId, code}
//   host:       {sessionId, host}   (the session host moved; native sends moves in order)
//   lobby:      {sessionId, lobbyState}   (a new gate of an open lobby was confirmed)
// where host is {user, sinceServerTimeMs} or null. Native numbers a session's messages 0, 1, 2… (seq) and pushes
// them at least once, from 0; receiveMessages {sinceSeq} (inclusive) returns them from its bounded buffer.
//   clock:      {sessionId, clockSkewMs}   (the offset changed after join: the first time sync lands
//                                           shortly after join, so the join reply's value is often 0)
// and a user is {userId, avatar?, connectionId, displayName, joinServerTimeMs}. clockSkewMs is local minus server time.
// `avatar` is an opaque Bitmoji handle the host issues for the session and keeps for its length. Native sends it on
// every user it names: the join reply, presence, the host push and message senders. Without it a player has no Bitmoji.

import { bridgeError, errors } from './errors';
import type {
    ActionsResult, DisconnectEvent, FindPublicMatchOptions, HostChangedEvent, InviteFriendsOptions, LobbyMode, LobbyState, LobbyStateChangedEvent, Message,
    MultiplayerAPI, MultiplayerAction, PendingSession, PresenceEvent, Session, SessionUser
} from './multiplayer-types';
import type { PushHub } from './push';
import { isObject, utf8Length } from './utils';

// The wire form of findPublicMatch's counts. Not part of the public API.
interface MatchmakingConfig {
    minPlayers: number;
    maxPlayers: number;
    targetPlayers?: number;
    lobbyMode?: LobbyMode;
}

const MAX_PAYLOAD_BYTES = 96 * 1024;
// Messages held for takeMessages() while no onMessages listener is registered: the newest 256, as native's own buffer.
const MAX_BUFFERED_MESSAGES = 256;

interface WireUser {
    userId?: unknown;
    avatar?: unknown;
    connectionId?: unknown;
    displayName?: unknown;
    joinServerTimeMs?: unknown;
}

interface WireMessage {
    seq?: unknown;
    sender?: WireUser;
    payload?: unknown;
    sentServerTimeMs?: unknown;
    binary?: unknown;
}

interface ReceiveReply {
    messages?: unknown;
    nextSeq?: unknown;
}

const RECEIVE_LIMIT = 128;

interface WireHost {
    user?: WireUser;
    sinceServerTimeMs?: unknown;
}

interface JoinReply {
    sessionId: string;
    localUser: WireUser;
    users?: WireUser[];
    clockSkewMs?: number;
    host?: WireHost | null;
    lobbyState?: unknown;
}

interface Push {
    sessionId?: unknown;
    messages?: WireMessage[];
    joined?: WireUser[];
    left?: WireUser[];
    code?: unknown;
    clockSkewMs?: unknown;
    host?: WireHost | null;
    lobbyState?: unknown;
}

const isCount = (v: unknown, min: number): v is number => Number.isInteger(v) && (v as number) >= min && (v as number) <= 64;

function validMatchmaking(value: unknown): value is MatchmakingConfig {
    if (!isObject(value)) return false;
    const { minPlayers, maxPlayers, targetPlayers, lobbyMode } = value;
    if (!isCount(minPlayers, 1) || !isCount(maxPlayers, 2) || maxPlayers < minPlayers) return false;
    if (lobbyMode !== undefined && lobbyMode !== 'open' && lobbyMode !== 'classic') return false;
    return targetPlayers === undefined || (isCount(targetPlayers, 1) && targetPlayers >= minPlayers && targetPlayers <= maxPlayers);
}

const toLobbyState = (v: unknown): LobbyState | null => (v === 'open' || v === 'closed' ? v : null);

const ACTIONS: readonly unknown[] = ['joinInvitation', 'resume', 'inviteFriends', 'findPublicMatch'];

function validInvite(value: unknown): value is InviteFriendsOptions {
    return isObject(value) && isCount(value.min, 1) && isCount(value.max, 2) && value.max >= value.min;
}

function toMatchmaking(value: unknown): MatchmakingConfig | null {
    if (!isObject(value)) return null;
    const { min, target, max, lobbyMode } = value as unknown as FindPublicMatchOptions;
    const config = {
        minPlayers: min,
        maxPlayers: max === undefined ? target : max,
        targetPlayers: target,
        ...(lobbyMode === undefined ? {} : { lobbyMode })
    };
    return target !== undefined && validMatchmaking(config) ? config : null;
}

// Bytes cross the bridge as base64, as native sends them. Not atob/btoa: a host page may lack them.
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function toBase64(bytes: Uint8Array): string {
    let out = '';
    for (let i = 0; i < bytes.length; i += 3) {
        const n = (bytes[i] << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
        out += B64[n >> 18] + B64[(n >> 12) & 63];
        out += i + 1 < bytes.length ? B64[(n >> 6) & 63] : '=';
        out += i + 2 < bytes.length ? B64[n & 63] : '=';
    }
    return out;
}

/**
 * @param s - Base64 text from the wire.
 * @returns The bytes, or null if `s` is not padded base64.
 */
function fromBase64(s: string): Uint8Array | null {
    if (s.length % 4 || !/^[A-Z0-9+/]*={0,2}$/i.test(s)) return null;
    const pad = s.endsWith('==') ? 2 : s.endsWith('=') ? 1 : 0;
    const bytes = new Uint8Array((s.length / 4) * 3 - pad);
    let j = 0;
    for (let i = 0; i < s.length; i += 4) {
        const n = (B64.indexOf(s[i]) << 18) | (B64.indexOf(s[i + 1]) << 12) |
            ((s[i + 2] === '=' ? 0 : B64.indexOf(s[i + 2])) << 6) | (s[i + 3] === '=' ? 0 : B64.indexOf(s[i + 3]));
        bytes[j++] = n >> 16;
        if (j < bytes.length) bytes[j++] = (n >> 8) & 255;
        if (j < bytes.length) bytes[j++] = n & 255;
    }
    return bytes;
}

// Not instanceof: a Uint8Array from another realm (an iframe, a test vm) is still one.
const isBytes = (v: unknown): v is Uint8Array => Object.prototype.toString.call(v) === '[object Uint8Array]';

// `avatar` only when the host sent one; each one is noted as a handle the host serves.
function toUser(wire: WireUser | undefined, rosterAvatars: Set<string>): SessionUser {
    const w = wire ?? {};
    const user = {
        userId: typeof w.userId === 'string' ? w.userId : '',
        connectionId: typeof w.connectionId === 'string' ? w.connectionId : '',
        displayName: typeof w.displayName === 'string' ? w.displayName : '',
        joinServerTimeMs: typeof w.joinServerTimeMs === 'number' ? w.joinServerTimeMs : 0
    };
    if (typeof w.avatar !== 'string' || w.avatar === '') return Object.freeze(user);
    rosterAvatars.add(w.avatar);
    return Object.freeze({ ...user, avatar: w.avatar });
}

function safely(callback: () => void): void {
    try {
        callback();
    } catch (error) {
        if (typeof console !== 'undefined') console.error('[snapchat] Multiplayer listener threw', error);
    }
}

// Unsubscribing during a dispatch must not skip the next listener, so dispatches iterate a copy.
function listen<T>(listeners: Set<(value: T) => void>, ended: () => boolean, callback: (value: T) => void): () => void {
    if (typeof callback !== 'function') throw new TypeError('callback must be a function.');
    if (ended()) return () => undefined;
    const entry = (value: T) => callback(value);
    listeners.add(entry);
    return () => {
        listeners.delete(entry);
    };
}

function emit<T>(listeners: Set<(value: T) => void>, value: T): void {
    for (const listener of [...listeners]) safely(() => listener(value));
}

interface LiveSession {
    session: Session;
    receive(event: string, push: Push): void;
}

export interface MultiplayerContext {
    call: <T>(capability: string, action: string, params?: unknown) => Promise<T>;
    push: PushHub;
}

export function createMultiplayer({ call, push: pushes }: MultiplayerContext, rosterAvatars: Set<string>): MultiplayerAPI {
    const prefix = `mp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    let requestCount = 0;
    // At most one join or session at a time, as native allows.
    let busy = false;
    let live: { id: string; state: LiveSession } | null = null;
    // Pushes for a session can beat the join reply across the bridge; hold them until it lands.
    let early: [string, Push][] | null = null;

    function makeSession(reply: JoinReply): LiveSession {
        const { sessionId } = reply;
        let clockSkewMs = typeof reply.clockSkewMs === 'number' ? reply.clockSkewMs : 0;
        const roster = new Map<string, SessionUser>();
        const localUser = toUser(reply.localUser, rosterAvatars);
        for (const wire of Array.isArray(reply.users) ? reply.users : []) {
            const user = toUser(wire, rosterAvatars);
            roster.set(user.connectionId, user);
        }
        roster.set(localUser.connectionId, localUser);
        let users: readonly SessionUser[] = Object.freeze([...roster.values()]);
        let ended = false;
        let left: Promise<void> | undefined;
        let buffered: Message[] = [];
        const messageListeners = new Set<(messages: Message[]) => void>();
        const presenceListeners = new Set<(event: PresenceEvent) => void>();
        const disconnectListeners = new Set<(event: DisconnectEvent) => void>();
        const hostListeners = new Set<(event: HostChangedEvent) => void>();
        const lobbyListeners = new Set<(event: LobbyStateChangedEvent) => void>();
        let lobbyState = toLobbyState(reply.lobbyState);

        const known = (wire: WireUser | undefined) => roster.get(toUser(wire, rosterAvatars).connectionId) ?? toUser(wire, rosterAvatars);
        // An empty connectionId means no host (games-client's convention), whatever else the user says.
        const hostUser = (wire: WireHost | null | undefined): WireUser | null => (
            isObject(wire) && isObject(wire.user) && typeof wire.user.connectionId === 'string' && wire.user.connectionId ? wire.user : null
        );
        const joinedHost = hostUser(reply.host);
        let host: SessionUser | null = joinedHost ? known(joinedHost) : null;
        // Messages in seq order, once each. Native pushes from seq 0 at least once (a batch WebKit didn't confirm is
        // sent again), so a seq below the cursor is a repeat. A seq above it means a push went missing: hold the
        // rest, fetch the gap with receiveMessages, then go on. Messages without a seq pass straight.
        let cursor = 0;
        let catchingUp = false;
        let held: WireMessage[] = [];

        function end(): void {
            ended = true;
            messageListeners.clear();
            presenceListeners.clear();
            disconnectListeners.clear();
            hostListeners.clear();
            lobbyListeners.clear();
            buffered = [];
            if (live?.id === sessionId) {
                live = null;
                busy = false;
                rosterAvatars.clear();
            }
        }

        function receive(event: string, push: Push): void {
            if (ended) return;
            if (event === 'messages') {
                const wires = (Array.isArray(push.messages) ? push.messages : []).filter(isObject) as WireMessage[];
                if (catchingUp) held.push(...wires);
                else accept(wires, false);
            } else if (event === 'presence') {
                const joined = (Array.isArray(push.joined) ? push.joined : []).map((wire) => {
                    // A host push can name a user before their join lands. Keep that object, so `host` is in `users`,
                    // unless it's native's placeholder (only `connectionId` set): then the join's user replaces it.
                    const incoming = toUser(wire, rosterAvatars);
                    const id = incoming.connectionId;
                    const kept = !roster.has(id) && host?.connectionId === id && host.userId ? host : null;
                    // A kept host that came without a handle takes the one the join carries.
                    let user = kept ?? known(wire);
                    if (kept && kept.avatar === undefined && incoming.avatar !== undefined) user = Object.freeze({ ...kept, avatar: incoming.avatar });
                    if (host?.connectionId === id) host = user;
                    roster.set(user.connectionId, user);
                    return user;
                });
                const gone = (Array.isArray(push.left) ? push.left : []).map((wire) => {
                    const user = known(wire);
                    roster.delete(user.connectionId);
                    return user;
                });
                users = Object.freeze([...roster.values()]);
                emit(presenceListeners, { joined, left: gone });
            } else if (event === 'host') {
                const cleared = push.host === null || (isObject(push.host) && isObject(push.host.user) && push.host.user.connectionId === '');
                if (!cleared && !hostUser(push.host)) return;
                const wire = hostUser(push.host);
                const next = wire ? known(wire) : null;
                // A repeated announcement of the same host is not a change.
                if ((host?.connectionId ?? null) === (next?.connectionId ?? null)) return;
                const previous = host;
                host = next;
                emit(hostListeners, { host: next, previous });
            } else if (event === 'lobby') {
                const next = toLobbyState(push.lobbyState);
                if (!next || next === lobbyState) return;
                const previous = lobbyState;
                lobbyState = next;
                emit(lobbyListeners, { lobbyState: next, previous });
            } else if (event === 'clock') {
                if (typeof push.clockSkewMs === 'number' && Number.isFinite(push.clockSkewMs)) clockSkewMs = push.clockSkewMs;
            } else if (event === 'disconnect') {
                const code = typeof push.code === 'string' && push.code.startsWith('ERR_') ? push.code : errors.INTERNAL;
                const listeners = new Set(disconnectListeners);
                end();
                emit(listeners, { code });
            }
        }

        function toMessage(m: WireMessage): Message | null {
            if (typeof m.payload !== 'string') return null;
            const base = { sender: known(m.sender), sentServerTimeMs: typeof m.sentServerTimeMs === 'number' ? m.sentServerTimeMs : 0 };
            if (m.binary !== true) return Object.freeze({ ...base, binary: false as const, payload: m.payload });
            const bytes = fromBase64(m.payload);
            return bytes ? Object.freeze({ ...base, binary: true as const, payload: bytes }) : null;
        }

        function deliver(messages: Message[]): void {
            if (!messages.length || ended) return;
            if (messageListeners.size) emit(messageListeners, messages);
            else {
                buffered.push(...messages);
                if (buffered.length > MAX_BUFFERED_MESSAGES) buffered.splice(0, buffered.length - MAX_BUFFERED_MESSAGES);
            }
        }

        // Delivers wires in seq order from the cursor. With `jump`, a gap is history native no longer has (it
        // keeps a bounded buffer), so skip past it; without, fetch it first.
        function accept(wires: WireMessage[], jump: boolean): void {
            const sequenced = wires.filter(w => typeof w.seq === 'number').sort((a, b) => (a.seq as number) - (b.seq as number));
            const sorted = [...sequenced, ...wires.filter(w => typeof w.seq !== 'number')];
            const out: Message[] = [];
            for (let i = 0; i < sorted.length; i++) {
                const w = sorted[i];
                if (typeof w.seq === 'number') {
                    if (w.seq < cursor) continue;
                    if (w.seq > cursor && !jump) {
                        deliver(out);
                        held = sorted.slice(i);
                        catchUp();
                        return;
                    }
                    cursor = w.seq + 1;
                }
                const m = toMessage(w);
                if (m) out.push(m);
            }
            deliver(out);
        }

        function nextHeldSequence(): number | undefined {
            let next: number | undefined;
            for (const wire of held) {
                if (typeof wire.seq === 'number' && wire.seq >= cursor && (next === undefined || wire.seq < next)) next = wire.seq;
            }
            return next;
        }

        function catchUp(): void {
            // A listener in the delivery just before may have left the session.
            if (ended) return;
            const target = nextHeldSequence();
            const sinceSeq = cursor;
            catchingUp = true;
            call<ReceiveReply>('multiplayer', 'receiveMessages', { sessionId, sinceSeq, limit: RECEIVE_LIMIT }).then((reply) => {
                if (ended) return;
                const got = (isObject(reply) && Array.isArray(reply.messages) ? reply.messages : []).filter(isObject) as WireMessage[];
                accept(got, true);
                // A full page may have more before the held messages: fetch again before releasing them.
                const next = nextHeldSequence();
                if (got.length >= RECEIVE_LIMIT && cursor > sinceSeq && next !== undefined && next > cursor) {
                    catchUp();
                    return;
                }
                release(target);
            }, () => release(target));
        }

        function release(target: number | undefined): void {
            catchingUp = false;
            // Skip only the gap this query could not recover. Later gaps still need their own query.
            const next = nextHeldSequence();
            if (target !== undefined && cursor < target && next !== undefined) cursor = next;
            const pending = held;
            held = [];
            if (!ended) accept(pending, false);
        }

        const session: Session = {
            localUser,
            get users() {
                return users;
            },
            get host() {
                return host;
            },
            get isHost() {
                return !!host && host.connectionId === localUser.connectionId;
            },
            requestHostSwitch(user) {
                if (ended) return Promise.reject(bridgeError(errors.SESSION_ENDED));
                if (user !== undefined && (!isObject(user) || typeof user.connectionId !== 'string' || !user.connectionId)) {
                    return Promise.reject(bridgeError(errors.INVALID_PARAMS));
                }
                return call('multiplayer', 'requestHostSwitch', { sessionId, ...(user ? { connectionId: user.connectionId } : {}) }).then(() => undefined);
            },
            get lobbyState() {
                return lobbyState;
            },
            setLobbyState(next) {
                if (ended) return Promise.reject(bridgeError(errors.SESSION_ENDED));
                if (next !== 'open' && next !== 'closed') return Promise.reject(bridgeError(errors.INVALID_PARAMS));
                return call('multiplayer', 'setLobbyState', { sessionId, lobbyState: next }).then(() => undefined);
            },
            send(payload) {
                if (ended) return Promise.reject(bridgeError(errors.SESSION_ENDED));
                if (isBytes(payload)) {
                    if (payload.length > MAX_PAYLOAD_BYTES) return Promise.reject(bridgeError(errors.INVALID_PARAMS));
                    return call('multiplayer', 'send', { sessionId, payload: toBase64(payload), binary: true }).then(() => undefined);
                }
                if (typeof payload !== 'string' || utf8Length(payload) > MAX_PAYLOAD_BYTES) {
                    return Promise.reject(bridgeError(errors.INVALID_PARAMS));
                }
                return call('multiplayer', 'send', { sessionId, payload }).then(() => undefined);
            },
            getServerTimestampMs: () => Date.now() - clockSkewMs,
            onMessages: callback => listen(messageListeners, () => ended, callback),
            takeMessages() {
                const messages = buffered;
                buffered = [];
                return messages;
            },
            onPresence: callback => listen(presenceListeners, () => ended, callback),
            onDisconnect: callback => listen(disconnectListeners, () => ended, callback),
            onHostChanged: callback => listen(hostListeners, () => ended, callback),
            onLobbyStateChanged: callback => listen(lobbyListeners, () => ended, callback),
            leave() {
                if (left) return left;
                const wasLive = !ended;
                end();
                left = wasLive ? call('multiplayer', 'leave', { sessionId }).then(() => undefined, () => undefined) : Promise.resolve();
                return left;
            }
        };
        return { session, receive };
    }

    // Through the SDK's one push listener, which parses the JSON and isolates throwing listeners.
    pushes.add('multiplayer', '*', (push: unknown, event: string) => {
        if (!isObject(push) || typeof push.sessionId !== 'string') return;
        if (early) early.push([event, push as Push]);
        else if (live?.id === push.sessionId) live.state.receive(event, push as Push);
    });

    function startSession(build: (requestId: string) => Record<string, unknown> | null): PendingSession {
        let settled = false;
        let aborted = false;
        let abort: () => void = () => undefined;
        const session = new Promise<Session>((resolve, reject) => {
            const fail = (code: string) => {
                settled = true;
                reject(bridgeError(code));
            };
            const requestId = `${prefix}-${requestCount + 1}`;
            const params = build(requestId);
            if (!params) {
                fail(errors.INVALID_PARAMS);
                return;
            }
            if (busy) {
                fail(errors.ALREADY_IN_SESSION);
                return;
            }

            requestCount++;
            busy = true;
            const queue: [string, Push][] = [];
            early = queue;
            const stopQueueing = () => {
                if (early === queue) early = null;
            };
            abort = () => {
                aborted = true;
                busy = false;
                stopQueueing();
                fail(errors.ABORTED);
                call('multiplayer', 'abort', { requestId }).catch(() => undefined);
            };
            call<JoinReply>('multiplayer', 'createSession', params).then((reply) => {
                if (!isObject(reply) || typeof reply.sessionId !== 'string') throw bridgeError(errors.INTERNAL);
                if (aborted) {
                    // The join won the race with abort(): don't leave an orphaned seat behind.
                    call('multiplayer', 'leave', { sessionId: reply.sessionId }).catch(() => undefined);
                    return;
                }
                const state = makeSession(reply);
                live = { id: reply.sessionId, state };
                settled = true;
                resolve(state.session);
                // Replay after the caller's `await` has run, so listeners it registers right away see the
                // held pushes. Pushes keep queueing behind them until then, which preserves arrival order.
                setTimeout(() => {
                    stopQueueing();
                    for (const [event, push] of queue) {
                        if (push.sessionId === reply.sessionId) state.receive(event, push);
                    }
                }, 0);
            }).catch((error: Error) => {
                if (aborted) return;
                busy = false;
                stopQueueing();
                fail(error.message);
            });
        });
        return {
            session,
            abort() {
                if (!settled) abort();
            }
        };
    }

    const startAction = (action: MultiplayerAction, fields: Record<string, unknown> | null = {}) => startSession(
        requestId => (fields ? { requestId, action, ...fields } : null)
    );

    return {
        getActions(): Promise<ActionsResult> {
            return call<{ actions?: unknown }>('multiplayer', 'getActions', {}).then((reply) => {
                if (!isObject(reply) || !Array.isArray(reply.actions)) throw bridgeError(errors.INTERNAL);
                return { actions: reply.actions.filter(a => ACTIONS.includes(a)) as MultiplayerAction[] };
            });
        },
        joinInvitation: () => startAction('joinInvitation'),
        resume: () => startAction('resume'),
        inviteFriends(options: InviteFriendsOptions): PendingSession {
            const invite = validInvite(options) ? { minPlayers: options.min, maxPlayers: options.max } : null;
            return startAction('inviteFriends', invite && { invite });
        },
        findPublicMatch(options: FindPublicMatchOptions): PendingSession {
            const matchmaking = toMatchmaking(options);
            return startAction('findPublicMatch', matchmaking ? { matchmaking } : null);
        }
    };
}
