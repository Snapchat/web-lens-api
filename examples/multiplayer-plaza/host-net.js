// Copyright © 2026 Snap Inc.
// SPDX-License-Identifier: MIT
//
// HostNet: host-authoritative netcode on snapchat.multiplayer, kept beside the page with ticker.js (a lens may only load its own files).
//
// Roles. The authority is session.host, or, where the platform reports no host, a sticky
// lowest connectionId: the client already sending snapshots stays the authority while it's here, so a newcomer
// whose id sorts first doesn't take over. Only the authority simulates. It broadcasts:
//   - a binary snapshot (send of a Uint8Array) `snapHz` times a second, from `encodeSnapshot()`: the whole world, so any
//     client can take over from the last one it got;
//   - a JSON `meta` message, on change and every `metaEveryMs`: who holds which slot, and the stashed state of
//     players who left (`away`), so a new authority has both.
// Everyone sends JSON `in` messages from `getInput()` `inputHz` times a second (only on change, and every 500 ms),
// and every client tracks every input, so when the authority moves the new one carries on without a handshake.
//
// Slots. The authority gives each user a stable slot. When a user leaves, `onSlotLeft` may return state to stash
// under their key (userId plus displayName); when they rejoin, `onSlotJoined` gets it back. Every client hears of
// slot changes in `onSlotsChanged` (the authority from its own slots, the rest from meta): color players by slot
// there, and every device agrees.
//
// The loop runs on a worker's clock (ticker.js): a page that isn't visible (a tab in the background)
// has its own timers clamped to about once a second, which would stall the authority's simulation for everyone.
//
//   const net = HostNet.create({ tickHz, snapHz, onAuthorityTick(dt), encodeSnapshot(), onSnapshot(bytes), ... });
//   net.start();  // after snapchat.init(): joins, and rejoins on `net.join()`
//
// Joining. A join asks `getActions()` what Snapchat offers. With `chooseAction`, the game decides how to start, and
// on a fresh open this is the order:
//   1. `joinInvitation` is listed (the player tapped an invite): it joins at once.
//   2. Otherwise `inviteFriends` is listed (and `invite` is given, { minPlayers, maxPlayers }): it starts at once, and
//      Snapchat's invite flow opens.
//   3. Otherwise every listed action is a button: `chooseAction(offered, why)` gets the offered actions ('resume',
//      'findPublicMatch' with `matchmaking` ({ minPlayers, maxPlayers, targetPlayers? }, passed on as { min,
//      target, max }; no target means minPlayers, so the matchmaker adds nobody), and 'inviteFriends') and returns
//      the one the player chose. Even a single action is a button. A game that wants to join a match at once can
//      call `findPublicMatch()` itself when it is listed, instead of showing the button.
// After a failed join, a dismissed invite flow and every disconnect, nothing starts by itself: `chooseAction` is asked
// again with every listed action, from a fresh getActions(), and `why` says what happened ({ action, code }; action
// is null for a disconnect). A gone invite or a closed resume window is no longer listed. Snapchat shows its own
// progress while it searches.
// Without `chooseAction` (a bot, an agent), the first of joinInvitation, resume, then findPublicMatch starts, and
// inviteFriends is never used. A search that finds nobody (ERR_NO_MATCH), or an invite or session that is gone, looks
// again after a second; the next getActions() no longer lists a gone one.
// Nothing usable offered: the join fails with ERR_ACTION_NOT_SUPPORTED.
// Cancel. Snapchat shows no cancel button of its own while a join runs, so the game needs one: `onPending({ action })` fires
// when the start is under way (show the button), and `net.cancel()` aborts it. The join then fails with ERR_ABORTED:
// with `chooseAction` the choice comes back with `why` = { action, code: 'ERR_ABORTED' }; without it, nothing starts
// again by itself unless `retryJoinMs` is set.
//
// Open lobby. A matchmade session is an open lobby unless `matchmaking.lobbyMode` is 'classic': it starts at
// minPlayers and the matchmaker adds players, mid-game too, while it is below targetPlayers (give one: without it
// nobody is added). A game whose rounds a newcomer can't join gives `lobbyOpen()`: the session host keeps the gate
// where it says, every tick (a new host takes it over), so searchers go elsewhere while a round runs.
//
// Leave. `net.leave()` is for a player who chooses to leave in the game: it calls session.leave() and fires no
// onDisconnected. Nothing starts again until the game calls `net.join()`. That `join()` is a fresh open, so it follows
// the order under "Joining": if the player came from an invite and `joinInvitation` is still listed, it joins that
// invite again. A game that wants the player to choose where to go next shows its own buttons and starts that action
// itself (`net.session` is null after a leave). Do not call session.leave() yourself: HostNet would not know, and a
// later join would not work.
//
// Messages a game sends itself (net.send) must not use the types 'in' or 'meta'; they arrive in onMessage.
//
// Smooth drawing. Never draw straight from simulation state: the loop ticks at tickHz, frames come at the
// display's rate, and something drawn where the last tick left it steps unevenly (jitter), the camera on it too.
//   - What arrives in snapshots is drawn from a buffer, some time back, between two snapshots (the game's own).
//   - What this device simulates (its own player, the camera on it, and on the authority everything it runs) is
//     drawn between its last two ticks, one tick back, with a smoother:
//       const smooth = net.smoother({ angles: ['h'], snapDist: 5 });
//       // every tick, after stepping:   smooth.track(id, obj)   (copies the fields it blends)
//       // every frame:                  const p = smooth.get(id, obj)   ({ x, y, z, h } between ticks)
//       // a teleport or respawn:        smooth.snap(id)   (or any move longer than snapDist)
//   For snapshots without a buffer of the game's own, HostNet.interpolator keeps one per object:
//       const remote = HostNet.interpolator({ delayMs: 150, angles: ['h'] });
//       // per snapshot:   remote.add(id, obj, t)   (t: when the sender had it, on the sender's clock; see below)
//       // every frame:    const p = remote.get(id, obj)   (delayMs behind the newest)
//   Stamp snapshots with the sender's time (performance.now() or serverNow() there): messages arrive in clumps,
//   so arrival times would bunch them up. Clocks needn't agree across devices (serverNow() doesn't, by ~100 ms):
//   the buffer maps each sender's clock onto ours from the quickest arrival it has seen.


(() => {
    const noop = () => undefined;

    const nameOf = u => (u && u.displayName) || (u ? `player ${u.connectionId.slice(0, 4)}` : '?');
    const keyOf = u => `${u.userId}|${u.displayName}`;

    /**
     * What a join starts, from what `getActions()` lists (see "Joining" above). Pure: it reads nothing but its arguments.
     * Returns `{ action }` to start at once, or `{ offered }` for the game's `chooseAction` to pick from, every listed
     * action being a button. Throws ERR_ACTION_NOT_SUPPORTED when nothing usable is listed.
     * @param {string[]} actions - What `getActions()` listed.
     * @param {object} o
     * @param {boolean} o.fresh - A fresh open. False after a failed join or a disconnect: nothing starts by itself then.
     * @param {object | null} o.matchmaking - The game's `matchmaking` option, or null.
     * @param {object | null} o.invite - The game's `invite` option, or null.
     * @param {boolean} o.hasChooser - The game gave a `chooseAction`.
     * @returns {{action: string} | {offered: string[]}}
     */
    function entryChoice(actions, { fresh, matchmaking, invite, hasChooser }) {
        const canSearch = !!matchmaking && actions.includes('findPublicMatch');
        const canInvite = hasChooser && !!invite && actions.includes('inviteFriends');
        // The player just tapped an invite: no questions asked.
        if (fresh && actions.includes('joinInvitation')) return { action: 'joinInvitation' };
        // With no invite to join, the player opened the lens to invite friends: Snapchat's invite flow opens.
        if (fresh && canInvite) return { action: 'inviteFriends' };
        const offered = [actions.includes('resume') && 'resume', canSearch && 'findPublicMatch', canInvite && 'inviteFriends'].filter(Boolean);
        if (!offered.length) throw new Error('ERR_ACTION_NOT_SUPPORTED');
        // Every listed action is a button, even a single one. To join a match at once instead, a game calls
        // findPublicMatch() itself when it is listed. Without a chooser (a bot, an agent) the first one starts.
        return hasChooser ? { offered } : { action: offered[0] };
    }

    /**
     * Creates a client. Call start() on it after snapchat.init().
     * @param {object} o - Settings and callbacks, all optional.
     * @param {number} [o.tickHz] - Loop rate. Default 30.
     * @param {number} [o.snapHz] - Snapshot rate, as authority. Default 15.
     * @param {number} [o.inputHz] - Input send rate. Default 12.
     * @param {number} [o.metaEveryMs] - Meta resend interval, as authority. Default 1000.
     * @param {number} [o.maxSlots] - Users past this many get no slot. Default 64.
     * @param {boolean} [o.ignoreHost] - Ignore session.host, to try the no-host fallback.
     * @param {{minPlayers: number, maxPlayers: number, targetPlayers?: number, lobbyMode?: 'open' | 'classic'}}
     * - [o.matchmaking] - Find players with the platform's matchmaker (see Joining and Open lobby above).
     * @param {() => boolean} [o.lobbyOpen] - Whether the open lobby should take players now. Default: always.
     * @param {number} [o.retryJoinMs] - Rejoin this long after a failed join or a disconnect (unattended runs).
     * @param {string} [o.tickerUrl] - The ticker worker. Default './ticker.js'.
     * @param {string} [o.logTag] - Prefix for console lines. Default 'hostnet'.
     * @param {(dt: number) => void} [o.onAuthorityTick] - As authority, after the slots are synced: simulate `dt` s.
     * @param {(dt: number) => void} [o.onTick] - Every tick, on every client, after onAuthorityTick. Ticks (and onAuthorityTick) run
     * only while the client is in a session: nothing ticks on a practice screen before a join, so run that yourself.
     * @param {() => Uint8Array | null} [o.encodeSnapshot] - As authority: the world, or null for nothing yet.
     * @param {(bytes: Uint8Array, from: string) => void} [o.onSnapshot] - A snapshot from the current authority.
     * @param {(bytes: Uint8Array, from: string) => void} [o.onBinary] - Any other binary message (from a client that
     * isn't the authority, or to the authority).
     * @param {(bytes: Uint8Array) => boolean} [o.claimsAuthority] - Without a session host, whether a binary message
     * claims the authority role, as a snapshot does. Default: every binary message.
     * @param {(info: {amAuthority: boolean}) => void} [o.onRoleChanged] - This client became, or stopped being, the
     * authority.
     * @param {(connectionId: string) => void} [o.onAuthorityMoved] - The authority is now another client (snapshots from
     * the new one may restart their ticks).
     * @param {() => object} [o.getInput] - This client's input, sent as `{ t: 'in', ...input }`.
     * @param {() => object} [o.metaExtra] - More fields for `meta`.
     * @param {(body: object) => void} [o.onMeta] - A meta from the authority, after slots and away are applied.
     * @param {(slot: number, entry: object) => any} [o.onSlotLeft] - As authority: a user left; return state to stash.
     * @param {(slot: number, entry: object, stashed: any) => void} [o.onSlotJoined] - As authority: a user got a slot.
     * @param {(slots: Map<number, object>) => void} [o.onSlotsChanged] - On every client: who holds which slot changed
     * (or a client got its first meta). Anything drawn per player by slot (a color) is set here.
     * @param {(from: number, to: number) => void} [o.onSlotHandover] - As authority: a rejoin got its new slot before its
     * old connection left: move what the old slot held.
     * @param {(body: object, from: string, message: object) => void} [o.onMessage] - Any other JSON message.
     * @param {{minPlayers: number, maxPlayers: number}} [o.invite] - Limits for inviteFriends (used with chooseAction).
     * @param {(offered: string[], why: {action: string | null, code: string} | null) => Promise<string> | string} [o.chooseAction] -
     * The player picks how to start: `offered` is some of 'resume', 'findPublicMatch', 'inviteFriends'; `why` is the
     * failed action and error code (or a disconnect: action null) that brings the choice back, else null. Return one
     * of `offered`. Left out, the game never asks (see Joining).
     * @param {(info: {matchmaking: boolean}) => void} [o.onJoining] - A join started (a matchmaking search, or not).
     * @param {(info: {action: string}) => void} [o.onPending] - The chosen action is under way: a search, an invite or a
     * resume that `cancel()` can abort. Show a Cancel button here, and hide it in onJoined and onJoinFailed.
     * @param {(error: Error) => void} [o.onJoinFailed] - A join failed (retried after retryJoinMs, if set).
     * @param {(session: object) => void} [o.onJoined] - Reset the game's world here.
     * @param {(code: string) => void} [o.onDisconnected] - The session ended without a leave.
     * @param {(change: {joined: object[], left: object[]}) => void} [o.onPresence] - Users joined or left.
     * @param {(change: {host: object, previous: object | null}) => void} [o.onHostChanged] - The session host changed.
     * @returns {object} The client: start(), join(), send(), and its state (session, amAuthority, slots, …).
     */
    function create(o) {
        const opt = {
            tickHz: 30,
            snapHz: 15,
            inputHz: 12,
            metaEveryMs: 1000,
            maxSlots: 64,
            ignoreHost: false,
            retryJoinMs: 0,
            tickerUrl: './ticker.js',
            logTag: 'hostnet',
            ...o
        };
        const cb = name => opt[name] || noop;
        const FALLBACK_GRACE_MS = 1500;

        let session = null;
        let joining = false;
        let pending = null; // the PendingSession of the start under way, for cancel()
        let cancelWanted = false; // cancel() came before the pending session existed
        let leaveWanted = false; // leave() aborted a join under way: nothing starts again by itself
        let amAuthority = false;
        let fallbackAuth = '';
        let joinedAt = 0;
        let lastAuth = '';
        let metaDirty = true;
        let lastMetaSent = 0;
        let lastSnapAt = 0;
        let lastInputTick = 0;
        let lastSentInput = '';
        let lastInputAt = 0;
        let lastTick = 0;
        let tickCount = 0;
        let tickAt = 0;
        let tickMs = 1000 / opt.tickHz;
        let ticker = null;
        let fallbackTimer = null;
        let retryTimer = null;
        let slotsSeen = ''; // the slots onSlotsChanged last reported
        let lobbyAsk = { state: '', at: -Infinity }; // the last gate this client asked Snapchat for

        const inputs = new Map(); // connectionId → the latest `in` body
        const slots = new Map(); // slot → { conn, name, key }
        const away = new Map(); // player key → stashed state
        const stats = { snapsIn: 0, snapsOut: 0, bytesIn: 0, bytesOut: 0, metaIn: 0, inputsIn: 0, rates: '', lastHostChange: '', takeovers: 0, ticksPerSecond: 0 };
        const ticks = { count: 0, windowStart: performance.now() };

        const me = () => (session ? session.localUser.connectionId : '');
        const sessionHost = () => (session && !opt.ignoreHost ? session.host : null);

        function authority() {
            if (!session) return '';
            if (sessionHost()) return sessionHost().connectionId;
            if (fallbackAuth && session.users.some(u => u.connectionId === fallbackAuth)) return fallbackAuth;
            let lowest = '';
            for (const u of session.users) if (!lowest || u.connectionId < lowest) lowest = u.connectionId;
            return lowest;
        }

        function authoritySource() {
            if (!session) return '';
            if (!sessionHost()) return 'lowest connectionId (no session host here)';
            return 'session host';
        }

        // A snapshot from `from` without a session host: adopt it as the authority if we have none, or if two clients
        // both claim it (joined at once, say) the lower id wins and the other yields.
        function noteFallbackSnapshot(from) {
            if (sessionHost()) return;
            const current = authority();
            if (!fallbackAuth || current !== fallbackAuth || from < current) fallbackAuth = from;
        }

        function checkAuthorityMoved() {
            const auth = authority();
            if (auth === lastAuth) return;
            lastAuth = auth;
            cb('onAuthorityMoved')(auth);
        }

        function updateRole() {
            checkAuthorityMoved();
            let now = !!session && authority() === me();
            // Without a session host, a newcomer first waits a moment for an existing authority's snapshot.
            if (now && !sessionHost() && fallbackAuth !== me()) {
                if (!fallbackAuth && Date.now() - joinedAt < FALLBACK_GRACE_MS) now = false;
                else fallbackAuth = me();
            }
            if (now === amAuthority) return;
            amAuthority = now;
            if (amAuthority) {
                stats.takeovers++;
                metaDirty = true;
                lastSnapAt = 0;
                console.info(`[${opt.logTag}] authority now (${authoritySource()})`);
            }
            cb('onRoleChanged')({ amAuthority });
        }

        // ---- slots -----------------------------------------------------------------------------------------

        // As authority: one slot per user, kept stable, freed when they leave.
        function syncSlots() {
            const present = new Set(session.users.map(u => u.connectionId));
            for (const [slot, s] of [...slots]) {
                if (present.has(s.conn)) continue;
                // A rejoin can beat the old connection's leave: then its new slot is already here, so hand over.
                const back = s.key && [...slots].find(([other, x]) => other !== slot && x.key === s.key && present.has(x.conn));
                if (back) {
                    cb('onSlotHandover')(slot, back[0]);
                    console.info(`[${opt.logTag}] ${s.conn} rejoined: handed slot ${slot} over to ${back[0]}`);
                } else if (s.key) {
                    const stash = cb('onSlotLeft')(slot, s);
                    if (stash !== undefined) away.set(s.key, stash);
                    while (away.size > 32) away.delete(away.keys().next().value);
                } else {
                    cb('onSlotLeft')(slot, s);
                }
                slots.delete(slot);
                metaDirty = true;
            }
            const held = new Set([...slots.values()].map(s => s.conn));
            for (const u of session.users) {
                if (held.has(u.connectionId)) continue;
                let slot = 0;
                while (slots.has(slot)) slot++;
                if (slot >= opt.maxSlots) break;
                const entry = { conn: u.connectionId, name: nameOf(u), key: keyOf(u) };
                slots.set(slot, entry);
                const stashed = away.get(entry.key);
                away.delete(entry.key);
                if (stashed !== undefined) console.info(`[${opt.logTag}] ${entry.conn} rejoined: restoring their state`);
                cb('onSlotJoined')(slot, entry, stashed);
                metaDirty = true;
            }
            // Names can arrive after a user (a sender seen before their join), and the key with them.
            for (const s of slots.values()) {
                const u = session.users.find(x => x.connectionId === s.conn);
                if (u && nameOf(u) !== s.name) {
                    s.name = nameOf(u);
                    s.key = keyOf(u);
                    metaDirty = true;
                }
            }
        }

        function noteSlots() {
            const seen = [...slots].map(([slot, s]) => `${slot}:${s.conn}`).sort().join(',');
            if (seen === slotsSeen) return;
            slotsSeen = seen;
            cb('onSlotsChanged')(slots);
        }

        function sendMeta() {
            lastMetaSent = Date.now();
            metaDirty = false;
            const players = [...slots].map(([slot, s]) => ({ slot, c: s.conn, n: s.name, key: s.key }));
            send({ ...cb('metaExtra')(), t: 'meta', players, away: [...away] });
        }

        function applyMeta(body) {
            if (!Array.isArray(body.players)) return;
            slots.clear();
            for (const p of body.players) {
                if (typeof p.slot === 'number' && typeof p.c === 'string') {
                    slots.set(p.slot, { conn: p.c, name: String(p.n || ''), key: typeof p.key === 'string' ? p.key : '' });
                }
            }
            away.clear();
            if (Array.isArray(body.away)) for (const [k, v] of body.away) if (typeof k === 'string') away.set(k, v);
            noteSlots();
            cb('onMeta')(body);
        }

        // ---- messages --------------------------------------------------------------------------------------

        function onMessages(messages) {
            checkAuthorityMoved();
            for (const m of messages) {
                const from = m.sender.connectionId;
                if (m.binary) {
                    stats.bytesIn += m.payload.length;
                    if (!sessionHost() && from !== me() && (!opt.claimsAuthority || opt.claimsAuthority(m.payload))) {
                        noteFallbackSnapshot(from);
                        updateRole();
                    }
                    // Only the current authority's world counts; a late snapshot from a former one is dropped.
                    if (from !== authority() || amAuthority) {
                        cb('onBinary')(m.payload, from);
                        continue;
                    }
                    stats.snapsIn++;
                    try {
                        cb('onSnapshot')(m.payload, from);
                    } catch (e) {
                        console.warn(`[${opt.logTag}] bad snapshot: ${e && e.message}`); // truncated or garbled
                    }
                    continue;
                }
                let body;
                try {
                    body = JSON.parse(m.payload);
                } catch (_) {
                    continue;
                }
                if (!body || typeof body !== 'object') continue;
                if (body.t === 'in') {
                    stats.inputsIn++;
                    inputs.set(from, body);
                } else if (body.t === 'meta') {
                    // Only an authority sends meta: without a session host, it claims the role as a snapshot does.
                    if (!sessionHost() && from !== me()) {
                        noteFallbackSnapshot(from);
                        updateRole();
                    }
                    if (from === authority() && !amAuthority) {
                        stats.metaIn++;
                        applyMeta(body);
                    }
                } else {
                    cb('onMessage')(body, from, m);
                }
            }
        }

        function send(body) {
            if (!session) return Promise.resolve();
            return session.send(JSON.stringify(body)).catch(noop);
        }

        // ---- the loop --------------------------------------------------------------------------------------

        function loop() {
            const t = performance.now();
            ticks.count++;
            if (t - ticks.windowStart >= 1000) {
                stats.ticksPerSecond = Math.round((ticks.count * 1000) / (t - ticks.windowStart));
                ticks.count = 0;
                ticks.windowStart = t;
            }
            const dt = Math.min(lastTick ? (t - lastTick) / 1000 : 1 / opt.tickHz, 1);
            lastTick = t;
            if (tickAt) tickMs = Math.min(200, Math.max(5, t - tickAt));
            tickAt = t;
            tickCount++;
            updateRole();
            if (!session) return;
            syncLobby();
            if (amAuthority) {
                syncSlots();
                noteSlots();
                cb('onAuthorityTick')(dt);
                if (metaDirty || Date.now() - lastMetaSent > opt.metaEveryMs) sendMeta();
                if (opt.encodeSnapshot && t - lastSnapAt >= 1000 / opt.snapHz - 2) {
                    lastSnapAt = t;
                    const bytes = opt.encodeSnapshot();
                    // Nothing to send yet (a game still setting up): no snapshot.
                    if (bytes) {
                        stats.snapsOut++;
                        stats.bytesOut += bytes.length;
                        session.send(bytes).catch(noop);
                    }
                }
            }
            cb('onTick')(dt);
            if (opt.getInput && t - lastInputTick >= 1000 / opt.inputHz - 2) {
                lastInputTick = t;
                const msg = JSON.stringify({ ...opt.getInput(), t: 'in' });
                // Resend now and then: a newcomer missed it.
                if (msg !== lastSentInput || Date.now() - lastInputAt >= 500) {
                    lastSentInput = msg;
                    lastInputAt = Date.now();
                    session.send(msg).catch(noop);
                }
            }
        }

        function startLoop() {
            if (ticker || fallbackTimer) return;
            try {
                ticker = new Worker(opt.tickerUrl);
                ticker.onmessage = loop;
                ticker.onerror = () => {
                    ticker = null;
                    fallbackTimer = fallbackTimer || setInterval(loop, 1000 / opt.tickHz);
                };
                ticker.postMessage({ hz: opt.tickHz });
            } catch (_) {
                fallbackTimer = setInterval(loop, 1000 / opt.tickHz);
            }
        }

        let rateWindow = { t: Date.now(), snapsIn: 0, snapsOut: 0, bytesIn: 0, bytesOut: 0 };
        setInterval(() => {
            const dt = (Date.now() - rateWindow.t) / 1000;
            const r = k => ((stats[k] - rateWindow[k]) / dt).toFixed(0);
            stats.rates = amAuthority ? `out ${r('snapsOut')} snaps/s, ${r('bytesOut')} B/s` : `in ${r('snapsIn')} snaps/s, ${r('bytesIn')} B/s`;
            rateWindow = { t: Date.now(), snapsIn: stats.snapsIn, snapsOut: stats.snapsOut, bytesIn: stats.bytesIn, bytesOut: stats.bytesOut };
        }, 1000);

        // ---- joining ---------------------------------------------------------------------------------------

        function retryJoin() {
            if (!opt.retryJoinMs) return;
            clearTimeout(retryTimer);
            retryTimer = setTimeout(join, opt.retryJoinMs);
        }

        // Why the choice is being asked again: the action that failed (null for a disconnect) and its error code.
        let why = null;

        // The SDK call for an action: the pending session to await.
        function startAction(action) {
            const mp = snapchat.multiplayer;
            if (action === 'joinInvitation') return mp.joinInvitation();
            if (action === 'resume') return mp.resume();
            if (action === 'inviteFriends') return mp.inviteFriends({ min: opt.invite.minPlayers, max: opt.invite.maxPlayers });
            const { minPlayers, maxPlayers, targetPlayers, lobbyMode } = opt.matchmaking;
            return mp.findPublicMatch({ min: minPlayers, target: targetPlayers ?? minPlayers, max: maxPlayers, ...(lobbyMode ? { lobbyMode } : {}) });
        }

        async function join() {
            clearTimeout(retryTimer);
            if (joining || session) return;
            joining = true;
            cancelWanted = false;
            leaveWanted = false;
            pending = null;
            const matchmaking = opt.matchmaking || null;
            cb('onJoining')({ matchmaking: !!matchmaking });
            let s;
            let action = null;
            try {
                const { actions } = await snapchat.multiplayer.getActions();
                if (cancelWanted) throw new Error('ERR_ABORTED'); // cancel() or leave() came while we asked
                // Only a fresh open starts something by itself: after a failure or a disconnect `why` is set, and the
                // player chooses again, so a dismissed invite flow does not start again by itself.
                const choice = entryChoice(actions, { fresh: !why, matchmaking, invite: opt.invite || null, hasChooser: !!opt.chooseAction });
                if (choice.offered) {
                    const asked = why;
                    why = null;
                    action = await opt.chooseAction(choice.offered, asked);
                    if (!choice.offered.includes(action)) throw new Error('ERR_INVALID_PARAMS');
                } else {
                    action = choice.action;
                }
                if (cancelWanted) throw new Error('ERR_ABORTED'); // ... or while the player chose
                pending = startAction(action);
                cb('onPending')({ action });
                if (cancelWanted) pending.abort();
                s = await pending.session;
                pending = null;
            } catch (e) {
                joining = false;
                pending = null;
                cb('onJoinFailed')(e);
                if (leaveWanted) return;
                if (opt.chooseAction && action) {
                    // Back to the choice, from a fresh getActions(): a gone invite or a closed resume window is no longer listed.
                    why = { action, code: (e && e.message) || 'ERR_INTERNAL' };
                    console.info(`[${opt.logTag}] ${action} failed (${why.code}): asking again`);
                    clearTimeout(retryTimer);
                    retryTimer = setTimeout(join, 0);
                    return;
                }
                if (matchmaking && e && e.message === 'ERR_NO_MATCH') {
                    // Nobody to play with yet, or the invite or session is gone: look again. The next getActions() no
                    // longer lists a gone one, so the join falls back to a public match.
                    console.info(`[${opt.logTag}] no match: searching again`);
                    clearTimeout(retryTimer);
                    retryTimer = setTimeout(join, 1000);
                    return;
                }
                retryJoin();
                return;
            }
            joining = false;
            session = s;
            lobbyAsk = { state: '', at: -Infinity };
            fallbackAuth = '';
            joinedAt = Date.now();
            lastAuth = '';
            amAuthority = false;
            metaDirty = true;
            inputs.clear();
            slots.clear();
            slotsSeen = '';
            away.clear();
            console.info(`[${opt.logTag}] joined as ${me()}; ${s.users.length} users; host ${sessionHost() ? sessionHost().connectionId : 'null'}`);
            cb('onJoined')(s);
            s.onMessages(onMessages);
            onMessages(s.takeMessages());
            s.onPresence((change) => {
                for (const u of change.left) inputs.delete(u.connectionId);
                metaDirty = true;
                cb('onPresence')(change);
            });
            s.onHostChanged((change) => {
                stats.lastHostChange = `${change.previous ? change.previous.connectionId : 'none'} → ${change.host ? change.host.connectionId : 'none'} at ${new Date().toISOString().slice(11, 19)}`;
                console.info(`[${opt.logTag}] host changed: ${stats.lastHostChange}`);
                cb('onHostChanged')(change);
                updateRole();
            });
            s.onDisconnect(({ code }) => {
                if (session !== s) return;
                session = null;
                const was = amAuthority;
                amAuthority = false;
                if (was) cb('onRoleChanged')({ amAuthority: false });
                console.warn(`[${opt.logTag}] disconnected: ${code}`);
                cb('onDisconnected')(code);
                if (opt.chooseAction) {
                    why = { action: null, code };
                    clearTimeout(retryTimer);
                    retryTimer = setTimeout(join, 0);
                } else {
                    retryJoin();
                }
            });
            updateRole();
        }

        // As the session host of an open lobby: keeps the gate where lobbyOpen() says. Snapchat confirms a change
        // with a lobby push, so an ask isn't repeated for a while; one that fails is retried later.
        function syncLobby() {
            if (!opt.lobbyOpen || !session.lobbyState || !session.isHost) return;
            const want = opt.lobbyOpen() ? 'open' : 'closed';
            const now = performance.now();
            if (want === session.lobbyState || (lobbyAsk.state === want && now - lobbyAsk.at < 3000)) return;
            lobbyAsk = { state: want, at: now };
            const s = session;
            console.info(`[${opt.logTag}] lobby ${s.lobbyState} → ${want}`);
            s.setLobbyState(want).catch(e => console.warn(`[${opt.logTag}] setLobbyState(${want}) failed: ${e && e.message}`));
        }

        // How far the display is from the last tick to the next: 0 at a tick, 1 a tick's length after it.
        function tickProgress(now = performance.now()) {
            return tickAt ? Math.min(1, Math.max(0, (now - tickAt) / tickMs)) : 1;
        }

        // Draws what this client simulates between its last two ticks (see the top of this file).
        function smoother(so = {}) {
            const keys = so.keys || ['x', 'y', 'z'];
            const angles = so.angles || [];
            const fields = [...keys, ...angles];
            const snapDist = so.snapDist || Infinity;
            const entries = new Map(); // id → { prev, cur, out, tick, snap }
            let sweptAt = 0;
            const copy = (to, from) => {
                for (const f of fields) if (typeof from[f] === 'number') to[f] = from[f];
                return to;
            };
            const dist = (a, b) => {
                let d = 0;
                for (const f of keys) if (typeof a[f] === 'number' && typeof b[f] === 'number') d += (a[f] - b[f]) ** 2;
                return Math.sqrt(d);
            };
            return {
                /**
                 * After a tick's step: the state `id` has now.
                 * @param id
                 * @param state
                 */
                track(id, state) {
                    let e = entries.get(id);
                    if (!e) {
                        e = { prev: copy({}, state), cur: copy({}, state), out: {}, tick: tickCount, snap: false };
                        entries.set(id, e);
                    } else if (e.tick === tickCount) {
                        copy(e.cur, state); // tracked twice in a tick: the later state counts
                        if (e.snap) copy(e.prev, state);
                    } else {
                        copy(e.prev, e.cur); // skipped ticks: it stood still since
                        copy(e.cur, state);
                        if (e.snap || dist(e.prev, e.cur) > snapDist) copy(e.prev, e.cur);
                        e.snap = false;
                        e.tick = tickCount;
                    }
                    if (tickCount - sweptAt > opt.tickHz * 2) {
                        sweptAt = tickCount;
                        for (const [k, x] of entries) if (tickCount - x.tick > opt.tickHz * 2) entries.delete(k);
                    }
                },
                /**
                 * In a frame: `id` between its last two ticks, or `fallback` (and its own fields) if not tracked.
                 * @param id
                 * @param fallback
                 */
                get(id, fallback) {
                    const e = entries.get(id);
                    if (!e) return fallback;
                    const out = fallback ? Object.assign(e.out, fallback) : e.out;
                    if (e.tick !== tickCount) return copy(out, e.cur); // not tracked on the last tick: it's where it was
                    const a = tickProgress();
                    for (const f of keys) if (f in e.cur) out[f] = e.prev[f] + (e.cur[f] - e.prev[f]) * a;
                    for (const f of angles) {
                        if (!(f in e.cur)) continue;
                        let d = e.cur[f] - e.prev[f];
                        while (d > Math.PI) d -= Math.PI * 2;
                        while (d < -Math.PI) d += Math.PI * 2;
                        out[f] = e.prev[f] + d * a;
                    }
                    return out;
                },
                /**
                 * `id` jumped (teleport, respawn): draw it where it lands, from now and on its next track.
                 * @param id
                 */
                snap(id) {
                    const e = entries.get(id);
                    if (!e) return;
                    copy(e.prev, e.cur);
                    e.snap = true;
                },
                delete(id) {
                    entries.delete(id);
                },
                /** Forget everything (a new world, a role change). */
                clear() {
                    entries.clear();
                },
                has: id => entries.has(id)
            };
        }

        // A page that closes is not a leave: the platform notices it and keeps the place open for resume. Call
        // session.leave() only when the player chooses to leave in the game.

        return {
            /** Starts the loop and joins. Call after snapchat.init(). */
            start() {
                startLoop();
                join();
            },
            join,
            /** Aborts the start under way (a search, an invite, a resume). The join then fails with ERR_ABORTED. */
            cancel() {
                if (!joining) return;
                cancelWanted = true;
                if (pending) pending.abort();
            },
            /**
             * Leaves the session for good (the player chose to leave in the game). It fires no onDisconnected and starts
             * nothing by itself: call `join()` to start again. During a join it aborts it, like `cancel()`. With no
             * session it does nothing. Resolves when Snapchat has the leave.
             */
            async leave() {
                clearTimeout(retryTimer);
                const s = session;
                if (!s) {
                    if (joining) leaveWanted = true;
                    this.cancel();
                    return;
                }
                session = null;
                const was = amAuthority;
                amAuthority = false;
                if (was) cb('onRoleChanged')({ amAuthority: false });
                console.info(`[${opt.logTag}] left`);
                await s.leave();
            },
            send,
            get session() {
                return session;
            },
            get amAuthority() {
                return amAuthority;
            },
            /** The open lobby's gate ('open' or 'closed'), or null (not an open lobby, or not confirmed yet). */
            get lobbyState() {
                return session ? session.lobbyState : null;
            },
            get clock() {
                return ticker ? 'worker' : 'setInterval';
            },
            me,
            sessionHost,
            authority,
            authoritySource,
            /** connectionId → the latest `in` body from that client. */
            inputs,
            /** slot → { conn, name, key }: the authority's, or the latest meta's. */
            slots,
            /** player key → stashed state, for players who left. */
            away,
            stats,
            slotOf(conn) {
                for (const [slot, s] of slots) if (s.conn === conn) return slot;
                return -1;
            },
            /** Sends meta with the next tick. */
            markMetaDirty() {
                metaDirty = true;
            },
            /** As authority: sends a snapshot with the next tick, whatever snapHz says (for turn-based games). */
            snapshotSoon() {
                lastSnapAt = 0;
            },
            serverNow: () => (session ? session.getServerTimestampMs() : Date.now()),
            tickProgress,
            smoother,
            /** Ticks run so far. */
            get tickCount() {
                return tickCount;
            }
        };
    }

    /**
     * A snapshot buffer per object: draws each between the two snapshots around a time `delayMs` back, so it
     * moves evenly between snapshots that arrive unevenly. Each object's times are mapped onto performance.now() from
     * the lowest (arrival − sent) seen, drifting up slowly in case the sender's clock runs slow. The delay is at least
     * `delayMs`, and grows to cover the gaps and lateness it sees (delivery comes in bursts), so the draw time
     * stays behind the newest snapshot instead of holding there and jumping.
     * @param {object} [io] - { delayMs = 150, keys = ['x','y','z'], angles = [], snapDist, keepMs = 1000 }.
     */
    function interpolator(io = {}) {
        const delayMs = io.delayMs || 150;
        const keys = io.keys || ['x', 'y', 'z'];
        const angles = io.angles || [];
        const fields = [...keys, ...angles];
        const snapDist = io.snapDist || Infinity;
        const keepMs = Math.max(io.keepMs || 1000, delayMs * 3);
        const entries = new Map(); // id → { samples: [{ t, s }], out, clock, at }
        // One per sender: its clock against ours, and how far back to draw what it sends. Objects from one sender
        // share it, so a newly spawned one is drawn right away, on the delay the others already learned.
        const clocks = new Map(); // sender → { off: arrival − sent, late, gap, delay, lastT }
        let sweptAt = 0;
        function clockOf(sender, now, t) {
            let c = clocks.get(sender);
            if (!c) clocks.set(sender, (c = { off: now - t, late: 0, gap: 0, delay: delayMs, lastT: t }));
            if (t === c.lastT) return c; // more of a snapshot already counted
            const off = now - t;
            if (off < c.off || Math.abs(off - c.off) > 5000) c.off = off;
            else c.off += (off - c.off) * 0.01;
            // How late this one came, beyond the quickest: the recent worst, fading over ~10 s.
            c.late = Math.max(off - c.off, c.late * 0.995);
            if (t > c.lastT) c.gap = c.gap ? c.gap + (Math.min(1000, t - c.lastT) - c.gap) * 0.1 : t - c.lastT;
            c.lastT = Math.max(c.lastT, t);
            // Far enough back to have the next snapshot by then: up quickly, down slowly.
            const want = Math.max(delayMs, c.late + c.gap + 10);
            c.delay += (want - c.delay) * (want > c.delay ? 0.3 : 0.01);
            return c;
        }
        const pick = (from) => {
            const to = {};
            for (const f of fields) if (typeof from[f] === 'number') to[f] = from[f];
            return to;
        };
        const far = (a, b) => {
            let d = 0;
            for (const f of keys) if (f in a && f in b) d += (a[f] - b[f]) ** 2;
            return Math.sqrt(d) > snapDist;
        };
        return {
            delayMs,
            /**
             * A snapshot's state for `id` at time `t` (performance.now() if omitted), on the clock of `sender` (give
             * it when objects come from different devices, as players' own messages do).
             * @param id
             * @param state
             * @param t
             * @param sender
             */
            add(id, state, t = performance.now(), sender = '') {
                const now = performance.now();
                // Objects no snapshot has mentioned for 5 s (gone): forgotten.
                if (now - sweptAt > 1000) {
                    sweptAt = now;
                    for (const [k, x] of entries) if (now - x.at > 5000) entries.delete(k);
                    for (const [k, c] of clocks) if (![...entries.values()].some(x => x.clock === c)) clocks.delete(k);
                }
                let e = entries.get(id);
                if (!e) entries.set(id, (e = { samples: [], out: {}, clock: null, at: now }));
                e.at = now;
                e.clock = clockOf(sender, now, t);
                const s = pick(state);
                if (e.reset) {
                    e.reset = false;
                    e.samples = [];
                }
                const last = e.samples[e.samples.length - 1];
                if (last && t <= last.t) last.s = s; // same time, or out of order: the newer state counts
                else e.samples.push({ t, s });
                // A jump (teleport, respawn) starts the buffer over, so it isn't drawn sliding across.
                if (last && far(last.s, s)) e.samples = [{ t, s }];
                while (e.samples.length > 2 && e.samples[1].t < t - keepMs) e.samples.shift();
            },
            /**
             * `id` delayMs back (or at time `t`, on its senders' clock), or `fallback` if never added.
             * @param id
             * @param fallback
             * @param t
             */
            get(id, fallback, t) {
                const e = entries.get(id);
                if (!e || !e.samples.length) return fallback;
                if (t === undefined) t = performance.now() - e.clock.off - e.clock.delay;
                const out = fallback ? Object.assign(e.out, fallback) : e.out;
                const ss = e.samples;
                let i = ss.length - 1;
                while (i > 0 && ss[i - 1].t > t) i--;
                if (i === 0 || t >= ss[ss.length - 1].t) return Object.assign(out, (t >= ss[ss.length - 1].t ? ss[ss.length - 1] : ss[0]).s);
                const a = ss[i - 1], b = ss[i];
                const f = Math.min(1, Math.max(0, (t - a.t) / (b.t - a.t || 1)));
                for (const k of keys) if (k in b.s) out[k] = a.s[k] + (b.s[k] - a.s[k]) * f;
                for (const k of angles) {
                    if (!(k in b.s)) continue;
                    let d = b.s[k] - a.s[k];
                    while (d > Math.PI) d -= Math.PI * 2;
                    while (d < -Math.PI) d += Math.PI * 2;
                    out[k] = a.s[k] + d * f;
                }
                return out;
            },
            /**
             * Drop `id`'s samples, so its next snapshot is drawn where it lands.
             * @param id
             */
            snap(id) {
                const e = entries.get(id);
                if (e) e.reset = true;
            },
            delete(id) {
                entries.delete(id);
            },
            clear() {
                entries.clear();
                clocks.clear();
            },
            has: id => entries.has(id),
            ids: () => entries.keys(),
            /**
             * Debug: how far back `id` is drawn, ms.
             * @param id
             */
            delayOf: id => (entries.has(id) ? Math.round(entries.get(id).clock.delay) : null)
        };
    }

    /**
     * Debug: how evenly things move on screen. Feed it what a frame draws (`frame(name, {x, y, z})`, once per frame
     * each); `report()` gives, per name, the mean change in speed from one frame to the next over the last ~2 s,
     * relative to the mean speed, while it moves. Near 0 is smooth; stepping on a tick slower than the display reads
     * 0.5 and up. Null while it stands still.
     */
    function motionMeter() {
        const tracks = new Map(); // name → { last, lastT, lastSpeed, rel: [], speeds: [] }
        return {
            frame(name, p, t = performance.now()) {
                let m = tracks.get(name);
                if (!m) tracks.set(name, (m = { last: null, lastT: 0, lastSpeed: -1, rel: [], speeds: [] }));
                const q = { x: p.x || 0, y: p.y || 0, z: p.z || 0 };
                if (m.last && t > m.lastT) {
                    const speed = Math.hypot(q.x - m.last.x, q.y - m.last.y, q.z - m.last.z) / ((t - m.lastT) / 1000);
                    if (m.lastSpeed >= 0) {
                        m.rel.push(Math.abs(speed - m.lastSpeed));
                        m.speeds.push(speed);
                        if (m.rel.length > 120) {
                            m.rel.shift();
                            m.speeds.shift();
                        }
                    }
                    m.lastSpeed = speed;
                }
                m.last = q;
                m.lastT = t;
            },
            report() {
                const out = {};
                for (const [name, m] of tracks) {
                    const mean = m.speeds.reduce((a, b) => a + b, 0) / (m.speeds.length || 1);
                    out[name] = mean < 0.2 ? null : +(m.rel.reduce((a, b) => a + b, 0) / m.rel.length / mean).toFixed(2);
                }
                return out;
            }
        };
    }

    window.HostNet = { create, interpolator, motionMeter, nameOf, keyOf, entryChoice };
})();
