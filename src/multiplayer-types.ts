// Copyright © 2026 Snap Inc.
// SPDX-License-Identifier: MIT

/**
 * How the matchmaker fills a session. `'open'` (the default): the session starts at `minPlayers`, and the
 * matchmaker adds players while it is below `targetPlayers`, also to refill the slot of a player who leaves.
 * `'classic'`: the server's default for the lens, which takes no players after the session forms.
 */
export type LobbyMode = 'open' | 'classic';

/** The gate of an open lobby: while `'closed'`, the matchmaker adds no players. */
export type LobbyState = 'open' | 'closed';

/** What the lens can start right now. See `getActions()`. */
export type MultiplayerAction = 'joinInvitation' | 'resume' | 'inviteFriends' | 'findPublicMatch';

/** The reply of `getActions()`. The object leaves room for more fields later. */
export interface ActionsResult {
    /** Actions Snapchat offers now. A value this SDK does not know is left out. */
    actions: MultiplayerAction[];
}

/** Player limits for `inviteFriends()`: integers that include the local player, 1 ≤ `min` ≤ `max` ≤ 64, `max` ≥ 2. */
export interface InviteFriendsOptions {
    min: number;
    max: number;
}

/**
 * Player counts for `findPublicMatch()`: integers, 1 ≤ `min` ≤ `target` ≤ `max` ≤ 64, `max` ≥ 2.
 * `max` defaults to `target`.
 */
export interface FindPublicMatchOptions {
    min: number;
    target: number;
    max?: number;
    /** Defaults to `'open'`. */
    lobbyMode?: LobbyMode;
}

/** One user in a session. A plain frozen object; the same user is the same object for the session's lifetime. */
export interface SessionUser {
    readonly userId: string;
    /** Unique per connection; one user rejoining gets a new one. */
    readonly connectionId: string;
    readonly displayName: string;
    /**
     * Server time at which this user joined, in ms. Devices can disagree by ~100 ms: a user's own value can read
     * earlier than what peers see for it. Don't rely on join order between users who joined close together, e.g.
     * to pick an authority; lowest `connectionId` is consistent on every device.
     */
    readonly joinServerTimeMs: number;
    /**
     * Opaque handle for this player's Bitmoji, issued by the host for this session: pass the user itself as the
     * target, `bitmoji.get3DAvatar(user)` or `bitmoji.get2DAvatar({ ...user, size })`. Never store or parse it.
     * Absent on hosts that don't serve players' Bitmoji, where passing the user rejects `ERR_INVALID_PARAMS`.
     */
    readonly avatar?: string;
}

interface MessageBase {
    /** The roster entry for the sender, or the user native sent if the sender is no longer in the roster. */
    readonly sender: SessionUser;
    /** Server time the sender sent it, in ms. */
    readonly sentServerTimeMs: number;
}

/** Sent with `send(string)`. */
export interface TextMessage extends MessageBase {
    readonly binary: false;
    /** UTF-8 string as the sender sent it. */
    readonly payload: string;
}

/** Sent with `send(Uint8Array)`. */
export interface BinaryMessage extends MessageBase {
    readonly binary: true;
    /** The bytes as the sender sent them. */
    readonly payload: Uint8Array;
}

/** An incoming message; check `binary` to narrow `payload`. */
export type Message = TextMessage | BinaryMessage;

export interface PresenceEvent {
    joined: SessionUser[];
    left: SessionUser[];
}

export interface HostChangedEvent {
    /** The new host, or `null` if the session no longer has one. */
    host: SessionUser | null;
    /** The host before, or `null` if there was none. */
    previous: SessionUser | null;
}

export interface LobbyStateChangedEvent {
    /** The new gate; `lobbyState` is already updated. */
    lobbyState: LobbyState;
    /** The gate before, or `null` if the session had none yet. */
    previous: LobbyState | null;
}

export interface DisconnectEvent {
    /** `ERR_NETWORK`, `ERR_SESSION_TERMINATED` or `ERR_INTERNAL`. */
    code: string;
}

/** A join in progress. */
export interface PendingSession {
    /**
     * Resolves once the session is joined. Rejects `ERR_NO_MATCH`, `ERR_SERVICE_UNAVAILABLE`,
     * `ERR_JOIN_RESTRICTED`, `ERR_ALREADY_IN_SESSION`, `ERR_ABORTED`, `ERR_ACTION_NOT_SUPPORTED`,
     * `ERR_INVITE_CANCELLED`, `ERR_INVITE_PLAYER_LIMIT_EXCEEDED`, `ERR_INVALID_PARAMS` or `ERR_INTERNAL`.
     */
    readonly session: Promise<Session>;
    /** Cancels this join or matchmaking search; `session` rejects `ERR_ABORTED`. No-op once settled. */
    abort(): void;
}

/** A joined session. Connected until `leave()` or a disconnect. */
export interface Session {
    /** This device's user. */
    readonly localUser: SessionUser;
    /** Everyone in the session, including the local user; replaced on presence changes. Order unspecified. */
    readonly users: readonly SessionUser[];
    /**
     * The session host: the first joiner, then whoever is elected when the host leaves.
     * It is the same user on every device, so a lens can use it as its authority. `null` where the platform doesn't report
     * a host yet; derive an authority from `users` there, e.g. the lowest `connectionId`.
     */
    readonly host: SessionUser | null;
    /** Whether this device's user is the host. */
    readonly isHost: boolean;
    /**
     * Requests that `user` become the host, or that one be picked when `user` is omitted. Resolves once native
     * accepts the request; the change itself arrives through `onHostChanged`. Development sessions only: on a
     * published Lens it does nothing. Rejects `ERR_INVALID_PARAMS` or `ERR_SESSION_ENDED`.
     */
    requestHostSwitch(user?: SessionUser): Promise<void>;
    /**
     * The gate of an open lobby, or `null` until it is confirmed. It stays `null` in a classic session.
     */
    readonly lobbyState: LobbyState | null;
    /**
     * Requests that the gate of an open lobby be opened or closed. Session host only. Resolves once native accepts the
     * request; the new gate arrives through `onLobbyStateChanged`, so change the UI there. Players the matchmaker
     * sent before a close can still arrive for a few seconds. Rejects `ERR_INVALID_PARAMS` (not the host, not an
     * open lobby, or a bad value) or `ERR_SESSION_ENDED`.
     */
    setLobbyState(lobbyState: LobbyState): Promise<void>;
    /**
     * Broadcasts to every other user: a UTF-8 string (receivers get a `TextMessage`) or a `Uint8Array` (receivers
     * get a `BinaryMessage`), of at most 96 KiB either way. Resolves once native accepts it, not on delivery.
     * Rejects `ERR_INVALID_PARAMS` or `ERR_SESSION_ENDED`.
     */
    send(payload: string | Uint8Array): Promise<void>;
    /**
     * Server time estimate in ms: the local clock corrected by the latest offset the host reported (at join, and
     * again whenever the time sync moves it).
     */
    getServerTimestampMs(): number;
    /** Batches of incoming messages, in arrival order. Every listener gets every batch. Returns an unsubscribe function. */
    onMessages(callback: (messages: Message[]) => void): () => void;
    /** Drains messages that arrived while no `onMessages` listener was registered. */
    takeMessages(): Message[];
    /** Users joined or left; `users` is already updated. Returns an unsubscribe function. */
    onPresence(callback: (event: PresenceEvent) => void): () => void;
    /**
     * The host moved; `host` is already updated. Native delivers moves in order. A move caused by the host
     * leaving can arrive just before or after that `onPresence`. Returns an unsubscribe function.
     */
    onHostChanged(callback: (event: HostChangedEvent) => void): () => void;
    /**
     * A new gate was confirmed; `lobbyState` is already updated. A repeat of the same gate is not delivered.
     * Returns an unsubscribe function.
     */
    onLobbyStateChanged(callback: (event: LobbyStateChangedEvent) => void): () => void;
    /**
     * The session ended without `leave()`. The session is dead. Reopening the lens within a short window (seconds, set by
     * Snapchat) can `resume()` it; later calls start a new session.
     * Returns an unsubscribe function.
     */
    onDisconnect(callback: (event: DisconnectEvent) => void): () => void;
    /** Leaves the session and removes every listener. Idempotent and never rejects. `resume()` does not return to it afterwards. */
    leave(): Promise<void>;
}

/** Realtime sessions. Native owns credentials and matchmaking UI. */
export interface MultiplayerAPI {
    /**
     * Says what the lens can start now. It joins nothing. Call it again after a join fails or `leave()` returns:
     * the list changes with the state of the invite and of the session the player left.
     * Rejects `ERR_INTERNAL`.
     */
    getActions(): Promise<ActionsResult>;
    /**
     * Joins the session of the invite message the player tapped. When that match is gone,
     * `session` rejects `ERR_NO_MATCH` and the next `getActions()` no longer lists `joinInvitation`.
     * Rejects `ERR_NO_MATCH`, `ERR_ALREADY_IN_SESSION` or `ERR_ACTION_NOT_SUPPORTED`.
     */
    joinInvitation(): PendingSession;
    /**
     * Returns to the session the player is still in after the lens closed without `leave()`.
     * `leave()` ends that right: it is never offered after it. Rejects `ERR_NO_MATCH`,
     * `ERR_ALREADY_IN_SESSION` or `ERR_ACTION_NOT_SUPPORTED`.
     */
    resume(): PendingSession;
    /**
     * Opens Snapchat's invite flow; once the player sends the invite, Snapchat joins the new friends session.
     * No matchmaker adds players. Rejects `ERR_INVITE_CANCELLED` (the player left the invite flow),
     * `ERR_INVITE_PLAYER_LIMIT_EXCEEDED` (the requested player range exceeds the limit Snapchat allows for invites), `ERR_INVALID_PARAMS`
     * (`min` or `max` is missing, or `max` < `min`), `ERR_ALREADY_IN_SESSION` or `ERR_ACTION_NOT_SUPPORTED`.
     */
    inviteFriends(options: InviteFriendsOptions): PendingSession;
    /**
     * Joins a matched session through matchmaking. Snapchat sends no invite for it, and the call ignores any
     * invite and any session left open. Rejects `ERR_INVALID_PARAMS`, `ERR_ALREADY_IN_SESSION`,
     * `ERR_ACTION_NOT_SUPPORTED` and the matchmaking errors listed on {@link PendingSession.session}.
     */
    findPublicMatch(options: FindPublicMatchOptions): PendingSession;
}
