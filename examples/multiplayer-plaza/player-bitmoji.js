// Copyright © 2026 Snap Inc.
// SPDX-License-Identifier: MIT
//
// Which Bitmoji a game asks the host for, for a player in a session.
//
// Every user of a session carries an opaque `avatar` handle (web-lens-api 0.3.0), and the user itself is the target:
// `snapchat.bitmoji.get3DAvatar(user)` and `get2DAvatar({ ...user, size })`. A host that issues no handles leaves
// `avatar` off and the SDK rejects `ERR_INVALID_PARAMS`, never answering with the local player's own. A player with no
// Bitmoji rejects `ERR_INTERNAL`. The game then keeps its default.
//
// A user without an `avatar` handle is refused here, before any call: the SDK's own check only knows full session
// users (with `userId` and `connectionId`), and a call it lets through carries no target, which the host answers with
// the local player's own Bitmoji. A game's synthetic players (a bot is `{ connectionId, displayName }`) land here.
(function () {


    // Rejects for a player who has no handle; the game keeps its default.
    function unavailable() {
        const error = new Error('this player has no Bitmoji handle');
        error.code = 'ERR_PLAYER_BITMOJI_UNAVAILABLE';
        return error;
    }

    // The player's 3D Bitmoji URL (it expires after about 5 minutes: load it at once). `mine` is whether `user` is the
    // local player, who falls back to the call with no target (always the local player's own) if asking by user fails.
    // `quality` is `{ meshQuality, textureQuality }`, passed on both calls.
    async function url3D(user, mine, quality) {
        try {
            if (!mine && !(user && user.avatar)) throw unavailable();
            return (await snapchat.bitmoji.get3DAvatar({ ...user, ...quality })).url;
        } catch (e) {
            if (!mine) throw e;
            console.warn(`my Bitmoji by get3DAvatar(user): ${e.code || e.message}; trying get3DAvatar()`);
            return (await snapchat.bitmoji.get3DAvatar({ ...quality })).url;
        }
    }

    // The player's 2D Bitmoji result, `{ url }`, with the same rules as url3D(). `params` is `{ size, variant }`.
    async function image2D(user, mine, params) {
        try {
            if (!mine && !(user && user.avatar)) throw unavailable();
            return await snapchat.bitmoji.get2DAvatar({ ...user, ...params });
        } catch (e) {
            if (!mine) throw e;
            return snapchat.bitmoji.get2DAvatar(params);
        }
    }

    window.PlayerBitmoji = { url3D, image2D };
})();
