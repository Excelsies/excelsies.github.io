/**
 * Sigil WASM Runtime
 *
 * Provides JS implementations of all WASM imports required by Sigil programs.
 * This is the bridge between WASM and browser APIs.
 */
import { qliphothWasmImports, qliphothSetExports } from './qliphoth_host.js';
import { bindQliphothEvent, unbindScoped } from './qliphoth_events.js';
import { stringImports } from './qliphoth_string.js';
import { morphemeImports } from './qliphoth_morpheme.js';
import { storageImports, routerImports } from './qliphoth_storage.js';
import { floatImports } from './qliphoth_float.js';
import { mathImports } from './qliphoth_math.js';
import { cryptoImports } from './qliphoth_crypto.js';
import { consoleImports, flushConsole, trace } from './qliphoth_console.js';
import { fsImports } from './qliphoth_fs.js';
import { hostEnvImports, setProgramArgs, argvBytes } from './qliphoth_hostenv.js';
import { timingImports } from './qliphoth_time.js';
import { align8, take, give, resize, heapMemory, blockSize } from './qliphoth_heap.js';
import { promiseNew, promiseResolve, promiseReject, promiseThen, promiseCatch, promiseAll, promiseRace, promiseSpawn, promiseYieldNow, promiseAwait, promiseContinuation, promiseResume, jspiAvailable, awaitPromiseAsync } from './qliphoth_promise.js';
import { fetchImports } from './qliphoth_fetch.js';
import { guardExports } from './qliphoth_slack.js';
export { flushConsole, jspiAvailable, argvBytes };

// =============================================================================
// Memory Management
// =============================================================================

let wasmMemory = null;
export let wasmExports = null;
// The bump pointer, shared with the module.
//
// The module allocates too — enum construction bumps its own `__heap_ptr`
// global inline — so a separate pointer on this side is a second allocator over
// the same memory, and the two hand out the same addresses. When the module
// exports its global, that IS the pointer; `localHeapPtr` is the fallback for a
// module compiled before the export existed.
let localHeapPtr = 1024 * 64; // Start heap after 64KB stack
let heapGlobal = null;

function getHeapPtr() {
    return heapGlobal ? heapGlobal.value : localHeapPtr;
}
function setHeapPtr(v) {
    if (heapGlobal) heapGlobal.value = v;
    else localHeapPtr = v;
}

// Registers the module's exports and returns the ones to call: with the memory-slack guard around every entry (qliphoth_slack.js), so that the page's own
// loader, which calls main and the restore through the instance, goes through it too.
function setWasmExports(rawExports) {
    const exports = guardExports(rawExports);
    wasmExports = exports;
    qliphothSetExports(exports);
    wasmMemory = exports.memory;
    // Start the host's bump allocator above the module's own data.
    //
    // This side and the module's side are two allocators over one linear
    // memory, and the host used to assume the literals ended by 64 KB. The
    // Lares client's reach 71740, so every host allocation in the first 6 KB
    // overwrote a string the module would later read — a VNode's tag came back
    // empty and `createElement('')` threw, from the largest component only,
    // because the small ones never allocated enough to reach the overlap.
    // `__heap_base` is where the compiler put its own heap; anything at or
    // below it belongs to the module.
    heapGlobal = exports.__heap_ptr instanceof WebAssembly.Global
        ? exports.__heap_ptr
        : null;
    // Where the module's string literals live: from the start of its data to
    // wherever its heap pointer begins. Those are strings this host did not
    // write, so they are not in `stringHandles`, and `x·to_string()` on one
    // printed the decimal of its address.
    literalEnd = heapGlobal ? Number(heapGlobal.value) : 0;
    // An actor compiles to a `<Actor>_dispatch(msg_id, payload)` export. Their
    // presence is what tells this runtime that an `on*` prop carries a message
    // id rather than an indirect-function-table index — a module with no actors
    // has no dispatcher and keeps the older behaviour exactly.
    messageDispatchers = Object.entries(exports)
        .filter(([name, fn]) => name.endsWith('_dispatch') && typeof fn === 'function')
        .map(([name, fn]) => [name.slice(0, -'_dispatch'.length), fn]);
    return exports;
}

// Actor dispatchers, as [actorName, fn] pairs.
let messageDispatchers = [];
// Optional page hook, run after a message is delivered — where a re-render goes.
let afterMessage = null;

/// Register a callback to run after each dispatched message.
///
/// An actor handler mutates state in WASM globals; nothing re-renders on its
/// own. This is where a page puts its `render()` call.
export function onMessageDispatched(fn) {
    afterMessage = fn;
}

/// Deliver a message id (and optional payload) to every actor in the module.
///
/// Returns false when the module has no actors, so the caller can fall back to
/// the function-pointer convention.
export function dispatchMessage(msgId, payload = 0) {
    if (messageDispatchers.length === 0) {
        return false;
    }
    // A handler that traps must not look like a handler that worked. This used
    // to console.error and carry on, then run the after-message render, so a
    // click whose handler failed repainted as if it had succeeded. Stop at the
    // first failure, skip the render (the actor's state may be half-updated),
    // and throw, naming the actor and the message.
    for (const [name, fn] of messageDispatchers) {
        try {
            fn(BigInt(msgId), BigInt(payload));
        } catch (e) {
            throw new Error(
                `sigil runtime: actor ${name} failed handling message ${msgId} (payload ${payload}): ${e && e.message}`,
                { cause: e },
            );
        }
    }
    if (afterMessage) {
        afterMessage(Number(msgId), Number(payload));
    }
    return true;
}

function getMemory() {
    return new Uint8Array(wasmMemory.buffer);
}

export function readString(ptr, len) {
    const p = Number(ptr);
    const l = Number(len);
    const mem = getMemory();
    const bytes = mem.slice(p, p + l);
    return new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes);
}

// Read a length-prefixed string (Sigil's format: 4-byte len + bytes)
export function readLengthPrefixedString(ptr) {
    const p = Number(ptr); // Convert BigInt from WASM to Number
    const mem = getMemory();
    const view = new DataView(wasmMemory.buffer);
    // A pointer that is not a string reads a garbage 32-bit length — up to 4 GB
    // — and this used to slice all of it, so one type confusion in the compiler
    // came out as a multi-megabyte allocation from a component that renders a
    // button. A length that does not fit in memory is not a string.
    if (!Number.isFinite(p) || p < 0 || p + 4 > view.byteLength) return '';
    const len = view.getUint32(p, true); // little-endian
    if (p + 4 + len > view.byteLength) return '';
    const bytes = mem.slice(p + 4, p + 4 + len);
    return new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes);
}

function writeString(str) {
    const bytes = new TextEncoder().encode(str);
    heapReserve(bytes.length + 1);
    const ptr = getHeapPtr();
    const mem = getMemory();
    mem.set(bytes, ptr);
    setHeapPtr(ptr + bytes.length + 1); // +1 for null terminator
    return { ptr, len: bytes.length };
}

// Write a length-prefixed string (Sigil's format: 4-byte len + bytes)
// Make sure `size` more bytes fit above `heapPtr`, growing linear memory if
// they do not.
//
// Nothing grew memory on the string path: the module declares 16 pages and the
// host wrote past the end of them the moment it produced enough strings, with
// "offset is out of bounds" from a DataView write and no mention of memory. It
// took until `map` and `filter` actually ran — each one allocating a string per
// element — for a page to be exhausted at all.
function heapReserve(size) {
    const need = getHeapPtr() + size;
    if (!wasmMemory || wasmMemory.buffer.byteLength >= need) return;
    const have = wasmMemory.buffer.byteLength / 65536;
    const want = Math.ceil(need / 65536);
    try {
        wasmMemory.grow(want - have);
    } catch (e) {
        throw new RangeError(
            `Sigil heap exhausted: needed ${need} bytes, memory caps out at ` +
            `${wasmMemory.buffer.byteLength} (${e.message})`,
        );
    }
}

// Every address this host has written a string to.
//
// `x·to_string()` cannot be decided from the value: a Sigil value is a bare
// i64, so 83072 is either the number eighty-three thousand or a pointer to a
// string, and the compiler only knows which when it can see a literal. It used
// to assume "number" and print the decimal of the address, so every string that
// came back from a helper rendered into the DOM as a meaningless integer.
//
// The host does not have to guess: it knows which addresses it wrote. A string
// `memory.free` gives back leaves this set (SIGIL-1259).
const stringHandles = new Set();

// The module's own data section: `[LITERAL_START, literalEnd)`. Set when the
// module is bound, because that is when its heap pointer still marks the end
// of its literals.
const LITERAL_START = 1024;
let literalEnd = 0;

export function writeLengthPrefixedString(str) {
    const bytes = new TextEncoder().encode(str);
    const ptr = take(align8(4 + bytes.length));
    stringHandles.add(ptr);
    const view = new DataView(wasmMemory.buffer);
    // Write 4-byte length
    view.setUint32(ptr, bytes.length, true); // little-endian
    // Write string bytes
    const mem = getMemory();
    mem.set(bytes, ptr + 4);
    return ptr;
}

heapMemory(() => wasmMemory.buffer, heapReserve, getHeapPtr, setHeapPtr);

// =============================================================================
// Signal System - Fine-grained Reactivity
// =============================================================================

const signals = new Map();          // id -> value
const signalSubscribers = new Map(); // id -> Set of effect runners
let nextSignalId = 1;
let nextEffectId = 1;

// Dependency tracking
let currentEffect = null;           // Currently executing effect (for auto-tracking)
let batchDepth = 0;
const pendingEffects = new Set();

// Effect registry
const effects = new Map();          // effectId -> { run, deps, cleanup }
// =============================================================================
// JSON
// =============================================================================
//
// Sigil's JSON is `json_parse` / `json_stringify` / `json_get` / `json_set` /
// `json_pretty`, and the WASM backend had no binding for any of them — under the
// unresolved-call stub they compiled to a constant 0, so a web target could not
// read or write JSON and would not say so. Values are opaque handles here, the
// same way vnodes and arrays are; strings are length-prefixed pointers.

const jsonValues = new Map();

// Everything in WASM is a uniform i64, so a JSON argument arrives as a bare
// number and could be a value handle, a pointer to a length-prefixed string, or
// an actual number. Handles are issued from a range no string pointer and no
// plausible integer can reach, and string data starts at HEAP_START (0x4000) —
// so the three are told apart by magnitude, then confirmed.
const JSON_HANDLE_BASE = 0x7000_0000;
const WASM_DATA_START = 0x4000;
let nextJsonId = JSON_HANDLE_BASE;

function jsonHandle(value) {
    const id = nextJsonId++;
    jsonValues.set(id, value);
    return BigInt(id);
}

/// Is this plausibly a pointer to a length-prefixed UTF-8 string?
function looksLikeStringPointer(n) {
    if (!Number.isInteger(n) || n < WASM_DATA_START) return false;
    const mem = getMemory();
    if (n + 4 > mem.byteLength) return false;
    const len = new DataView(wasmMemory.buffer).getUint32(n, true);
    return len <= 1 << 20 && n + 4 + len <= mem.byteLength;
}

/// Resolve an argument to a JS value: a handle we issued, a string we can read,
/// or the number itself.
function jsonResolve(ref) {
    // Nothing resolves to nothing, not to the enormous negative number it is
    // spelled with.
    if (isNone(ref)) {
        return null;
    }
    const n = Number(ref);
    if (jsonValues.has(n)) {
        return jsonValues.get(n);
    }
    if (looksLikeStringPointer(n)) {
        try {
            return readLengthPrefixedString(n);
        } catch {
            return n;
        }
    }
    return n;
}

// JavaScript truthiness. The compiler emits `x·to_bool()` wherever React relied
// on `&&`, `||` or a ternary over a non-boolean. It is a host call because only
// the host can tell a string pointer from a small integer — `""` is falsy, and a
// pointer to it is not zero.
// `None` and `\u{2205}`, as the compiler emits them.
//
// An Option is transparent in the WASM backend — `Some(x)` IS `x` — so
// "nothing" has to be a value no real one can be. 0 will not do: that is
// `false`, the integer zero, and this file's own "absent". Pinned to
// `wasm::NONE` in the compiler by a test.
export const NONE = -9223372036854775808n;

export function isNone(ref) {
    return BigInt(ref) === NONE;
}

function valueToBool(ref) {
    if (isNone(ref)) return 0n;
    const v = jsonResolve(ref);
    if (typeof v === 'string') return BigInt(v.length > 0 ? 1 : 0);
    if (Array.isArray(v)) return BigInt(v.length > 0 ? 1 : 0);
    if (v === null || v === undefined) return 0n;
    if (typeof v === 'number') return BigInt(v !== 0 ? 1 : 0);
    if (typeof v === 'boolean') return BigInt(v ? 1 : 0);
    return 1n;
}

/// `Object.values` / `Object.keys` / `Object.entries` over a value the module
/// holds as a handle. The migrator emits these because React code uses them to
/// walk record types, and WASM has no way to enumerate a JS object itself.
function objectValues(ref) {
    const v = jsonResolve(ref);
    if (v === null || v === undefined) return BigInt(jsonHandle([]));
    if (Array.isArray(v)) return BigInt(jsonHandle(v.slice()));
    if (typeof v === 'object') return BigInt(jsonHandle(Object.values(v)));
    return BigInt(jsonHandle([]));
}

function objectKeys(ref) {
    const v = jsonResolve(ref);
    if (v === null || v === undefined) return BigInt(jsonHandle([]));
    if (typeof v === 'object') return BigInt(jsonHandle(Object.keys(v)));
    return BigInt(jsonHandle([]));
}

function objectEntries(ref) {
    const v = jsonResolve(ref);
    if (v === null || v === undefined) return jsonHandle([]);
    if (typeof v === 'object') return jsonHandle(Object.entries(v).map(([k, x]) => [k, x]));
    return jsonHandle([]);
}

function valueIsFinite(ref) {
    const v = jsonResolve(ref);
    return BigInt(Number.isFinite(typeof v === 'number' ? v : Number(v)) ? 1 : 0);
}

function valueIsNaN(ref) {
    const v = jsonResolve(ref);
    return BigInt(Number.isNaN(typeof v === 'number' ? v : Number(v)) ? 1 : 0);
}

function valueIsInteger(ref) {
    const v = jsonResolve(ref);
    return BigInt(Number.isInteger(typeof v === 'number' ? v : Number(v)) ? 1 : 0);
}

/// `new Date(s).getTime()` — epoch millis from a timestamp string. Returns 0
/// for anything unparseable rather than NaN, which BigInt cannot represent.
/// `x.toFixed(n)` — a formatted string, returned as a string handle.
function valueToFixed(ref, digits) {
    const v = jsonResolve(ref);
    const n = typeof v === 'number' ? v : Number(v);
    const d = Math.max(0, Math.min(100, Number(digits)));
    return BigInt(writeLengthPrefixedString(Number.isFinite(n) ? n.toFixed(d) : '0'));
}

/// `typeof x`, as a string handle. Arrays report "object", as in JS.
function valueTypeOf(ref) {
    const v = jsonResolve(ref);
    return BigInt(writeLengthPrefixedString(v === null ? 'object' : typeof v));
}

// `Math.floor` and friends over the uniform value domain.
//
// The `math.*` imports next door are F64-typed, and a migrated JavaScript
// number reaches WASM as an i64, so nothing in a migrated program could call
// them. These take the value as it is — a raw integer, or a handle to a float
// the host is holding — and give back an integer when the answer is one, or a
// handle when it is not, so nothing is quietly truncated on the way home.
function numberOf(ref) {
    const v = jsonResolve(ref);
    const n = typeof v === 'number' ? v : Number(v);
    return Number.isFinite(n) ? n : NaN;
}

function mathResult(n) {
    if (!Number.isFinite(n)) {
        return 0n;
    }
    return Number.isInteger(n) ? BigInt(n) : BigInt(jsonHandle(n));
}

function valueMathFloor(ref) {
    return mathResult(Math.floor(numberOf(ref)));
}

function valueMathCeil(ref) {
    return mathResult(Math.ceil(numberOf(ref)));
}

function valueMathRound(ref) {
    return mathResult(Math.round(numberOf(ref)));
}

function valueMathTrunc(ref) {
    return mathResult(Math.trunc(numberOf(ref)));
}

function valueMathAbs(ref) {
    return mathResult(Math.abs(numberOf(ref)));
}

function valueMathMin(a, b) {
    return mathResult(Math.min(numberOf(a), numberOf(b)));
}

function valueMathMax(a, b) {
    return mathResult(Math.max(numberOf(a), numberOf(b)));
}

function valueIsArray(ref) {
    return BigInt(Array.isArray(jsonResolve(ref)) ? 1 : 0);
}

function timingParse(ref) {
    const v = jsonResolve(ref);
    const ms = typeof v === 'number' ? v : Date.parse(String(v));
    return BigInt(Number.isFinite(ms) ? Math.trunc(ms) : 0);
}

// Invalid JSON throws (SIGIL-264): a handle to `null` read as valid input.
function jsonParse(strRef) {
    const text = readLengthPrefixedString(strRef);
    try {
        return BigInt(jsonHandle(JSON.parse(text)));
    } catch (e) {
        throw new Error(`json.parse: invalid JSON: ${e.message} (SIGIL-264)`);
    }
}

function jsonStringify(ref) {
    return BigInt(writeLengthPrefixedString(JSON.stringify(jsonResolve(ref)) ?? 'null'));
}

function jsonPretty(ref) {
    return BigInt(writeLengthPrefixedString(JSON.stringify(jsonResolve(ref), null, 2) ?? 'null'));
}

/// Dotted path lookup, matching the interpreter's `json_get`: each segment is an
/// object key, or an array index when the segment parses as a number.
function jsonGet(ref, pathRef) {
    const path = readLengthPrefixedString(pathRef);
    let current = jsonResolve(ref);
    for (const key of path.split('.')) {
        if (current == null) break;
        if (Array.isArray(current)) {
            const i = Number.parseInt(key, 10);
            current = Number.isNaN(i) ? null : (current[i] ?? null);
        } else if (typeof current === 'object') {
            current = current[key] ?? null;
        } else {
            current = null;
        }
    }
    return BigInt(jsonHandle(current ?? null));
}

function jsonSet(ref, pathRef, valueRef) {
    const path = readLengthPrefixedString(pathRef).split('.');
    const root = structuredClone(jsonResolve(ref) ?? {});
    let current = root;
    for (const key of path.slice(0, -1)) {
        if (current[key] == null || typeof current[key] !== 'object') {
            current[key] = {};
        }
        current = current[key];
    }
    current[path[path.length - 1]] = jsonResolve(valueRef);
    return jsonHandle(root);
}


function signalCreate(initialValue) {
    const id = nextSignalId++;
    signals.set(id, initialValue);
    signalSubscribers.set(id, new Set());
    trace(`[signal.create] id=${id} value=${initialValue}`);
    return id;
}

function signalGet(id) {
    const sigId = Number(id);
    // Auto-track dependency if we're inside an effect
    if (currentEffect !== null) {
        const subs = signalSubscribers.get(sigId);
        if (subs && !subs.has(currentEffect)) {
            subs.add(currentEffect);
            currentEffect.deps.add(sigId);
        }
    }
    const value = signals.get(sigId) ?? 0n;
    trace(`[signal.get] id=${sigId} value=${value}`);
    return value;
}

function signalSet(id, value) {
    const sigId = Number(id);
    const old = signals.get(sigId);
    trace(`[signal.set] id=${sigId} old=${old} new=${value}`);
    if (old !== value) {
        signals.set(sigId, value);
        // Notify subscribers
        const subs = signalSubscribers.get(sigId);
        if (subs) {
            if (batchDepth > 0) {
                subs.forEach(effect => pendingEffects.add(effect));
            } else {
                // Run effects immediately, but avoid infinite loops
                const toRun = [...subs];
                toRun.forEach(effect => {
                    if (effect !== currentEffect) {
                        effect.run();
                    }
                });
            }
        }
    }
}

function signalSubscribe(id, callbackPtr) {
    const sigId = Number(id);
    const cbIdx = Number(callbackPtr);
    const callback = () => {
        if (wasmExports && wasmExports.__indirect_function_table) {
            wasmExports.__indirect_function_table.get(cbIdx)();
        }
    };
    const subs = signalSubscribers.get(sigId) || new Set();
    const handle = { run: callback, deps: new Set() };
    subs.add(handle);
    signalSubscribers.set(sigId, subs);
    return callbackPtr;
}

function signalUnsubscribe(handle) {
    // Would need to track handles properly in production
}

function signalBatchStart() {
    batchDepth++;
    trace(`[signal.batch_start] depth=${batchDepth}`);
}

function signalBatchEnd() {
    batchDepth--;
    trace(`[signal.batch_end] depth=${batchDepth} pending=${pendingEffects.size}`);
    if (batchDepth === 0 && pendingEffects.size > 0) {
        const toRun = [...pendingEffects];
        pendingEffects.clear();
        toRun.forEach(effect => effect.run());
    }
}

function signalComputed(computePtr) {
    const cbIdx = Number(computePtr);
    // Create a computed signal - derives value from other signals
    const id = nextSignalId++;
    signals.set(id, 0n);
    signalSubscribers.set(id, new Set());

    const compute = () => {
        if (wasmExports && wasmExports.__indirect_function_table) {
            const result = wasmExports.__indirect_function_table.get(cbIdx)();
            const old = signals.get(id);
            if (result !== old) {
                signals.set(id, result);
                // Notify our subscribers
                const subs = signalSubscribers.get(id);
                if (subs && subs.size > 0) {
                    subs.forEach(effect => {
                        if (effect !== currentEffect) {
                            effect.run();
                        }
                    });
                }
            }
            return result;
        }
        return 0n;
    };

    // Create an effect that recomputes when dependencies change
    const effectRunner = {
        deps: new Set(),
        run: () => {
            const prev = currentEffect;
            currentEffect = effectRunner;
            try {
                compute();
            } finally {
                currentEffect = prev;
            }
        }
    };

    // Run once to establish dependencies and get initial value
    effectRunner.run();

    trace(`[signal.computed] id=${id} initial=${signals.get(id)}`);
    return id;
}

function signalEffect(effectPtr) {
    const cbIdx = Number(effectPtr);
    // Create and run a side effect that auto-tracks dependencies
    const effectId = nextEffectId++;

    const effectRunner = {
        id: effectId,
        deps: new Set(),
        cleanup: null,
        run: () => {
            // Clean up previous run
            if (effectRunner.cleanup) {
                effectRunner.cleanup();
                effectRunner.cleanup = null;
            }

            // Clear old subscriptions
            for (const sigId of effectRunner.deps) {
                const subs = signalSubscribers.get(sigId);
                if (subs) {
                    subs.delete(effectRunner);
                }
            }
            effectRunner.deps.clear();

            // Run effect with dependency tracking
            const prev = currentEffect;
            currentEffect = effectRunner;
            try {
                if (wasmExports && wasmExports.__indirect_function_table) {
                    wasmExports.__indirect_function_table.get(cbIdx)();
                }
            } finally {
                currentEffect = prev;
            }
        }
    };

    effects.set(effectId, effectRunner);

    // Run immediately to establish dependencies
    effectRunner.run();

    trace(`[signal.effect] id=${effectId} deps=${[...effectRunner.deps].join(',')}`);
    return effectId;
}

// =============================================================================
// String Operations - All strings are length-prefixed (4-byte len + bytes)
// =============================================================================

export function stringConcat(ptr1, ptr2) {
    // Read both strings and concatenate
    const str1 = readLengthPrefixedString(ptr1);
    const str2 = readLengthPrefixedString(ptr2);
    const result = str1 + str2;
    trace('[string.concat]', JSON.stringify(str1), '+', JSON.stringify(str2), '=', JSON.stringify(result));
    return writeLengthPrefixedString(result);
}

// `s·push_str(t)` on a String the compiler knows is the only holder of its
// handle (SIGIL-2340). `stringConcat` decoded both strings to JS text and wrote a
// block of exactly their size, so n pushes cost O(n^2) bytes and, with the old
// block never freed when the String escaped, a 2 MB String trapped at the cap.
// Here the block's reserved size is its capacity: when `t` fits, it is appended
// in place and the length rewritten, and `ptr` comes back. When it does not, the
// String moves to a block of twice the room (at least what is needed), the bytes
// are copied (not decoded), and the old block is given back: capacity doubles, so
// n pushes copy O(n) bytes. A `ptr` the host did not hand out (a literal, the
// empty String) has no capacity and is moved the same way, and never freed.
export function stringPush(ptr, tptr) {
    const p = Number(ptr);
    const t = Number(tptr);
    const view = () => new DataView(wasmMemory.buffer);
    const lenA = view().getUint32(p, true);
    const lenT = view().getUint32(t, true);
    const need = 4 + lenA + lenT;
    const cap = blockSize(p);
    if (cap !== undefined && cap >= need) {
        getMemory().copyWithin(p + 4 + lenA, t + 4, t + 4 + lenT);
        view().setUint32(p, lenA + lenT, true);
        return p;
    }
    const q = take(align8(Math.max(need, 2 * (cap ?? 4 + lenA))));
    stringHandles.add(q);
    // Read after the take: it may have grown (and so replaced) the memory.
    const mem = getMemory();
    mem.copyWithin(q, p, p + 4 + lenA);
    mem.copyWithin(q + 4 + lenA, t + 4, t + 4 + lenT);
    view().setUint32(q, lenA + lenT, true);
    memoryFree(p);
    return q;
}

// `x·len()` compiles to THIS import for every receiver — the compiler tries
// `string_length` first and it is always registered, so the array branch below
// it was dead and `xs·len()` on an array read a length prefix out of a
// collection id. The host is the only side that knows which kind a handle is,
// so it answers for all four.
export function stringLength(ptr) {
    const n = Number(ptr);
    const arr = arrays.get(n);
    if (arr) return arr.length;
    const m = maps.get(n);
    if (m) return m.size;
    const st = sets.get(n);
    if (st) return st.size;
    const str = readLengthPrefixedString(ptr);
    return str.length;
}

export function stringSlice(ptr, start, end) {
    const str = readLengthPrefixedString(ptr);
    const result = str.slice(Number(start), Number(end));
    return writeLengthPrefixedString(result);
}

export function stringEq(ptr1, ptr2) {
    const str1 = readLengthPrefixedString(ptr1);
    const str2 = readLengthPrefixedString(ptr2);
    return str1 === str2 ? 1 : 0;
}

// `x·to_string()` where the compiler could not prove which it is.
//
// A handle this host wrote is that string; anything else is a number. Exact,
// not a heuristic: the alternative — treating any value that happens to point
// at plausible bytes as a string — would misprint genuine integers.
export function stringFromValue(value) {
    // Nothing renders as nothing. React writes `{null}` as an empty string,
    // and generated code emits `(x)·to_string()` wherever React had one.
    if (isNone(value)) {
        return writeLengthPrefixedString('');
    }
    const n = Number(value);
    if (stringHandles.has(n)) return n;
    // A literal in the module's data section, if it reads as one. Bounded to
    // that region: outside it, a plausible-looking length is a coincidence and
    // a genuine integer must print as itself.
    if (n >= LITERAL_START && n < literalEnd) {
        try {
            const view = new DataView(getMemory().buffer);
            const len = view.getUint32(n, true);
            if (len > 0 && n + 4 + len <= literalEnd) return n;
        } catch { /* not a string */ }
    }
    // Format the value itself, not `n`: an i64 arrives as a BigInt, and Number()
    // rounds past 2^53 (9223372036854775807 printed 9223372036854776000,
    // SIGIL-190). `n` stays right for the handle and literal checks above,
    // which only ever see small addresses.
    return writeLengthPrefixedString(String(value));
}

export function stringFromInt(value) {
    const str = String(value);
    trace('[string.from_int]', value, '=>', JSON.stringify(str));
    return writeLengthPrefixedString(str);
}

// `String·from_utf8(bytes)`. A Sigil `Vec[u8]` is an array of byte values held
// by the host, not a buffer in linear memory, so decoding happens here.
export function stringFromUtf8(arrId) {
    const arr = arrays.get(Number(arrId));
    if (!arr) {
        return writeLengthPrefixedString('');
    }
    const bytes = Uint8Array.from(arr, (b) => Number(b) & 0xff);
    return writeLengthPrefixedString(new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes));
}

// ---------------------------------------------------------------------------
// HashMap / HashSet. A Sigil map is a host object, the same way an array is:
// the module holds an id, not a buffer. Keys arrive as string handles, so they
// are read to text — two equal strings at different addresses are one key.
// ---------------------------------------------------------------------------
export const maps = new Map();

// Arrays, maps and sets share one id space: `xs·len()` and `∀ x ∈ xs` dispatch on
// the handle alone, so array 1 and map 1 could not both exist. It starts above
// any string pointer, as JSON_HANDLE_BASE does, since `s·len()` looks a value up
// as a collection first. From 1, id 0x4000 was a literal's address (SIGIL-457).
let nextCollectionId = 0x6000_0000;

// The lowest address a string handle can have. Below it, a value is a number:
// string literals and the heap both live well above this, and `getUint32` at a
// small address happily reads a plausible-looking length out of whatever is
// there — so `xs·contains(9)` matched a "string" at address 9 and answered
// true for an array of 1, 2, 3.
const MIN_STRING_HANDLE = 1024;

export function mapKey(k) {
    // A key is a string handle when it points at a readable length-prefixed
    // string, and a plain number otherwise.
    const n = Number(k);
    if (n < MIN_STRING_HANDLE) return n;
    try {
        const view = new DataView(getMemory().buffer);
        const len = view.getUint32(n, true);
        if (len < 4096 && n + 4 + len <= view.byteLength) {
            return readLengthPrefixedString(n);
        }
    } catch { /* not a string */ }
    return n;
}

function mapNew() {
    const id = nextCollectionId++;
    maps.set(id, new Map());
    return id;
}
function mapSet(mapId, k, v) {
    const m = maps.get(Number(mapId));
    if (m) m.set(mapKey(k), v);
}
function mapGet(mapId, k) {
    const m = maps.get(Number(mapId));
    const v = m ? m.get(mapKey(k)) : undefined;
    return v === undefined ? 0n : BigInt(v);
}
function mapHas(mapId, k) {
    const n = Number(mapId);
    if (sets.has(n)) return setHas(n, k);
    const m = maps.get(n);
    return m && m.has(mapKey(k)) ? 1 : 0;
}
function mapRemove(mapId, k) {
    const n = Number(mapId);
    if (sets.has(n)) { setRemove(n, k); return; }
    const m = maps.get(n);
    if (m) m.delete(mapKey(k));
}
function mapLen(mapId) {
    const n = Number(mapId);
    if (sets.has(n)) return setLen(n);
    const m = maps.get(n);
    return m ? m.size : 0;
}
function mapIsEmpty(mapId) {
    return mapLen(mapId) === 0 ? 1 : 0;
}
function arrayOf(values) {
    const id = arrayNew();
    const arr = arrays.get(id);
    for (const v of values) arr.push(v);
    return id;
}
function mapKeys(mapId) {
    const n = Number(mapId);
    if (sets.has(n)) return setValues(n);
    const m = maps.get(n);
    if (!m) return arrayOf([]);
    return arrayOf([...m.keys()].map((k) =>
        typeof k === 'string' ? BigInt(writeLengthPrefixedString(k)) : BigInt(k)));
}
function mapValues(mapId) {
    const n = Number(mapId);
    if (sets.has(n)) return setValues(n);
    const m = maps.get(n);
    return arrayOf(m ? [...m.values()].map(toI64) : []);
}
function mapEntries(mapId) {
    const n = Number(mapId);
    if (sets.has(n)) return setValues(n);
    const m = maps.get(n);
    if (!m) return arrayOf([]);
    // Each entry is a two-element array: [key, value].
    return arrayOf([...m.entries()].map(([k, v]) => BigInt(arrayOf([
        typeof k === 'string' ? BigInt(writeLengthPrefixedString(k)) : BigInt(k),
        BigInt(v),
    ]))));
}

// `HashMap·from(entries)` — an array of two-element [k, v] arrays, which is
// what `Object.entries(x)` and `new Map(pairs)` both hand over.
function mapFrom(srcId) {
    const id = mapNew();
    const m = maps.get(id);
    const arr = arrays.get(Number(srcId));
    if (arr) {
        for (const pair of arr) {
            const entry = arrays.get(Number(pair));
            if (entry && entry.length >= 2) m.set(mapKey(entry[0]), entry[1]);
        }
        return id;
    }
    const other = maps.get(Number(srcId));
    if (other) for (const [k, v] of other) m.set(k, v);
    return id;
}

export function encodeUriComponent(ptr) {
    return writeLengthPrefixedString(encodeURIComponent(readLengthPrefixedString(ptr)));
}
export function decodeUriComponent(ptr) {
    const s = readLengthPrefixedString(ptr);
    try {
        return writeLengthPrefixedString(decodeURIComponent(s));
    } catch {
        // A malformed escape is not a reason to trap the whole module.
        return writeLengthPrefixedString(s);
    }
}

// `a·locale_compare(b)` — JavaScript's `localeCompare`, which every migrated
// sort comparator uses.
export function createArrayFromValues(values) {
    const arrId = arrayNew();
    for (const val of values) {
        arrayPush(arrId, val);
    }
    return arrId;
}

// =============================================================================
// DOM Operations - All strings are length-prefixed (4-byte len + bytes)
// =============================================================================

const domElements = new Map();
let nextDomId = 1;

const SVG_NAMESPACE = 'http://www.w3.org/2000/svg';
const SVG_TAGS = new Set(['svg', 'path', 'circle', 'rect', 'line', 'polyline', 'polygon', 'ellipse', 'g', 'defs', 'use', 'text', 'tspan', 'image', 'clipPath', 'mask', 'pattern', 'linearGradient', 'radialGradient', 'stop', 'symbol', 'marker', 'foreignObject']);

function domCreateElement(tagPtr) {
    const tag = readLengthPrefixedString(tagPtr);
    trace('[dom.create_element]', tag);
    const el = SVG_TAGS.has(tag.toLowerCase())
        ? document.createElementNS(SVG_NAMESPACE, tag)
        : document.createElement(tag);
    const id = nextDomId++;
    domElements.set(id, el);
    return id;
}

function domCreateText(textPtr) {
    const text = readLengthPrefixedString(textPtr);
    trace('[dom.create_text]', text);
    const node = document.createTextNode(text);
    const id = nextDomId++;
    domElements.set(id, node);
    return id;
}

function domSetAttribute(elId, namePtr, valuePtr) {
    const el = domElements.get(Number(elId));
    if (el) {
        const name = readLengthPrefixedString(namePtr);
        const value = readLengthPrefixedString(valuePtr);
        trace('[dom.set_attribute]', elId, name, '=', value);
        el.setAttribute(name, value);
    }
}

function domRemoveAttribute(elId, namePtr) {
    const el = domElements.get(Number(elId));
    if (el) {
        const name = readLengthPrefixedString(namePtr);
        trace('[dom.remove_attribute]', elId, name);
        el.removeAttribute(name);
    }
}

function domSetProperty(elId, namePtr, value) {
    const el = domElements.get(Number(elId));
    if (el) {
        const name = readLengthPrefixedString(namePtr);
        trace('[dom.set_property]', elId, name, '=', value);
        el[name] = value;
    }
}

function domSetInnerHTML(elId, htmlPtr) {
    const el = domElements.get(Number(elId));
    if (el) {
        const html = readLengthPrefixedString(htmlPtr);
        trace('[dom.set_inner_html]', elId, html.substring(0, 50) + '...');
        el.innerHTML = html;
    }
}

function domAppendChild(parentId, childId) {
    const parent = domElements.get(Number(parentId));
    const child = domElements.get(Number(childId));
    if (parent && child) {
        parent.appendChild(child);
    }
}

function domInsertBefore(parentId, newId, refId) {
    const parent = domElements.get(Number(parentId));
    const newNode = domElements.get(Number(newId));
    const ref = domElements.get(Number(refId));
    if (parent && newNode) {
        parent.insertBefore(newNode, ref);
    }
}

function domRemoveChild(parentId, childId) {
    const parent = domElements.get(Number(parentId));
    const child = domElements.get(Number(childId));
    if (parent && child) {
        parent.removeChild(child);
    }
}

function domReplaceChild(parentId, newId, oldId) {
    const parent = domElements.get(Number(parentId));
    const newNode = domElements.get(Number(newId));
    const oldNode = domElements.get(Number(oldId));
    if (parent && newNode && oldNode) {
        parent.replaceChild(newNode, oldNode);
    }
}

function domSetTextContent(elId, textPtr) {
    const el = domElements.get(Number(elId));
    if (el) {
        const text = readLengthPrefixedString(textPtr);
        trace('[dom.set_text_content]', elId, text);
        el.textContent = text;
    }
}

function domGetElementById(idPtr) {
    const id = readLengthPrefixedString(idPtr);
    trace('[dom.get_element_by_id]', id);
    const el = document.getElementById(id);
    if (el) {
        const domId = nextDomId++;
        domElements.set(domId, el);
        return domId;
    }
    return 0;
}

function domQuerySelector(selectorPtr) {
    const selector = readLengthPrefixedString(selectorPtr);
    trace('[dom.query_selector]', selector);
    const el = document.querySelector(selector);
    if (el) {
        const id = nextDomId++;
        domElements.set(id, el);
        return id;
    }
    return 0;
}

function domCloneNode(elId, deep) {
    const el = domElements.get(Number(elId));
    if (el) {
        const clone = el.cloneNode(!!deep);
        const id = nextDomId++;
        domElements.set(id, clone);
        return id;
    }
    return 0;
}

// =============================================================================
// Events
// =============================================================================

const eventListeners = new Map();
let nextListenerId = 1;

function eventsAddListener(elId, typePtr, callbackPtr, flags) {
    const el = domElements.get(Number(elId));
    if (!el) {
        console.warn('[events.add_listener] Element not found:', elId);
        // `-> i32`, so a Number. The success path below already returns one;
        // this early return did not, and a listener on an element that is not
        // there is the common case during a first render.
        return 0;
    }

    const type = readLengthPrefixedString(typePtr);
    const fnIdx = Number(callbackPtr);

    // As for vnode bindings: a missing handler or a trap is thrown from the
    // listener, where the page's error reporting sees it, not console.error'd.
    const listener = () => callTableEntry(fnIdx, `${type} listener`);

    el.addEventListener(type, listener);
    const id = nextListenerId++;
    eventListeners.set(id, { el, type, listener });
    return id; // Return I32 (Number), not BigInt
}

function eventsRemoveListener(listenerId) {
    const id = Number(listenerId);
    const info = eventListeners.get(id);
    if (info) {
        info.el.removeEventListener(info.type, info.listener);
        eventListeners.delete(id);
    }
}

function eventsPreventDefault(eventId) {
    // Simplified
}

function eventsStopPropagation(eventId) {
    // Simplified
}

function eventsGetTarget(eventId) {
    return 0;
}

function eventsGetValue(eventId, resultPtr) {
    return 0;
}

// =============================================================================
// Timing
// =============================================================================

// `Date.now()` — epoch milliseconds, as an i64.
//
// Migrated code meant this every time it said `Date.now()`, and it was routed
// to `timing.now`: milliseconds since the page LOADED, and an F64 besides. So
// every age, staleness check and relative time in the Lares client was
// measuring epoch timestamps against a three-digit number.
function valueDateNow() {
    return BigInt(Date.now());
}

// `new Date(x).toLocaleDateString()` and its siblings.
//
// These were collapsing to `timing_parse(x)·to_string()` — the millisecond
// count itself, rendered into the document: "on 1757325600000" where React
// writes "on 08/09/2025". `kind` picks the method; `opts` is the JSON options
// object, or 0 for none.
function valueDateFormat(msRef, kindRef, optsRef) {
    const ms = Number(jsonResolve(msRef));
    if (!Number.isFinite(ms)) {
        return writeLengthPrefixedString('');
    }
    const kind = kindRef ? String(jsonResolve(kindRef)) : 'datetime';
    const opts = optsRef ? jsonResolve(optsRef) : undefined;
    const d = new Date(ms);
    const options = opts && typeof opts === 'object' ? opts : undefined;
    let out;
    try {
        if (kind === 'date') {
            out = d.toLocaleDateString(undefined, options);
        } else if (kind === 'time') {
            out = d.toLocaleTimeString(undefined, options);
        } else {
            out = d.toLocaleString(undefined, options);
        }
    } catch {
        out = d.toISOString();
    }
    return writeLengthPrefixedString(out);
}

// =============================================================================
// Memory
// =============================================================================

function memoryAlloc(size) {
    return take(align8(size));
}

// CQ-29 (c-1): the bytes up to min(old, new) are kept, the old address is dead (SIGIL-847).
function memoryRealloc(ptr, newSize) {
    return resize(ptr, align8(newSize), memoryFree);
}

// Give back a block `take` handed out; anything else is ignored (SIGIL-1259).
function memoryFree(ptr) {
    const p = Number(ptr);
    if (give(p, getHeapPtr, setHeapPtr)) stringHandles.delete(p);
}

function heapAlloc(size) {
    return BigInt(memoryAlloc(Number(size)));
}

// =============================================================================
// Morpheme (Array) Operations
// =============================================================================

export const arrays = new Map();

// ---------------------------------------------------------------------------
// HashSet. A set is its own host collection, not a map with dummy values: `∀ x
// ∈ set` has to yield the elements, and a map yields `[k, v]` pairs. Ids come
// from the one shared counter, so every dispatcher below can tell the three
// kinds apart by handle alone.
// ---------------------------------------------------------------------------
export const sets = new Map();

function materializeKey(k) {
    return typeof k === 'string' ? BigInt(writeLengthPrefixedString(k)) : BigInt(k);
}

function setNew() {
    const id = nextCollectionId++;
    sets.set(id, new Set());
    return id;
}
function setAdd(setId, v) {
    const s = sets.get(Number(setId));
    if (s) s.add(mapKey(v));
}
export function setHas(setId, v) {
    const s = sets.get(Number(setId));
    return s && s.has(mapKey(v)) ? 1 : 0;
}
function setRemove(setId, v) {
    const s = sets.get(Number(setId));
    if (s) s.delete(mapKey(v));
}
function setLen(setId) {
    const s = sets.get(Number(setId));
    return s ? s.size : 0;
}
function setValues(setId) {
    const s = sets.get(Number(setId));
    return arrayOf(s ? [...s].map(materializeKey) : []);
}
// `HashSet·from(xs)` — an array, another set, or a map's keys.
function setFrom(srcId) {
    const id = setNew();
    const s = sets.get(id);
    const n = Number(srcId);
    const arr = arrays.get(n);
    if (arr) {
        for (const v of arr) s.add(mapKey(v));
        return id;
    }
    const other = sets.get(n);
    if (other) {
        for (const k of other) s.add(k);
        return id;
    }
    const m = maps.get(n);
    if (m) {
        for (const k of m.keys()) s.add(k);
    }
    return id;
}


export function arrayNew() {
    const id = nextCollectionId++;
    arrays.set(id, []);
    return id;
}

export function arrayPush(arrId, value) {
    const arr = arrays.get(Number(arrId));
    if (arr) arr.push(value);
}

export function arrayGet(arrId, index) {
    const n = Number(arrId);
    // `x·get(k)` compiles to THIS import whatever the receiver is, so a map
    // reached it with a key where an index belongs and read past the end of an
    // array it does not have. The host is the only side that knows the kind.
    const m = maps.get(n);
    if (m) {
        const v = m.get(mapKey(index));
        return v === undefined ? 0n : toI64(v);
    }
    const arr = arrays.get(n);
    if (!arr) return 0n;
    // The module declares an i64 result, so the value has to BE a BigInt.
    // An element that arrived as a plain number — anything the host pushed
    // itself — threw "Cannot convert N to a BigInt" at the call boundary,
    // which reads as a compiler bug and is a host one.
    return toI64(arr[Number(index)]);
}

/// Whatever a collection holds, as the i64 the module expects.
export function toI64(v) {
    if (typeof v === 'bigint') return v;
    if (typeof v === 'number') return BigInt(Math.trunc(v));
    if (typeof v === 'boolean') return v ? 1n : 0n;
    if (typeof v === 'string') return BigInt(writeLengthPrefixedString(v));
    return 0n;
}

export function arraySet(arrId, index, value) {
    const arr = arrays.get(Number(arrId));
    if (arr) arr[Number(index)] = value;
}

export function arrayLen(arrId) {
    // `xs·len()` dispatches here for any collection, so a map has to answer
    // too — otherwise `attrs·len()` was 0 for a map with entries in it.
    const n = Number(arrId);
    const arr = arrays.get(n);
    if (arr) return arr.length;
    const m = maps.get(n);
    if (m) return m.size;
    const st = sets.get(n);
    return st ? st.size : 0;
}

// `∀` iterates this. A map becomes its entries — an array of two-element arrays
// — and an array is already itself, so `∀ x ∈ xs` and `∀ (k, v) ∈ m` are one
// loop over different contents. See S57: before this the loop read a 4-byte
// length out of linear memory, which is not where a Vec lives.
function iterOf(id) {
    const n = Number(id);
    if (arrays.has(n)) return n;
    if (maps.has(n)) return mapEntries(n);
    if (sets.has(n)) return setValues(n);
    // Not a collection this runtime knows: iterate nothing rather than trap.
    return arrayNew();
}

// Vec::join(separator). The compiler wraps both pointers to i32 before the
// call and extends the result back to i64.
export function vecJoin(arrId, sepStrRef) {
    const arr = arrays.get(Number(arrId));
    const sep = readLengthPrefixedString(sepStrRef);
    if (!arr) {
        return writeLengthPrefixedString('');
    }
    // Elements are either string handles or numbers; a handle points at a
    // length-prefixed string inside the same linear memory.
    const parts = arr.map((v) => {
        const n = Number(v);
        try {
            return readLengthPrefixedString(n);
        } catch {
            return String(n);
        }
    });
    return writeLengthPrefixedString(parts.join(sep));
}

// A Sigil closure, callable from the host.
//
// The value is the pair `[table_idx, env_ptr]` in linear memory, and the
// calling convention is `(env, args…)` — the same one `call_indirect` uses.
// `null` when the pointer is not a closure, so a caller can fall back rather
// than trap.
function sigilClosure(closurePtr) {
    const ptr = Number(closurePtr);
    const table = wasmExports && wasmExports.__indirect_function_table;
    if (!ptr || !table) return null;
    let tableIdx, env;
    try {
        const view = new DataView(getMemory().buffer);
        tableIdx = Number(view.getBigInt64(ptr, true));
        env = view.getBigInt64(ptr + 8, true);
    } catch {
        return null;
    }
    let fn;
    try {
        fn = table.get(tableIdx);
    } catch {
        return null;
    }
    if (typeof fn !== 'function') return null;
    // Every Sigil closure has one signature, `(env, a0 … aN) -> i64`, so that a
    // table entry and a call site cannot disagree on arity. A caller with fewer
    // arguments pads: an omitted parameter arrives as `undefined`, which the
    // boundary rejects with "Cannot convert undefined to a BigInt".
    return (...args) => {
        const padded = args.slice(0, Math.max(0, fn.length - 1));
        while (padded.length < fn.length - 1) padded.push(0n);
        return fn(env, ...padded);
    };
}

// The higher-order array morphemes. Every one of these used to ignore its
// closure and hand the receiver straight back — `xs·map(f)` returned `xs`,
// `xs·filter(p)` returned `xs`, `xs·fold(f, init)` returned `init`. They
// compiled, validated and reported success, so a view rendered a list of the
// wrong things rather than failing.
//
// A handle that is not an array is returned unchanged: `Option·map` compiles
// to the same import, and that IS the identity on a value the host does not
// hold.
//
// A closure the host cannot call is NOT that case, and must not fall into the
// same guard (SIGIL-175). When the module was instantiated around the runtime
// (a bare WebAssembly.instantiate, so setWasmExports never ran), there is no
// function table to call through, and a shared `if (!arr || !call)` returned
// the receiver unmapped — the exact silent success described above. So the
// array is checked first, and an uncallable closure on a real array throws,
// naming why.
function requireClosure(fnPtr, morpheme) {
    const call = sigilClosure(fnPtr);
    if (call) return call;
    let why;
    if (!wasmExports) {
        why = 'the wasm exports are not registered with this runtime; instantiate through instantiateWasm() or loadWasm(), not a bare WebAssembly.instantiate';
    } else if (!wasmExports.__indirect_function_table) {
        why = 'the module exports no __indirect_function_table to call a closure through';
    } else {
        why = `${Number(fnPtr)} is not a closure pointer`;
    }
    throw new Error(`sigil runtime: ${morpheme}: cannot call its closure: ${why}`);
}

export function arrayMap(arrId, fnPtr) {
    const arr = arrays.get(Number(arrId));
    if (!arr) return Number(arrId);
    const call = requireClosure(fnPtr, 'array_map');
    return arrayOf(arr.map((x) => toI64(call(x))));
}

export function arrayFilter(arrId, fnPtr) {
    const arr = arrays.get(Number(arrId));
    if (!arr) return Number(arrId);
    const call = requireClosure(fnPtr, 'array_filter');
    return arrayOf(arr.filter((x) => truthy(call(x))));
}

// `xs·fold(init, f)`. The INITIAL VALUE comes first — that is the order the
// interpreter accepts, and it is the oracle. The closure itself takes the
// accumulator first, matching Sigil's `|sum, v|`.
export function arrayReduce(arrId, initial, fnPtr) {
    const arr = arrays.get(Number(arrId));
    if (!arr) return toI64(initial);
    const call = requireClosure(fnPtr, 'array_reduce');
    let acc = toI64(initial);
    for (const x of arr) acc = toI64(call(acc, x));
    return acc;
}

export function arrayFind(arrId, fnPtr) {
    const arr = arrays.get(Number(arrId));
    if (!arr) return 0n;
    const call = requireClosure(fnPtr, 'array_find');
    const hit = arr.find((x) => truthy(call(x)));
    return hit === undefined ? 0n : toI64(hit);
}

// The index, or -1. Not an Option: the compiler's callers compare against -1.
export function arrayPosition(arrId, fnPtr) {
    const arr = arrays.get(Number(arrId));
    if (!arr) return -1;
    const call = requireClosure(fnPtr, 'array_position');
    return arr.findIndex((x) => truthy(call(x)));
}

export function arrayAnyBy(arrId, fnPtr) {
    const arr = arrays.get(Number(arrId));
    if (!arr) return 0;
    const call = requireClosure(fnPtr, 'array_any_by');
    return arr.some((x) => truthy(call(x))) ? 1 : 0;
}

export function arrayAllBy(arrId, fnPtr) {
    const arr = arrays.get(Number(arrId));
    if (!arr) return 0;
    const call = requireClosure(fnPtr, 'array_all_by');
    return arr.every((x) => truthy(call(x))) ? 1 : 0;
}

// `xs·flat_map(f)`: each result that is itself an array is spliced in.
export function arrayFlatMap(arrId, fnPtr) {
    const arr = arrays.get(Number(arrId));
    if (!arr) return Number(arrId);
    const call = requireClosure(fnPtr, 'array_flat_map');
    const out = [];
    for (const x of arr) {
        const r = call(x);
        const inner = arrays.get(Number(r));
        if (inner) out.push(...inner);
        else out.push(toI64(r));
    }
    return arrayOf(out);
}

export function arrayFlatten(arrId) {
    const arr = arrays.get(Number(arrId));
    if (!arr) return Number(arrId);
    const out = [];
    for (const x of arr) {
        const inner = arrays.get(Number(x));
        if (inner) out.push(...inner);
        else out.push(toI64(x));
    }
    return arrayOf(out);
}

export function arrayReverse(arrId) {
    const arr = arrays.get(Number(arrId));
    if (!arr) return Number(arrId);
    return arrayOf([...arr].reverse());
}

// What a Sigil closure returning a bool hands back: 0/1 as i64, or a value the
// host is asked to judge. `0n` and `0` are the only falsehoods a predicate can
// return — a string handle is a pointer, and every pointer is truthy.
function truthy(v) {
    if (typeof v === 'bigint') return v !== 0n;
    if (typeof v === 'number') return v !== 0;
    return Boolean(v);
}

// `xs·sort(|a, b| …)`. The comparator is a Sigil closure — the pair
// `[table_idx, env_ptr]` in linear memory — and the uniform calling convention
// is `(env, args…)`, so the host can call it like any other.
export function arraySortBy(arrId, closurePtr) {
    const arr = arrays.get(Number(arrId));
    if (!arr) return Number(arrId);
    const call = requireClosure(closurePtr, 'array_sort_by');
    arr.sort((a, b) => Number(call(a, b)));
    return Number(arrId);
}

export function arraySort(arrId) {
    const arr = arrays.get(Number(arrId));
    if (arr) arr.sort((a, b) => Number(a - b));
    return arrId;
}

export function arrayFirst(arrId) {
    const arr = arrays.get(Number(arrId));
    return arr && arr.length > 0 ? arr[0] : 0n;
}

export function arrayLast(arrId) {
    const arr = arrays.get(Number(arrId));
    return arr && arr.length > 0 ? arr[arr.length - 1] : 0n;
}

export function arrayNth(arrId, n) {
    const arr = arrays.get(Number(arrId));
    return arr ? (arr[Number(n)] ?? 0n) : 0n;
}

export function arraySum(arrId) {
    const arr = arrays.get(Number(arrId));
    return arr ? arr.reduce((a, b) => a + b, 0n) : 0n;
}

export function arrayProduct(arrId) {
    const arr = arrays.get(Number(arrId));
    return arr && arr.length > 0 ? arr.reduce((a, b) => a * b, 1n) : 0n;
}

export function arrayMin(arrId) {
    const arr = arrays.get(Number(arrId));
    return arr && arr.length > 0 ? arr.reduce((a, b) => a < b ? a : b) : 0n;
}

export function arrayMax(arrId) {
    const arr = arrays.get(Number(arrId));
    return arr && arr.length > 0 ? arr.reduce((a, b) => a > b ? a : b) : 0n;
}

export function arrayAll(arrId) {
    const arr = arrays.get(Number(arrId));
    return arr && arr.every(x => x) ? 1 : 0;
}

export function arrayAny(arrId) {
    const arr = arrays.get(Number(arrId));
    return arr && arr.some(x => x) ? 1 : 0;
}

export function arrayRandomElement(arrId) {
    const arr = arrays.get(Number(arrId));
    if (arr && arr.length > 0) {
        return arr[Math.floor(Math.random() * arr.length)];
    }
    return 0n;
}

// Parallel morphemes (simplified - just run sequentially)
export function arrayParallelMap(arrId, fnPtr) { return arrayMap(arrId, fnPtr); }
export function arrayParallelFilter(arrId, fnPtr) { return arrayFilter(arrId, fnPtr); }
export function arrayParallelReduce(arrId, fnPtr, initial) { return arrayReduce(arrId, fnPtr, initial); }

// =============================================================================
// VDOM - Virtual DOM with real DOM rendering
// =============================================================================

const vnodes = new Map();
let nextVnodeId = 1;

// Map vnode IDs to their rendered DOM elements
const vnodeToDom = new Map();
// A mounted fragment has no node of its own; a patch works in its container.
const fragmentContainers = new Map();

function vdomCreateVnode(tagStrRef) {
    const id = nextVnodeId++;
    const tag = readLengthPrefixedString(tagStrRef);
    vnodes.set(id, { tag, props: {}, children: [], isText: false });
    trace(`[vdom.create_vnode] id=${id} tag=${tag}`);
    return id; // Return I32 (Number), not BigInt
}

function vdomCreateTextVnode(textStrRef) {
    const id = nextVnodeId++;
    const text = readLengthPrefixedString(textStrRef);
    vnodes.set(id, { text, isText: true });
    trace(`[vdom.create_text_vnode] id=${id} text=${JSON.stringify(text)}`);
    return id; // Return I32 (Number), not BigInt
}

function vdomCreateFragment() {
    const id = nextVnodeId++;
    vnodes.set(id, { isFragment: true, children: [] });
    trace(`[vdom.create_fragment] id=${id}`);
    return id; // Return I32 (Number), not BigInt
}

function vdomSetVnodeProp(vnodeId, nameStrRef, value) {
    const id = Number(vnodeId);
    const vnode = vnodes.get(id);
    if (vnode && !vnode.isText) {
        const name = readLengthPrefixedString(nameStrRef);
        vnode.props[name] = value;
        trace(`[vdom.set_prop] id=${id} ${name}=${value}`);
    }
}

function vdomSetVnodeStrProp(vnodeId, nameStrRef, valueStrRef) {
    const id = Number(vnodeId);
    const vnode = vnodes.get(id);
    if (vnode && !vnode.isText) {
        const name = readLengthPrefixedString(nameStrRef);
        const value = readLengthPrefixedString(valueStrRef);
        vnode.props[name] = value;
        trace(`[vdom.set_str_prop] id=${id} ${name}=${JSON.stringify(value)}`);
    }
}

function vdomSetVnodeStyle(vnodeId, propStrRef, valueStrRef) {
    const id = Number(vnodeId);
    const vnode = vnodes.get(id);
    if (vnode && !vnode.isText) {
        const prop = readLengthPrefixedString(propStrRef);
        const value = readLengthPrefixedString(valueStrRef);
        vnode.style ??= {};
        vnode.style[prop] = value;
        trace(`[vdom.set_style] id=${id} ${prop}=${JSON.stringify(value)}`);
    }
}

function vdomAppendVnodeChild(parentId, childId) {
    const pId = Number(parentId);
    const cId = Number(childId);
    const parent = vnodes.get(pId);
    if (parent && !parent.isText) {
        parent.children = parent.children || [];
        parent.children.push(cId);
        trace(`[vdom.append_child] parent=${pId} child=${cId}`);
    }
}

// Render a vnode to an actual DOM element
// Call a Sigil handler by its indirect-function-table index, from a DOM
// listener. A handler that is missing or that traps THROWS, naming what it was
// bound to. These paths used to console.error and carry on, so a click whose
// handler failed looked, from above, like a click that worked. Thrown from a
// listener, the error reaches the page's error reporting.
function callTableEntry(index, what) {
    const table = wasmExports && wasmExports.__indirect_function_table;
    let fn = null;
    try { fn = table ? table.get(Number(index)) : null; } catch { fn = null; }
    if (typeof fn !== 'function') {
        throw new Error(`sigil runtime: ${what} is bound to ${index}, which is neither a message id an actor dispatches nor a function-table entry${table ? '' : ' (no wasm exports registered: instantiate through instantiateWasm() or loadWasm())'}`);
    }
    try {
        fn();
    } catch (e) {
        throw new Error(`sigil runtime: ${what} (table entry ${index}) failed: ${e && e.message}`, { cause: e });
    }
}

// An `on<event>` vnode prop. In an actor module the value is a message id, which
// is what `VNode·on_click(message_id: u64)` is declared to take; in a flat FFI
// module it is an indirect-function-table index. Try the dispatcher first — it
// reports false when there are no actors. A message id alone cannot say *which*
// row was clicked, so a sibling `<event>_payload` prop carries the argument.
function bindVnodeEvent(el, name, value, payload) {
    const eventName = name.slice(2).toLowerCase();
    const listener = () => {
        if (typeof value !== 'bigint' && typeof value !== 'number') {
            return;
        }
        if (dispatchMessage(value, payload)) {
            return;
        }
        callTableEntry(value, `${name} handler`);
    };
    el.addEventListener(eventName, listener);
    // Remembered so a patch can tell whether the binding changed, and unbind it.
    (el.__sigilOn ??= {})[name] = { listener, eventName, value, payload };
}

// What an attribute-style prop renders as: a string, or null for "absent".
// Booleans and the i64 `1` are presence flags; anything else non-string is not
// an attribute (it never was: the first render skipped it too).
function attrText(value) {
    if (typeof value === 'string') return value;
    if (value === true || value === 1n || value === 1) return '';
    return null;
}

// Apply a vnode's props to an element: the whole of them on first render
// (`prev` null), or the difference on a patch. One function for both, so a
// patched element cannot end up different from a freshly rendered one.
function applyVnodeProps(el, prev, next) {
    const before = prev ? prev.props || {} : {};
    const after = next.props || {};
    const names = new Set([...Object.keys(before), ...Object.keys(after)]);
    for (const name of names) {
        if (name === 'key' || name.endsWith('_payload') || name.startsWith('q-payload-')) continue;   // never attributes
        const had = Object.prototype.hasOwnProperty.call(before, name);
        const has = Object.prototype.hasOwnProperty.call(after, name);
        const value = after[name];
        if (name.startsWith('q-on-')) {
            const rule = String(after[`q-payload-${name.slice('q-on-'.length)}`] ?? '');
            const bound = el.__sigilOn && el.__sigilOn[name];
            if (bound && has && bound.value === value && bound.payload === rule) continue;
            if (bound) {
                (bound.target || el).removeEventListener(bound.eventName, bound.listener);
                delete el.__sigilOn[name];
            }
            if (has) bindQliphothEvent(el, name, value, rule);
            continue;
        }
        if (name.startsWith('on')) {
            const payload = after[`${name}_payload`] ?? 0;
            const bound = el.__sigilOn && el.__sigilOn[name];
            if (bound && has && bound.value === value && bound.payload === payload) continue;
            if (bound) {
                el.removeEventListener(bound.eventName, bound.listener);
                delete el.__sigilOn[name];
            }
            if (has) bindVnodeEvent(el, name, value, payload);
            continue;
        }
        if (had && has && before[name] === value && prev) continue;
        if (!has) {
            if (name === 'class' || name === 'className') el.removeAttribute('class');
            else if (name === 'innerHTML') el.innerHTML = '';
            else if (name === 'value' && 'value' in el) { el.value = ''; el.removeAttribute('value'); }
            else if (name === 'checked' && 'checked' in el) { el.checked = false; el.removeAttribute('checked'); }
            else el.removeAttribute(name);
            continue;
        }
        if (name === 'class' || name === 'className') {
            // `setAttribute`, not `className`: on an SVG element `className` is
            // a read-only SVGAnimatedString, so assigning it threw and took the
            // whole mount down. Qliphoth's `bell_glyph` is an `<svg>`.
            el.setAttribute('class', String(value));
        } else if (name === 'id') {
            el.id = String(value);
        } else if (name === 'innerHTML') {
            el.innerHTML = String(value);
        } else if (name === 'value' && 'value' in el) {
            // The live value, not the attribute: after the user types, only the
            // property is what they see. Assign only on a real change, because
            // assigning the same string still moves the caret to the end.
            const text = String(attrText(value) ?? value);
            if (el.value !== text) el.value = text;
            if (!prev) el.setAttribute('value', text);
        } else if (name === 'checked' && 'checked' in el) {
            el.checked = attrText(value) !== null && value !== 'false';
        } else {
            const text = attrText(value);
            if (text === null) el.removeAttribute(name);
            else el.setAttribute(name, text);
        }
    }
    // `vdom.set_vnode_style` records a style map. The first render used to
    // ignore it entirely, so those styles were silently dropped.
    const sBefore = prev ? prev.style || {} : {};
    const sAfter = next.style || {};
    for (const prop of Object.keys(sBefore)) {
        if (!(prop in sAfter)) el.style.removeProperty(prop);
    }
    for (const [prop, v] of Object.entries(sAfter)) {
        if (sBefore[prop] !== v || !prev) el.style.setProperty(prop, v);
    }
}

// A vnode's children with fragments spliced in: the order they occupy in the DOM.
function flatChildren(vnode) {
    const out = [];
    for (const id of (vnode && vnode.children) || []) {
        const child = vnodes.get(Number(id));
        if (!child) continue;
        if (child.isFragment) out.push(...flatChildren(child));
        else out.push(Number(id));
    }
    return out;
}

function vnodeKey(id) {
    const v = vnodes.get(id);
    const k = v && !v.isText && v.props ? v.props.key : undefined;
    return k === undefined || k === null ? undefined : String(k);
}

function sameKind(a, b) {
    if (a.isText || b.isText) return Boolean(a.isText && b.isText);
    return String(a.tag).toLowerCase() === String(b.tag).toLowerCase();
}

// Patch the DOM node rendered from `oldId` into what `newId` describes, keeping
// the node itself wherever the kind is unchanged: that is what keeps focus,
// caret, scroll position and any state the browser holds on the element.
// Returns the node now standing for `newId`.
function patchVnode(oldId, newId, dom) {
    const prev = vnodes.get(oldId);
    const next = vnodes.get(newId);
    if (!next) throw new Error(`sigil runtime: diff_and_patch: vnode ${newId} does not exist`);
    if (!prev || !sameKind(prev, next)) {
        const fresh = renderVnodeToDom(newId);
        dom.parentNode.replaceChild(fresh, unbindScoped(dom));
        vnodeToDom.delete(oldId);
        return fresh;
    }
    if (next.isText) {
        if (dom.data !== next.text) dom.data = next.text;
    } else {
        applyVnodeProps(dom, prev, next);
        patchChildren(dom, flatChildren(prev), flatChildren(next));
    }
    if (oldId !== newId) vnodeToDom.delete(oldId);
    vnodeToDom.set(newId, dom);
    return dom;
}

// Children: matched by `key` where the new child has one, by position among the
// unkeyed otherwise. A matched child is patched in place and moved only if it is
// out of position, so an element that is already where it belongs, a focused
// input for one, is never re-inserted.
function patchChildren(parent, oldIds, newIds) {
    const byKey = new Map();
    const unkeyed = [];
    for (const id of oldIds) {
        const k = vnodeKey(id);
        if (k !== undefined) byKey.set(k, id);
        else unkeyed.push(id);
    }
    const used = new Set();
    let nextUnkeyed = 0;
    newIds.forEach((newId, i) => {
        const k = vnodeKey(newId);
        const oldId = k !== undefined ? byKey.get(k) : unkeyed[nextUnkeyed++];
        const oldDom = oldId !== undefined && !used.has(oldId) ? vnodeToDom.get(oldId) : undefined;
        let node;
        if (oldDom && oldDom.parentNode === parent) {
            used.add(oldId);
            node = patchVnode(oldId, newId, oldDom);
        } else {
            node = renderVnodeToDom(newId);
        }
        const at = parent.childNodes[i] || null;
        if (at !== node) parent.insertBefore(node, at);
    });
    for (const oldId of oldIds) {
        if (used.has(oldId)) continue;
        const d = vnodeToDom.get(oldId);
        if (d && d.parentNode === parent) parent.removeChild(unbindScoped(d));
        vnodeToDom.delete(oldId);
    }
}

function renderVnodeToDom(vnodeId) {
    const vnode = vnodes.get(vnodeId);
    if (!vnode) return null;

    if (vnode.isText) {
        const text = document.createTextNode(vnode.text);
        vnodeToDom.set(vnodeId, text);
        return text;
    }

    if (vnode.isFragment) {
        const frag = document.createDocumentFragment();
        for (const childId of (vnode.children || [])) {
            const childDom = renderVnodeToDom(Number(childId));
            if (childDom) frag.appendChild(childDom);
        }
        return frag;
    }

    // Regular element (with SVG namespace support)
    const el = SVG_TAGS.has(vnode.tag.toLowerCase())
        ? document.createElementNS(SVG_NAMESPACE, vnode.tag)
        : document.createElement(vnode.tag);
    applyVnodeProps(el, null, vnode);
    for (const childId of (vnode.children || [])) {
        const childDom = renderVnodeToDom(Number(childId));
        if (childDom) el.appendChild(childDom);
    }
    // Every rendered node is registered, not just the mounted root, so a patch
    // can find the node any old vnode stands for.
    vnodeToDom.set(vnodeId, el);
    return el;
}

function vdomDiffAndPatch(oldId, newId, domId) {
    // A keyed diff. This used to render the new tree and replace the old one
    // wholesale, which dropped focus, caret and scroll on every update: no form
    // survived a re-render. And when the old tree was not found it did nothing
    // at all, silently.
    const oId = Number(oldId);
    const nId = Number(newId);
    const dId = Number(domId);
    const prev = vnodes.get(oId);
    if (prev && prev.isFragment) {
        const container = fragmentContainers.get(oId);
        if (!container) throw new Error(`sigil runtime: diff_and_patch: fragment ${oId} was never mounted`);
        const next = vnodes.get(nId);
        patchChildren(container, flatChildren(prev), next && next.isFragment ? flatChildren(next) : [nId]);
        fragmentContainers.delete(oId);
        fragmentContainers.set(nId, container);
        return;
    }
    const oldDom = vnodeToDom.get(oId) || domElements.get(dId);
    if (!oldDom || !oldDom.parentNode) {
        throw new Error(`sigil runtime: diff_and_patch: vnode ${oId} is not mounted (dom ${dId}); nothing to patch`);
    }
    patchVnode(oId, nId, oldDom);
}

function vdomMountVnode(vnodeId, selectorStrRef) {
    const id = Number(vnodeId);
    const selector = readLengthPrefixedString(selectorStrRef);
    trace(`[vdom.mount] id=${id} selector=${selector}`);

    const container = document.querySelector(selector) || document.getElementById(selector.replace('#', ''));
    if (!container) {
        console.error(`[vdom.mount] Container not found: ${selector}`);
        return 0; // Return I32 (Number), not BigInt
    }

    const dom = renderVnodeToDom(id);
    if (dom) {
        for (const c of container.children) unbindScoped(c); container.innerHTML = ''; // Clear existing content
        if (vnodes.get(id)?.isFragment) fragmentContainers.set(id, container);
        container.appendChild(dom);
        vnodeToDom.set(id, dom);
        trace(`[vdom.mount] Mounted vnode ${id} to ${selector}`);
        return id; // Return I32 (Number), not BigInt
    }
    return 0; // Return I32 (Number), not BigInt
}

function vdomDispose(vnodeId) {
    const id = Number(vnodeId);
    const dom = vnodeToDom.get(id);
    if (dom && dom.parentNode) {
        dom.parentNode.removeChild(unbindScoped(dom));
    }
    vnodeToDom.delete(id);
    vnodes.delete(id);
}

// =============================================================================
// Export Runtime
// =============================================================================

// Debug wrapper to catch BigInt errors
function wrapImports(imports, moduleName) {
    const wrapped = {};
    for (const [name, fn] of Object.entries(imports)) {
        if (typeof fn === 'function') {
            wrapped[name] = (...args) => {
                try {
                    return fn(...args);
                } catch (e) {
                    if (e.message?.includes('BigInt')) {
                        console.error(`[BIGINT ERROR] ${moduleName}.${name}`, args, e);
                    }
                    throw e;
                }
            };
        } else {
            wrapped[name] = fn;
        }
    }
    return wrapped;
}

// The `set` import module, by import name (createImports wraps it).
const setImports = {
    new: setNew,
    from: setFrom,
    add: setAdd,
    has: setHas,
    remove: setRemove,
    len: setLen,
    values: setValues,
};

export function createImports() {
    return {
        console: wrapImports(consoleImports, 'console'),
        map: wrapImports({
            new: mapNew,
            set: mapSet,
            get: mapGet,
            has: mapHas,
            remove: mapRemove,
            len: mapLen,
            is_empty: mapIsEmpty,
            keys: mapKeys,
            values: mapValues,
            entries: mapEntries,
            iter_of: iterOf,
            from: mapFrom,
        }, 'map'),
        set: wrapImports(setImports, 'set'),
        string: wrapImports(stringImports, 'string'),
        float: wrapImports(floatImports, 'float'),
        dom: {
            create_element: domCreateElement,
            create_text: domCreateText,
            set_attribute: domSetAttribute,
            remove_attribute: domRemoveAttribute,
            set_property: domSetProperty,
            set_inner_html: domSetInnerHTML,
            append_child: domAppendChild,
            insert_before: domInsertBefore,
            remove_child: domRemoveChild,
            replace_child: domReplaceChild,
            set_text_content: domSetTextContent,
            get_element_by_id: domGetElementById,
            query_selector: domQuerySelector,
            clone_node: domCloneNode,
        },
        events: {
            add_listener: eventsAddListener,
            remove_listener: eventsRemoveListener,
            prevent_default: eventsPreventDefault,
            stop_propagation: eventsStopPropagation,
            get_target: eventsGetTarget,
            get_value: eventsGetValue,
        },
        // qliphoth_time.js; parse stays here, as it reads the JSON handles (jsonResolve).
        timing: { ...timingImports, parse: timingParse },
        fetch: fetchImports,
        storage: storageImports,
        fs: fsImports,
        hostenv: hostEnvImports,
        router: routerImports,
        memory: {
            alloc: memoryAlloc,
            realloc: memoryRealloc,
            free: memoryFree,
            heap_alloc: heapAlloc,
        },
        math: mathImports,
        crypto: cryptoImports,
        morpheme: morphemeImports,
        vdom: {
            create_vnode: vdomCreateVnode,
            create_text_vnode: vdomCreateTextVnode,
            create_fragment: vdomCreateFragment,
            set_vnode_prop: vdomSetVnodeProp,
            set_vnode_str_prop: vdomSetVnodeStrProp,
            set_vnode_style: vdomSetVnodeStyle,
            append_vnode_child: vdomAppendVnodeChild,
            diff_and_patch: vdomDiffAndPatch,
            mount_vnode: vdomMountVnode,
            dispose: vdomDispose,
        },
        value: {
            to_bool: valueToBool,
            object_values: objectValues,
            object_keys: objectKeys,
            object_entries: objectEntries,
            is_finite: valueIsFinite,
            is_nan: valueIsNaN,
            is_integer: valueIsInteger,
            to_fixed: valueToFixed,
            is_array: valueIsArray,
            type_of: valueTypeOf,
            math_floor: valueMathFloor,
            math_ceil: valueMathCeil,
            math_round: valueMathRound,
            math_trunc: valueMathTrunc,
            math_abs: valueMathAbs,
            math_min: valueMathMin,
            math_max: valueMathMax,
            date_now: valueDateNow,
            date_format: valueDateFormat,
        },
        json: {
            parse: jsonParse,
            stringify: jsonStringify,
            pretty: jsonPretty,
            get: jsonGet,
            set: jsonSet,
        },
        signal: {
            create: signalCreate,
            get: signalGet,
            set: signalSet,
            subscribe: signalSubscribe,
            unsubscribe: signalUnsubscribe,
            batch_start: signalBatchStart,
            batch_end: signalBatchEnd,
            computed: signalComputed,
            effect: signalEffect,
        },
        wasm: qliphothWasmImports({ readLengthPrefixedString, writeSigilString, renderVnodeToDom, vnodes, fragmentContainers, vnodeToDom }),
        promise: {
            new: promiseNew,
            resolve: promiseResolve,
            reject: promiseReject,
            then: promiseThen,
            catch: promiseCatch,
            all: promiseAll,
            race: promiseRace,
            spawn: promiseSpawn,
            yield_now: promiseYieldNow,
            await: promiseAwait,
            continuation: promiseContinuation,
            resume: promiseResume,
        },
        // async module - alias for promise functions with async naming convention
        async: {
            promise_new: promiseNew,
            promise_resolve: promiseResolve,
            promise_reject: promiseReject,
            promise_then: promiseThen,
            promise_catch: promiseCatch,
            promise_all: promiseAll,
            promise_race: promiseRace,
            spawn: promiseSpawn,
            yield_now: promiseYieldNow,
            // Suspending where the host supports it: the WASM stack parks
            // in here until the promise settles. Without JSPI this is the old
            // synchronous reader, which cannot wait and says so by answering 0.
            await_promise: jspiAvailable()
                ? new WebAssembly.Suspending(awaitPromiseAsync)
                : promiseAwait,
            create_continuation: promiseContinuation,
            resume: promiseResume,
        },
        // browser module - window/document access
        browser: {
            // Every one of these is declared `-> i32`. They used to return
            // BigInt, so the call itself threw "Cannot convert a BigInt value
            // to a number" — a whole group that could never be called at all.
            window: () => 0,  // Return handle to window
            document: () => 0,  // Return handle to document
            inner_width: () => (typeof window !== 'undefined' ? window.innerWidth : 1920),
            inner_height: () => (typeof window !== 'undefined' ? window.innerHeight : 1080),
            add_event_listener: (target, event, callback, capture) => {
                // Stub - would need callback registry
                return 0;
            },
            remove_event_listener: (target, listenerId) => {},
            match_media: (query) => 0,
            mql_matches: (mql) => 0,
            mql_add_listener: (mql, callback) => 0,
            mql_remove_listener: (mql, listenerId) => {},
            // Dialogs. Outside a browser they answer the way a dismissed
            // dialog does, so a headless render does not trap.
            confirm: (msgPtr) => {
                const msg = readLengthPrefixedString(msgPtr);
                if (typeof window === 'undefined' || !window.confirm) return 0;
                return window.confirm(msg) ? 1 : 0;
            },
            alert: (msgPtr) => {
                const msg = readLengthPrefixedString(msgPtr);
                if (typeof window !== 'undefined' && window.alert) window.alert(msg);
            },
            prompt: (msgPtr, defPtr) => {
                const msg = readLengthPrefixedString(msgPtr);
                const def = defPtr && !isNone(defPtr) ? readLengthPrefixedString(defPtr) : '';
                if (typeof window === 'undefined' || !window.prompt) {
                    return writeLengthPrefixedString('');
                }
                return writeLengthPrefixedString(window.prompt(msg, def) ?? '');
            },
        },
    };
}

export async function loadWasm(wasmPath, additionalImports = {}, { args = [] } = {}) {
    setProgramArgs(args);
    const imports = createImports();

    // Merge additional imports
    Object.assign(imports, additionalImports);

    const response = await fetch(wasmPath);
    const bytes = await response.arrayBuffer();
    const { instance } = await WebAssembly.instantiate(bytes, imports);

    return { exports: setWasmExports(instance.exports) };
}

// A module that returns a String hands back a heap handle, not text. The host
// has no way to read one without this: `render_vnode_to_string` produced
// perfectly good HTML that nothing on this side could see.
// The other half of `readSigilString`: a caller could read a string out of a
// module and had no way to pass one in, so every exported function taking a
// String was uncallable from the host.
export function writeSigilString(str) {
    return writeLengthPrefixedString(String(str));
}

export function readSigilString(ptr) {
    return readLengthPrefixedString(ptr);
}

// Instantiate from bytes rather than a URL, for callers that are not a browser
// fetch — a Node driver, a test harness.
// An export that may await, as one that returns a promise.
//
// JSPI requires the whole stack between a promising export and a suspending
// import to be WASM, so the entry point has to be wrapped explicitly. Returns
// the export unchanged when JSPI is not available — the call will not suspend,
// which is visible rather than silent because `jspiAvailable()` is false.
export function promising(name) {
    const fn = wasmExports && wasmExports[name];
    if (typeof fn !== 'function') return null;
    return jspiAvailable() ? WebAssembly.promising(fn) : fn;
}

export function instantiateWasm(bytes, additionalImports = {}, { args = [] } = {}) {
    setProgramArgs(args); // hostenv.args (CQ-272 A): what the runner passed, [] when none
    const imports = createImports();
    Object.assign(imports, additionalImports);
    const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes), imports);
    return { exports: setWasmExports(instance.exports) };
}

// Convenience function to mount a vnode to a selector from JS
export function mountVnode(vnodeId, selector) {
    const container = document.querySelector(selector) || document.getElementById(selector.replace('#', ''));
    if (!container) {
        console.error(`[mount] Container not found: ${selector}`);
        return 0;
    }
    const dom = renderVnodeToDom(vnodeId);
    if (dom) {
        for (const c of container.children) unbindScoped(c); container.innerHTML = '';
        container.appendChild(dom);
        vnodeToDom.set(vnodeId, dom);
        trace(`[mount] Mounted vnode ${vnodeId} to ${selector}`);
        return vnodeId;
    }
    return 0;
}

// SigilRuntime class for convenient usage
export class SigilRuntime {
    constructor() {
        this.instance = null;
    }

    getImports() {
        return createImports();
    }

    init(instance) {
        this.instance = instance;
        setWasmExports(instance.exports);
    }

    mount(vnodeId, selector) {
        return mountVnode(vnodeId, selector);
    }
}

export default { createImports, loadWasm, instantiateWasm, mountVnode, readSigilString, SigilRuntime };
