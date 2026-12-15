// Copyright © 2026 Snap Inc.
// SPDX-License-Identifier: MIT
//
// HostNet's clock (host-net.js). A page that isn't visible (a tab in the background, say) has its timers
// clamped to about once a second, which would stall the host's simulation for everyone. A worker's timers and
// its messages to the page aren't clamped, so the game loop runs on these ticks.

let timer = null;
self.onmessage = (event) => {
    clearInterval(timer);
    const hz = Number(event.data && event.data.hz);
    if (hz > 0) timer = setInterval(() => self.postMessage(0), 1000 / hz);
};
