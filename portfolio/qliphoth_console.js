// SPDX-License-Identifier: MIT OR Apache-2.0
// Copyright (c) 2026 Daemoniorum, LLC

// The `console` host module, carved out of sigil_runtime.js at its size
// ceiling, byte-identical: the functions are its old Console section, and the
// table is createImports' old `console` object, entry for entry.
import { readString, readLengthPrefixedString } from './sigil_runtime.js';

// The runtime's own call tracing (`[string.concat] ...`) is OFF unless asked
// for (SIGIL-890): QLIPHOTH_TRACE=1 under Node, globalThis.QLIPHOTH_TRACE in a
// page, or setTracing(true). It went to console.log with the program's own
// lines, so a host that did not filter printed it as the program's output.
let tracing = typeof process !== 'undefined' && process.env?.QLIPHOTH_TRACE === '1';
export function setTracing(on) { tracing = Boolean(on); }
export function trace(...args) {
    if (tracing || globalThis.QLIPHOTH_TRACE === true) console.debug(...args);
}

// =============================================================================
// Console
// =============================================================================

// `print` and `eprint` do not end the line (SIGIL-663). A console has no
// partial-line write, so their text is held: each complete line is written at
// once, and only the unfinished tail waits for the next line end, or for
// flushConsole, which the host calls when the program is over. Not even under
// Node is it written straight to process.stdout: a host that reads console.log
// (sigil-lang's run-wasm.mjs does) would see it out of order. A host may give
// a partial writer instead (setPartialWrites). With nothing held, every line
// is written exactly as before.
const held = { out: '', err: '' };
let partial = null;

// A host's partial writer, `(stream, text)` with stream 'out' or 'err', or
// null (the default) to hold.
export function setPartialWrites(writer) { partial = writer; }

// A number as console.log writes it: -0 stays -0.
function shown(value) {
    return typeof value === 'number' && Object.is(value, -0) ? '-0' : String(value);
}

function emit(stream, value, write = stream === 'out' ? console.log : console.error) {
    if (held[stream] === '') {
        write(value);
        return;
    }
    const line = held[stream] + shown(value);
    held[stream] = '';
    write(line);
}

function hold(stream, text) {
    if (partial) {
        partial(stream, text);
        return;
    }
    const all = held[stream] + text;
    const end = all.lastIndexOf('\n');
    held[stream] = all.slice(end + 1);
    if (end >= 0) (stream === 'out' ? console.log : console.error)(all.slice(0, end));
}

// Write any held text as its own line: the end of the program's output.
export function flushConsole() {
    for (const stream of ['out', 'err']) {
        if (held[stream] !== '') emit(stream, '');
    }
}

function consoleWrite(strRef) {
    hold('out', readLengthPrefixedString(strRef));
}

function consoleWriteErr(strRef) {
    hold('err', readLengthPrefixedString(strRef));
}

function consoleLogI64(value) {
    emit('out', String(value));
}

function consoleLogF64(value) {
    emit('out', value);
}

function consoleLogStr(ptr, len) {
    emit('out', readString(ptr, len));
}

// The program's lines are written bare, as `sigil run` prints them (SIGIL-890):
// a plain host's stdout is the program's text, with no `[sigil]` tag.
//
// console.log / warn / error take a single length-prefixed string pointer, not
// the (ptr, len) pair `log_str` takes. The compiler has emitted all three since
// the string macros landed; this runtime implemented none of them, and a WASM
// module that imports a function the runtime does not provide does not degrade
// — `WebAssembly.instantiate` throws and nothing runs at all.
function consoleLog(strRef) {
    emit('out', readLengthPrefixedString(strRef));
}

function consoleWarn(strRef) {
    emit('err', readLengthPrefixedString(strRef), console.warn);
}

function consoleError(strRef) {
    emit('err', readLengthPrefixedString(strRef));
}

function consolePrint(value) {
    emit('out', value);
}

// The `console` import module, by import name (createImports wraps it).
export const consoleImports = {
    log_i64: consoleLogI64,
    log_f64: consoleLogF64,
    log_str: consoleLogStr,
    print: consolePrint,
    println_i64: consoleLogI64,
    println_f64: consoleLogF64,
    println_str: consoleLogStr,
    println: consolePrint,
    log: consoleLog,
    warn: consoleWarn,
    error: consoleError,
    write: consoleWrite,
    write_err: consoleWriteErr,
    // A compiled `main` calls it as it returns, so no host has to (SIGIL-663).
    flush: flushConsole,
};
