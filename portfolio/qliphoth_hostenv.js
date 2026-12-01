// SPDX-License-Identifier: MIT OR Apache-2.0
// Copyright (c) 2026 Daemoniorum, LLC

// The `hostenv` host module: the program's environment and arguments under the
// sigil-lang wasm backend (CQ-272: E (e-1), B (b-2), A (a-2); import names
// agreed with sigil-lang's lane, SIGIL-1920).
//
// - The environment is the process's own, as raw bytes: /proc/self/environ,
//   never process.env, whose values are already decoded (a byte that is not
//   UTF-8 is U+FFFD there). A host that cannot give the bytes (a browser
//   page, a Node without /proc) answers -38 (ENOSYS), which dogma·env reads
//   as EnvError·NoEnvironment (CQ-281). /proc/self/environ is the environment
//   the process was started with: a later change to process.env is not seen.
// - The arguments are the ones the runner passed at instantiation
//   (`instantiateWasm(bytes, imports, { args })`), [] when it passed none. The
//   runtime never reads process.argv: only the runner knows which of its
//   entries are the program's. `argvBytes()` gives the runner those entries as
//   raw bytes to choose from.
//
// Every import result is an i64: a host array (one BigInt per byte, or one
// byte-array id per entry), or -(errno): -2 (ENOENT) an unset variable,
// -38 (ENOSYS) no environment.
import { arrayNew, arrayPush, readLengthPrefixedString } from './sigil_runtime.js';

const ENOENT = -2n;
const ENOSYS = -38n;
const EQUALS = 0x3d;

// Looked up per call, never statically imported: this runtime also loads in
// browsers, and a runtime loaded without `process` still instantiates.
function procEntries(file) {
    const fs = globalThis.process?.getBuiltinModule?.('node:fs');
    if (!fs) return null;
    let buf;
    try {
        buf = fs.readFileSync(file);
    } catch {
        return null;
    }
    // Each entry ends in a NUL; an empty argument is an empty entry.
    const out = [];
    let start = 0;
    for (let i = 0; i < buf.length; i++) {
        if (buf[i] === 0) {
            out.push(Uint8Array.prototype.slice.call(buf, start, i));
            start = i + 1;
        }
    }
    if (start < buf.length) out.push(Uint8Array.prototype.slice.call(buf, start));
    return out;
}

function byteArray(bytes) {
    const id = arrayNew();
    for (const b of bytes) arrayPush(id, BigInt(b));
    return BigInt(id);
}

function listArray(entries) {
    const id = arrayNew();
    for (const e of entries) arrayPush(id, byteArray(e));
    return BigInt(id);
}

// `NAME=value` whose name is exactly `name`: its value's bytes, else null.
function valueOf(entry, name) {
    if (entry.length <= name.length || entry[name.length] !== EQUALS) return null;
    for (let i = 0; i < name.length; i++) if (entry[i] !== name[i]) return null;
    return entry.subarray(name.length + 1);
}

let programArgs = [];

// The arguments for the next instantiation: each a Uint8Array (its bytes, as
// given) or a string (its UTF-8). Anything else is refused, loudly.
export function setProgramArgs(args = []) {
    if (!Array.isArray(args)) throw new TypeError('hostenv: args must be an array');
    programArgs = args.map((a, i) => {
        if (a instanceof Uint8Array) return Uint8Array.from(a);
        if (typeof a === 'string') return new TextEncoder().encode(a);
        throw new TypeError(`hostenv: argument ${i} is neither a Uint8Array nor a string`);
    });
}

// process.argv's entries as raw bytes from /proc/self/cmdline, index for
// index (node's own flags, and a `--` node consumed, are not among them), or
// null where that cannot be read or does not line up: a runner then passes
// no arguments, never decoded text (CQ-272's Bytes condition).
export function argvBytes() {
    const p = globalThis.process;
    const argv = p?.argv;
    if (!Array.isArray(argv) || argv.length === 0) return null;
    const raw = procEntries('/proc/self/cmdline');
    if (!raw || raw.length < argv.length) return null;
    const out = [raw[0], ...raw.slice(raw.length - (argv.length - 1))];
    const text = new TextDecoder('utf-8', { ignoreBOM: true }); // a leading U+FEFF is text (SIGIL-1088)
    const resolve = p.getBuiltinModule?.('node:path')?.resolve;
    for (let i = 1; i < argv.length; i++) {
        const t = text.decode(out[i]);
        if (t === argv[i]) continue;
        if (i === 1 && resolve && resolve(t) === argv[1]) continue;
        return null;
    }
    return out;
}

// The `hostenv` import module, by import name.
export const hostEnvImports = {
    present: () => (procEntries('/proc/self/environ') ? 0n : ENOSYS),
    entries: () => {
        const env = procEntries('/proc/self/environ');
        return env ? listArray(env) : ENOSYS;
    },
    get: (nameHandle) => {
        const env = procEntries('/proc/self/environ');
        if (!env) return ENOSYS;
        const name = new TextEncoder().encode(readLengthPrefixedString(nameHandle));
        for (const e of env) {
            const v = valueOf(e, name);
            if (v) return byteArray(v);
        }
        return ENOENT;
    },
    args: () => listArray(programArgs),
};
