// Keeps linear memory ahead of the heap. A workaround for a compiler fault, not a feature (finding C15 of the site's reports/upstream/sigil-findings.md).
//
// The fault: a compiled `match` on an enum loads the payload slots of its widest variant before it checks the tag, so for a value of a narrower variant that is
// the LAST block of the heap, it reads the 8 or more bytes past the block. The compiler grows memory only when the heap goes BEYOND its end, so a block that ends
// exactly at the end of memory is legal, and the read then traps (`memory access out of bounds`).
//
// The guarantee, in steps (each checked against the code; the site's CLAUDE.md and findings say where):
//   1. Compiled code allocates only while the host has called into the module (a call to an export; the module has no start function, so nothing runs at instantiation).
//      Every such call from this runtime goes through `guardExports`: the events, the location, the timer, the fetch answer, the actor dispatchers, the closures called
//      through the function table, and, because `loadWasm` and `instantiateWasm` hand back the guarded exports, the calls the page's own loader makes (main, restore).
//   2. At the outermost entry, after the host has written whatever strings it passes in (they are written before the call, so they have moved the heap pointer already),
//      memory is grown until `memory size - __heap_ptr >= SLACK`. `__heap_ptr` is an exported global the host reads and writes (the runtime already uses it as the heap pointer).
//   3. The compiled grow (`set_heap_end`) runs only when the heap goes beyond the end of memory, and the host's own allocations during the entry (`hostBump`) reserve their
//      size plus 8. Both only add to the memory size or to the heap pointer, so while the entry allocates less than SLACK minus a margin, the heap pointer stays that margin short of the end, and no
//      block ends at the end, so the eager read of the payload slots stays inside memory (it reaches at most a few words past a block).
//   4. If an entry allocates more than that, the old exposure returns for that entry only; the guard says so (`exceeded`, and one `console.warn`) and the tests assert that it never did.
// Stated limits: a transient peak inside an entry that falls back before the entry ends (the compiler gives back a last box) is not seen; the check is at the end of the entry.
// A module without an exported `__heap_ptr` and `memory` is not guarded (`guarded: false`).
const PAGE = 65536;
export const SLACK = 64 * PAGE;
export const MARGIN = 4096;

// Counters for the tests: `entries` outermost entries, `maxUsed` the most heap one entry moved the pointer, `minAfter` the least `memory - heap` seen at the end of an entry,
// `exceeded` entries that ended with less than MARGIN left or in which memory grew (the slack was used up).
export const stats = { guarded: false, slack: SLACK, margin: MARGIN, entries: 0, maxUsed: 0, minAfter: Infinity, exceeded: 0 };
globalThis.__sigilSlack = stats;

let depth = 0;
let warned = false;

function before(memory, heap) {
    const room = memory.buffer.byteLength - Number(heap.value);
    if (room >= SLACK) return;
    try {
        memory.grow(Math.ceil((SLACK - room) / PAGE));
    } catch (e) {
        throw new RangeError(`Sigil heap exhausted: no room to keep ${SLACK} bytes of memory ahead of the heap (${e.message})`);
    }
}

function wrap(fn, memory, heap) {
    // The runtime pads a closure call by `fn.length` (a wasm function's parameter count), so the wrapper keeps it.
    const guarded = function (...args) {
        if (depth > 0) return fn.apply(this, args);
        before(memory, heap);
        const start = Number(heap.value);
        const size = memory.buffer.byteLength;
        depth++;
        try {
            return fn.apply(this, args);
        } finally {
            depth--;
            const end = Number(heap.value);
            const room = memory.buffer.byteLength - end;
            stats.entries++;
            stats.maxUsed = Math.max(stats.maxUsed, end - start);
            stats.minAfter = Math.min(stats.minAfter, room);
            if (room < MARGIN || memory.buffer.byteLength > size) {
                stats.exceeded++;
                if (!warned) {
                    warned = true;
                    console.warn(`sigil runtime: an entry into the module used up its ${SLACK} bytes of memory slack (heap moved ${end - start}, ${room} left): the out-of-bounds read of finding C15 is possible for it`);
                }
            }
        }
    };
    Object.defineProperty(guarded, 'length', { value: fn.length });
    return guarded;
}

/// The exports with every function (and the function table's `get`) wrapped in the guard. The input is returned as it is when it cannot be guarded.
export function guardExports(exports) {
    // For reproducing the fault on the same driver (the site's reports/upstream/memory-oob): QLIPHOTH_SLACK=off in node's environment leaves the exports unguarded.
    if (globalThis.process && globalThis.process.env && globalThis.process.env.QLIPHOTH_SLACK === 'off') return exports;
    const heap = exports.__heap_ptr;
    const memory = exports.memory;
    if (!(heap instanceof WebAssembly.Global) || !(memory instanceof WebAssembly.Memory)) return exports;
    stats.guarded = true;
    const out = Object.create(null);
    for (const [name, value] of Object.entries(exports)) {
        if (typeof value === 'function') out[name] = wrap(value, memory, heap);
        else if (name === '__indirect_function_table') out[name] = tableOf(value, memory, heap);
        else out[name] = value;
    }
    return out;
}

function tableOf(table, memory, heap) {
    return {
        get: (index) => { const fn = table.get(index); return typeof fn === 'function' ? wrap(fn, memory, heap) : fn; },
        set: (index, fn) => table.set(index, fn),
        grow: (n, init) => table.grow(n, init),
        get length() { return table.length; },
    };
}
