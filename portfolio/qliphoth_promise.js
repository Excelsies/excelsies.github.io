// SPDX-License-Identifier: MIT OR Apache-2.0
// Copyright (c) 2026 Daemoniorum, LLC

// Promises and asynchrony: the `promise` and `async` import groups, and the
// JSPI-backed `fetch.request` that shares their registry. Carved byte for byte
// out of sigil_runtime.js (SIGIL-265); createImports there still registers them.
import { readLengthPrefixedString, isNone } from './sigil_runtime.js';
import { trace } from './qliphoth_console.js';

// =============================================================================
// Promise - Async/Await Support
// =============================================================================

const promises = new Map();
let nextPromiseId = 1;

// Promise states
const PROMISE_PENDING = 0, PROMISE_RESOLVED = 1, PROMISE_REJECTED = 2;

function promiseNew() {
    const id = nextPromiseId++;
    promises.set(id, {
        id,
        state: PROMISE_PENDING,
        value: 0n,
        error: null,
        thenCallbacks: [],
        catchCallbacks: [],
    });
    trace('[promise.new] ->', id);
    return id;
}

function promiseResolve(id, value) {
    const p = promises.get(Number(id));
    if (!p || p.state !== PROMISE_PENDING) return;
    p.state = PROMISE_RESOLVED;
    p.value = value;
    trace('[promise.resolve]', id, value);
    // Execute then callbacks
    for (const cb of p.thenCallbacks) {
        try {
            if (typeof cb === 'function') cb(value);
        } catch (e) {
            console.error('[promise] then callback error:', e);
        }
    }
}

function promiseReject(id, errorPtr, errorLen) {
    const p = promises.get(Number(id));
    if (!p || p.state !== PROMISE_PENDING) return;
    p.state = PROMISE_REJECTED;
    p.error = errorPtr && !isNone(errorPtr) ? readLengthPrefixedString(errorPtr) : 'Unknown error';
    trace('[promise.reject]', id, p.error);
    // Execute catch callbacks
    for (const cb of p.catchCallbacks) {
        try {
            if (typeof cb === 'function') cb(p.error);
        } catch (e) {
            console.error('[promise] catch callback error:', e);
        }
    }
}

// then, catch, all and race are not built (SIGIL-263). then and catch never
// called their callback, and all and race resolved to 0 whatever their inputs:
// a wrong answer with no sign of it. No codegen path calls them yet, so each
// refuses loudly until one does. A throwing import traps the calling module.
function unbuilt(name) {
    throw new Error(`promise.${name} is not built: it would ignore its callback or inputs (SIGIL-263)`);
}

function promiseThen(id, callbackTableIdx, envPtr) {
    unbuilt('then');
}

function promiseCatch(id, callbackTableIdx) {
    unbuilt('catch');
}

function promiseAll(arrayId) {
    unbuilt('all');
}

function promiseRace(arrayId) {
    unbuilt('race');
}

function promiseSpawn(funcTableIdx) {
    const taskId = nextPromiseId++;
    trace('[promise.spawn] task', taskId);
    return taskId;
}

function promiseYieldNow() {
    trace('[promise.yield_now]');
}

function promiseAwait(id) {
    const p = promises.get(Number(id));
    if (!p) return 0n;
    trace('[promise.await]', id, 'state=', p.state);
    if (p.state === PROMISE_RESOLVED) {
        return p.value;
    }
    trace('[promise] WARNING: await on pending promise');
    return 0n;
}

function promiseContinuation(stateMachinePtr, nextState) {
    const contId = nextPromiseId++;
    trace('[promise.continuation]', contId, 'state:', nextState);
    return contId;
}

function promiseResume(stateMachinePtr, value) {
    trace('[promise.resume] ptr:', stateMachinePtr, 'value:', value);
}

// ---------------------------------------------------------------------------
// Asynchrony, through JavaScript Promise Integration.
//
// A Sigil program says `.await` and nothing else: it has no event loop, no
// continuations, and the compiler does no CPS transform. JSPI is what makes
// that work — `WebAssembly.Suspending` lets a host import suspend the whole
// WASM stack until a promise settles, and `WebAssembly.promising` turns an
// export into one that returns a promise. The module's straight-line code is
// unchanged; the suspension happens underneath it.
//
// Where JSPI is not available the import still resolves — it answers with a
// settled promise's value and `0` for a pending one, which is what it did
// before. That is wrong for a real request, and `jspiAvailable()` says so
// rather than pretending.
// ---------------------------------------------------------------------------

export function jspiAvailable() {
    return typeof WebAssembly.Suspending === 'function'
        && typeof WebAssembly.promising === 'function';
}

// `fetch_request(url, method, body)` — one request, as a promise id.
//
// The polling protocol next to it (`start`/`poll`/`get_body`) needs a loop the
// program does not have. This is the shape `.await` can use.
function fetchRequest(urlPtr, methodPtr, bodyPtr) {
    const url = readLengthPrefixedString(urlPtr);
    const method = methodPtr && !isNone(methodPtr) ? readLengthPrefixedString(methodPtr) : 'GET';
    const body = bodyPtr && !isNone(bodyPtr) ? readLengthPrefixedString(bodyPtr) : null;
    const id = nextPromiseId++;
    const entry = { state: PROMISE_PENDING, value: 0n };
    promises.set(id, entry);

    const init = { method: method || 'GET' };
    if (body !== null && body !== '' && method && method !== 'GET') {
        init.body = body;
        init.headers = { 'content-type': 'application/json' };
    }
    // The promise resolves to the id ITSELF, which doubles as the response
    // handle. `await fetch(…)` in JavaScript gives a Response, not a body, and
    // migrated code goes on to ask it for `.json()` and `.status`; resolving to
    // the body would leave those with nothing to read.
    entry.promise = (typeof fetch === 'function'
        ? fetch(url, init).then((res) => res.text().then((text) => ({ ok: res.ok, status: res.status, text })))
        : Promise.reject(new Error('no fetch in this host'))
    ).then(
        (r) => {
            entry.state = PROMISE_RESOLVED;
            entry.status = r.status;
            entry.ok = r.ok;
            entry.text = r.text;
            entry.value = BigInt(id);
            return entry.value;
        },
        (e) => {
            entry.state = PROMISE_REJECTED;
            entry.status = 0;
            entry.ok = false;
            entry.text = '';
            entry.error = String(e && e.message ? e.message : e);
            entry.value = BigInt(id);
            return entry.value;
        },
    );
    return id;
}

// The status of the request a response handle came from, or 0 if it is not one.
function fetchStatus(id) {
    const p = promises.get(Number(id));
    return p && typeof p.status === 'number' ? p.status : 0;
}

// Whether it succeeded, the way JavaScript's `res.ok` reads.
function fetchOk(id) {
    const p = promises.get(Number(id));
    return p && p.ok ? 1 : 0;
}

// `async.await_promise`, as a suspending import: the WASM stack parks here
// until the promise settles, and the value comes back as the call's result.
async function awaitPromiseAsync(id) {
    const p = promises.get(Number(id));
    if (!p) return 0n;
    if (p.promise) {
        try {
            return await p.promise;
        } catch {
            return 0n;
        }
    }
    return p.state === PROMISE_RESOLVED ? p.value : 0n;
}

export { promises, promiseNew, promiseResolve, promiseReject, promiseThen, promiseCatch, promiseAll, promiseRace, promiseSpawn, promiseYieldNow, promiseAwait, promiseContinuation, promiseResume, fetchRequest, fetchStatus, fetchOk, awaitPromiseAsync };
