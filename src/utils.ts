// Copyright © 2026 Snap Inc.
// SPDX-License-Identifier: MIT

export const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

// UTF-8 size of the code unit at `i`, and how many code units it spans (2 for a surrogate pair, else 1). A lone
// surrogate is 3 bytes, as TextEncoder would turn it into U+FFFD. encodeURIComponent throws on one instead.
function utf8Unit(s: string, i: number): { bytes: number; units: number } {
    const c = s.charCodeAt(i);
    if (c < 0x80) return { bytes: 1, units: 1 };
    if (c < 0x800) return { bytes: 2, units: 1 };
    const pair = c >= 0xd800 && c <= 0xdbff && i + 1 < s.length && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00;
    return pair ? { bytes: 4, units: 2 } : { bytes: 3, units: 1 };
}

export function utf8Length(s: string): number {
    if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(s).length;
    let bytes = 0;
    let i = 0;
    while (i < s.length) {
        const unit = utf8Unit(s, i);
        bytes += unit.bytes;
        i += unit.units;
    }
    return bytes;
}
