// SPDX-License-Identifier: MIT OR Apache-2.0
// Copyright (c) 2026 Daemoniorum, LLC

// The host's allocator over the module's linear memory, with a real free
// (SIGIL-1259). `memory.free` was a no-op (SIGIL-847): every String a program
// outgrew or ended was kept, and the 16 MiB cap trapped -- a single 64 KiB
// String built by 1,024 pushes did, and so did 2,000 rites that each built and
// dropped 8 KiB.
//
// The pointer this bumps is the module's shared `__heap_ptr` (sigil_runtime.js's
// getHeapPtr/setHeapPtr): the module bumps it inline for its own small boxes,
// and those are never recorded here, so a free of one does nothing. What this
// hands out is recorded with its size; `give` of a recorded block returns it to
// a free list kept in address order, merged with free neighbours, and a free
// block that ends at the heap pointer lowers the pointer, since nothing lies
// above it. `take` reuses the first free block that fits, split when the rest
// is worth keeping, and bumps otherwise. A `give` of anything unrecorded -- a
// literal in the data section, a module box, a block already given -- is
// ignored, so a stray free never hands the same memory out twice.

/// Every block handed out by `take`: address -> bytes reserved.
const live = new Map();
/// Free blocks in address order, each `{ ptr, size }`.
const free = [];

/// Smallest remainder worth keeping as its own free block when one is split.
const MIN_SPLIT = 16;

/// The host's memory and heap pointer, set once by sigil_runtime.js (`heapMemory`).
let host = null;
/// Calls and outcomes, for QLIPHOTH_HEAP_STATS and the tests.
const counts = { takes: 0, gives: 0, given: 0 };

const env = (name) => globalThis.process?.env?.[name] === '1';

/// The runtime's memory (`buffer()`), growth (`reserve(n)`) and heap pointer
/// (`top()`, `setTop(p)`): what the default bump and poisoning need.
export function heapMemory(buffer, reserve, top, setTop) {
    host = { buffer, reserve, top, setTop };
}

/// `size` bytes at the top of the heap, growing memory if they do not fit.
function hostBump(size) {
    host.reserve(size + 8);
    const ptr = Number(host.top());
    host.setTop(ptr + size);
    return ptr;
}

// QLIPHOTH_HEAP_STATS=1 (stderr) or =<file> (appended): say at exit how many
// blocks were handed out, how many frees were asked for, and how many gave a
// block back. A compiled program that never frees shows `gives 0`, which is what
// tells a free that is never called from a free that is called safely.
const statsTo = globalThis.process?.env?.QLIPHOTH_HEAP_STATS;
if (statsTo && globalThis.process?.on) {
    globalThis.process.on('exit', () => {
        const line = `qliphoth-heap: takes ${counts.takes} gives ${counts.gives} given ${counts.given}\n`;
        if (statsTo === '1') process.stderr.write(line);
        else process.getBuiltinModule('fs').appendFileSync(statsTo, line);
    });
}

/// `size` rounded up to a multiple of 8, so every block starts aligned.
export function align8(size) {
    return (Number(size) + 7) & ~7;
}

/// `size` bytes (a multiple of 8): a recorded free block that fits, else
/// `bump(size)`, which grows the heap and returns where the bytes start.
export function take(size, bump = hostBump) {
    counts.takes++;
    for (let i = 0; i < free.length; i++) {
        const block = free[i];
        if (block.size < size) continue;
        const rest = block.size - size;
        if (rest >= MIN_SPLIT) {
            block.ptr += size;
            block.size = rest;
            live.set(block.ptr - size, size);
            return block.ptr - size;
        }
        free.splice(i, 1);
        live.set(block.ptr, block.size);
        return block.ptr;
    }
    const ptr = bump(size);
    live.set(ptr, size);
    return ptr;
}

/// Give back the block at `ptr`, if `take` handed it out and it is not yet
/// given back: true when it was. `top()` reads the heap pointer and
/// `setTop(p)` lowers it.
export function give(ptr, top, setTop) {
    counts.gives++;
    ptr = Number(ptr);
    const size = live.get(ptr);
    if (size === undefined) return false;
    live.delete(ptr);
    counts.given++;
    // QLIPHOTH_HEAP_POISON=1: a given-back block is filled with 0xDD first, so
    // anything that still reads it reads the marker, not its old bytes.
    if (env('QLIPHOTH_HEAP_POISON') && host) new Uint8Array(host.buffer()).fill(0xdd, ptr, ptr + size);
    let at = free.findIndex((b) => b.ptr > ptr);
    if (at < 0) at = free.length;
    free.splice(at, 0, { ptr, size });
    // Merge with the next free block, then with the previous one.
    if (at + 1 < free.length && free[at].ptr + free[at].size === free[at + 1].ptr) {
        free[at].size += free[at + 1].size;
        free.splice(at + 1, 1);
    }
    if (at > 0 && free[at - 1].ptr + free[at - 1].size === free[at].ptr) {
        free[at - 1].size += free[at].size;
        free.splice(at, 1);
    }
    // A free block that ends where the heap does lowers it: nothing is above.
    const last = free[free.length - 1];
    if (last && last.ptr + last.size === Number(top())) {
        setTop(last.ptr);
        free.pop();
    }
    return true;
}

/// Resize the block at `ptr` to `size` bytes (a multiple of 8): CQ-29's (c-1)
/// (SIGIL-847). A new block is taken while the old one is still held, so it can't
/// be the old one; the bytes up to min(old, new) are copied into it; then
/// `free(ptr)` gives the old one back, so its address is dead. The memory is
/// read after the take, which may have grown it. A resize of 0 is a take. Any other address not handed out by `take` has no
/// recorded size, and the resize refuses, naming it.
export function resize(ptr, size, free) {
    ptr = Number(ptr);
    if (ptr === 0) return take(size);
    const old = live.get(ptr);
    if (old === undefined) {
        throw new Error(`memory.realloc of ${ptr}: not handed out by the host, so its size is unknown (SIGIL-847)`);
    }
    const q = take(size);
    new Uint8Array(host.buffer()).copyWithin(q, ptr, ptr + Math.min(old, size));
    free(ptr);
    return q;
}

/// Bytes reserved for the block at `ptr` (a multiple of 8), or undefined when
/// `take` did not hand it out or it was given back (SIGIL-2340).
export function blockSize(ptr) {
    return live.get(Number(ptr));
}

/// Whether `ptr` is a block handed out and not given back.
export function isLive(ptr) {
    return live.has(Number(ptr));
}

/// Bytes recorded as handed out, and as free: for the runtime's tests.
export function heapStats() {
    let held = 0;
    for (const size of live.values()) held += size;
    const spare = free.reduce((n, b) => n + b.size, 0);
    return { held, spare, blocks: live.size, holes: free.length };
}

/// Calls of take and give, and gives that returned a block: for the tests.
export function heapCounts() {
    return { ...counts };
}

/// `n` bytes of the host's memory at `ptr`: for the tests.
export function heapBytes(ptr, n) {
    return Array.from(new Uint8Array(host.buffer(), Number(ptr), n));
}
