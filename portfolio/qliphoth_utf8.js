// SPDX-License-Identifier: MIT OR Apache-2.0
// Copyright (c) 2026 Daemoniorum, LLC

// string.from_utf8_strict: Rust's std::str::from_utf8 over a host byte array
// (SIGIL-853, docs/specs/RUNTIME-UTF8-SPEC.md). The text's handle, or, when
// the bytes are not UTF-8, -(valid_up_to * 4 + k) - 1 with k Utf8Error's
// error_len (1..3), or 0 for None (the input ends inside a sequence). The
// compiled program forms Rust's Display text from the two numbers.
import { arrays, writeLengthPrefixedString } from './sigil_runtime.js';

const isCont = (b) => b >= 0x80 && b <= 0xbf;

// [valid_up_to, k], or null when the bytes are UTF-8. Follows core::str's
// run_utf8_validation step for step, its second-byte ranges included.
function firstError(v) {
    let i = 0;
    while (i < v.length) {
        const old = i;
        const first = v[i];
        if (first >= 0x80) {
            // The next byte, or the end: an error of length None.
            const next = () => (++i < v.length ? v[i] : -1);
            if (first >= 0xc2 && first <= 0xdf) {
                const b = next();
                if (b < 0) return [old, 0];
                if (!isCont(b)) return [old, 1];
            } else if (first >= 0xe0 && first <= 0xef) {
                const b = next();
                if (b < 0) return [old, 0];
                const lo = first === 0xe0 ? 0xa0 : 0x80;
                const hi = first === 0xed ? 0x9f : 0xbf;
                if (b < lo || b > hi) return [old, 1];
                const c = next();
                if (c < 0) return [old, 0];
                if (!isCont(c)) return [old, 2];
            } else if (first >= 0xf0 && first <= 0xf4) {
                const b = next();
                if (b < 0) return [old, 0];
                const lo = first === 0xf0 ? 0x90 : 0x80;
                const hi = first === 0xf4 ? 0x8f : 0xbf;
                if (b < lo || b > hi) return [old, 1];
                const c = next();
                if (c < 0) return [old, 0];
                if (!isCont(c)) return [old, 2];
                const d = next();
                if (d < 0) return [old, 0];
                if (!isCont(d)) return [old, 3];
            } else {
                return [old, 1];
            }
        }
        i++;
    }
    return null;
}

export function utf8Strict(arrId) {
    const arr = arrays.get(Number(arrId));
    if (!arr) throw new Error(`string.from_utf8_strict: ${arrId} is not a byte array (SIGIL-853)`);
    const bytes = Uint8Array.from(arr, (b) => Number(b) & 0xff);
    const err = firstError(bytes);
    if (err) return -BigInt(err[0] * 4 + err[1]) - 1n;
    return BigInt(writeLengthPrefixedString(new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes)));
}
