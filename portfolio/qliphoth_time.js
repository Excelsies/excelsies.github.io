// SPDX-License-Identifier: MIT OR Apache-2.0
// Copyright (c) 2026 Daemoniorum, LLC

// The `timing` import module (createImports' `timing`, but for `parse`, which
// reads the JSON handles and stays in sigil_runtime.js): the monotonic clock,
// the timers, and sleep_ms. Carved out of sigil_runtime.js, which is past its
// size ceiling, when SIGIL-943 added sleep_ms; the moved functions are
// unchanged.
//
// timing.sleep_ms(ms): a blocking sleep for a wasm program's `sleep(ms)`
// (SIGIL-943; docs/specs/RUNTIME-SLEEP-SPEC.md), as run and AOT have.
//
// It blocks the thread with Atomics.wait on a one-element Int32Array that no
// one notifies, so it returns "timed-out" after `ms`: a real block, not a busy
// loop. That works in Node and a dedicated worker. A browser's main thread
// refuses Atomics.wait, and a page that is not cross-origin isolated has no
// SharedArrayBuffer; either is an error at once, naming why, never a no-op
// the program would read as having slept. A UI program wants the actor model's
// After effect there, which does not block.

import { wasmExports } from './sigil_runtime.js';

// The monotonic clock, as an F64. `timing.now` is declared that way, so this
// stays what it was; `value.date_now` in sigil_runtime.js is the epoch one.
function timingNow() {
    return performance.now();
}

function timingSetTimeout(callbackPtr, ms) {
    const cb = Number(callbackPtr);
    const delay = Number(ms);
    return setTimeout(() => {
        if (wasmExports && wasmExports.__indirect_function_table) {
            wasmExports.__indirect_function_table.get(cb)();
        }
    }, delay);
}

function timingClearTimeout(id) {
    clearTimeout(Number(id));
}

function timingSetInterval(callbackPtr, ms) {
    const cb = Number(callbackPtr);
    const interval = Number(ms);
    return setInterval(() => {
        if (wasmExports && wasmExports.__indirect_function_table) {
            wasmExports.__indirect_function_table.get(cb)();
        }
    }, interval);
}

function timingClearInterval(id) {
    clearInterval(Number(id));
}

function timingRequestAnimationFrame(callbackPtr) {
    const cb = Number(callbackPtr);
    return requestAnimationFrame((time) => {
        if (wasmExports && wasmExports.__indirect_function_table) {
            wasmExports.__indirect_function_table.get(cb)(time);
        }
    });
}

let cell = null;

export function timingSleepMs(ms) {
    const n = Number(ms);
    if (!(n >= 0)) throw new Error('sleep() requires non-negative integer milliseconds');
    const refuse = (why) => new Error(`sigil runtime: timing.sleep_ms(${ms}): this host cannot block (${why}); a blocking sleep needs a worker, or Node, with SharedArrayBuffer`);
    if (n === 0) return; // no block needed, so no host can refuse it
    if (typeof globalThis.SharedArrayBuffer !== 'function') {
        throw refuse('no SharedArrayBuffer: the page is not cross-origin isolated');
    }
    if (!cell || !(cell.buffer instanceof globalThis.SharedArrayBuffer)) cell = new Int32Array(new globalThis.SharedArrayBuffer(4));
    try {
        Atomics.wait(cell, 0, 0, n);
    } catch (e) {
        throw refuse(e && e.message ? e.message : String(e));
    }
}

export const timingImports = {
    now: timingNow,
    set_timeout: timingSetTimeout,
    clear_timeout: timingClearTimeout,
    set_interval: timingSetInterval,
    clear_interval: timingClearInterval,
    request_animation_frame: timingRequestAnimationFrame,
    sleep_ms: timingSleepMs,
};

