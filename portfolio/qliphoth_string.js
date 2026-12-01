// SPDX-License-Identifier: MIT OR Apache-2.0
// Copyright (c) 2026 Daemoniorum, LLC

// The `string` host module: most of its functions, and its import table.
// Carved out of sigil_runtime.js at its size ceiling, byte-identical. The
// functions are its old lines 914-1045, and the table is createImports' old
// `string` object with its entries unchanged. createImports now wraps
// `stringImports`. The helpers, the two Maps it reads (arrays, sets) and the
// few string functions still in sigil_runtime.js are imported from it.
import { arrays, maps, sets, createArrayFromValues, isNone, mapKey, readLengthPrefixedString, setHas, writeLengthPrefixedString, stringConcat, stringPush, stringLength, stringSlice, stringEq, stringFromInt, stringFromValue, stringFromUtf8, encodeUriComponent, decodeUriComponent } from './sigil_runtime.js';
import { stringFromFloat } from './qliphoth_float.js';
import { utf8Strict } from './qliphoth_utf8.js';

// SIGIL-659: `length` and `slice` answer in a JS string's UTF-16 units, where
// the interpreter, AOT and rustc count UTF-8 bytes: "é"·len() is 1 and
// "héllo wörld"[3..6] is "lo ", silently. They agree with each other, so
// `&s[p.len()..]` is right by accident, and correcting one alone would break
// it. The three below are for the compiler to move to in one step; `length`
// and `slice` stay as they are for modules already compiled.
const utf8 = new TextEncoder();

// `x·len()`: a string's UTF-8 byte length, as Rust's str::len. `length`
// answers for collections too, so this does.
function stringByteLength(ptr) {
    const n = Number(ptr);
    if (arrays.has(n) || maps.has(n) || sets.has(n)) return stringLength(ptr);
    return utf8.encode(readLengthPrefixedString(ptr)).length;
}

// `s[a..b]`: UTF-8 byte offsets, with Rust's refusals — a reversed range, an
// end past the string, an offset inside a character — thrown, as the
// interpreter stops on them.
function stringSliceBytes(ptr, start, end) {
    const str = readLengthPrefixedString(ptr);
    const bytes = utf8.encode(str);
    const a = Number(start), b = Number(end);
    if (a > b) throw new RangeError(`begin <= end (${a} <= ${b}) when slicing \`${str}\``);
    if (a < 0 || b > bytes.length) throw new RangeError(`byte index ${a < 0 ? a : b} is out of bounds of \`${str}\``);
    for (const i of [a, b]) {
        if (i < bytes.length && (bytes[i] & 0xc0) === 0x80) throw new RangeError(`byte index ${i} is not a char boundary of \`${str}\``);
    }
    return writeLengthPrefixedString(new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes.subarray(a, b)));
}

// `s·slice(a, b)` by character (code point), as the interpreter counts it:
// clamped to the string, a negative index 0, a reversed range empty. `slice`
// counts UTF-16 units, so "a😀bc"·slice(1, 3) is "😀" where it says "😀b".
function stringSliceChars(ptr, start, end) {
    const chars = [...readLengthPrefixedString(ptr)];
    const a = Math.max(0, Number(start)), b = Math.min(chars.length, Number(end));
    return writeLengthPrefixedString(a < b ? chars.slice(a, b).join('') : '');
}

function stringLocaleCompare(aRef, bRef) {
    const a = readLengthPrefixedString(aRef);
    const b = readLengthPrefixedString(bRef);
    return BigInt(a.localeCompare(b));
}

function stringParseInt(ptr) {
    const str = readLengthPrefixedString(ptr);
    return BigInt(parseInt(str, 10) || 0);
}

function stringParseFloat(ptr) {
    const str = readLengthPrefixedString(ptr);
    return parseFloat(str) || 0.0;
}

// Whether the WHOLE text is what Rust's str::parse accepts (SIGIL-359), as an
// i32 1 or 0. parse_int/parse_float above read a prefix ("12px" is 12), so a
// caller that must refuse junk asks these first.
const I64_MIN = -(2n ** 63n), I64_MAX = 2n ** 63n - 1n;
function stringParseIntOk(ptr) {
    const str = readLengthPrefixedString(ptr);
    if (!/^[+-]?\d+$/.test(str)) return 0;
    const v = BigInt(str);
    return v >= I64_MIN && v <= I64_MAX ? 1 : 0;
}

function stringParseFloatOk(ptr) {
    const str = readLengthPrefixedString(ptr);
    return /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(str) || /^[+-]?(inf|infinity|nan)$/i.test(str) ? 1 : 0;
}

// The f64 Rust's str::parse gives, for text parse_float_ok accepted (SIGIL-359).
// parse_float above is JS's parseFloat, which turns inf, infinity and nan
// into 0 and -0 into +0; migrated JS relies on its prefix reading, so it stays.
// Number(t) is correctly rounded like f64::from_str and keeps -0.
function stringParseFloatExact(ptr) {
    const t = readLengthPrefixedString(ptr);
    const m = /^([+-]?)(inf|infinity|nan)$/i.exec(t);
    if (m) return m[2].toLowerCase() === 'nan' ? NaN : (m[1] === '-' ? -Infinity : Infinity);
    return Number(t);
}

function stringLines(ptr) {
    const str = readLengthPrefixedString(ptr);
    const lines = str.split('\n');
    // Return as array handle
    const arr = lines.map(line => writeLengthPrefixedString(line));
    return createArrayFromValues(arr);
}

function stringSplitWhitespace(ptr) {
    const str = readLengthPrefixedString(ptr);
    const parts = str.trim().split(/\s+/).filter(s => s.length > 0);
    const arr = parts.map(part => writeLengthPrefixedString(part));
    return createArrayFromValues(arr);
}

function stringSplit(ptr, delimPtr) {
    const str = readLengthPrefixedString(ptr);
    const delim = readLengthPrefixedString(delimPtr);
    const parts = str.split(delim);
    const arr = parts.map(part => writeLengthPrefixedString(part));
    return createArrayFromValues(arr);
}

function stringTrim(ptr) {
    const str = readLengthPrefixedString(ptr);
    return writeLengthPrefixedString(str.trim());
}

function stringTrimStart(ptr) {
    const str = readLengthPrefixedString(ptr);
    return writeLengthPrefixedString(str.trimStart());
}

function stringTrimEnd(ptr) {
    const str = readLengthPrefixedString(ptr);
    return writeLengthPrefixedString(str.trimEnd());
}

function stringToUppercase(ptr) {
    const str = readLengthPrefixedString(ptr);
    return writeLengthPrefixedString(str.toUpperCase());
}

function stringToLowercase(ptr) {
    const str = readLengthPrefixedString(ptr);
    return writeLengthPrefixedString(str.toLowerCase());
}

function stringContains(ptr, searchPtr) {
    const n = Number(ptr);
    if (sets.has(n)) return setHas(n, searchPtr) ? 1 : 0;
    const arr = arrays.get(n);
    if (arr) {
        const needle = mapKey(searchPtr);
        return arr.some((v) => mapKey(v) === needle) ? 1 : 0;
    }
    const str = readLengthPrefixedString(ptr);
    const search = readLengthPrefixedString(searchPtr);
    return str.includes(search) ? 1 : 0;
}

function stringStartsWith(ptr, prefixPtr) {
    const str = readLengthPrefixedString(ptr);
    const prefix = readLengthPrefixedString(prefixPtr);
    return str.startsWith(prefix) ? 1 : 0;
}

function stringEndsWith(ptr, suffixPtr) {
    const str = readLengthPrefixedString(ptr);
    const suffix = readLengthPrefixedString(suffixPtr);
    return str.endsWith(suffix) ? 1 : 0;
}

function stringReplace(ptr, fromPtr, toPtr) {
    const str = readLengthPrefixedString(ptr);
    const from = readLengthPrefixedString(fromPtr);
    const to = readLengthPrefixedString(toPtr);
    return writeLengthPrefixedString(str.replaceAll(from, to));
}

// `s.indexOf(x)` and `s.lastIndexOf(x)` — -1 when absent, as JavaScript's are.
function stringIndexOf(ptr, needlePtr) {
    const str = readLengthPrefixedString(ptr);
    const needle = readLengthPrefixedString(needlePtr);
    return BigInt(str.indexOf(needle));
}

function stringLastIndexOf(ptr, needlePtr) {
    const str = readLengthPrefixedString(ptr);
    const needle = readLengthPrefixedString(needlePtr);
    return BigInt(str.lastIndexOf(needle));
}

// `s.padStart(n, pad)` and `s.padEnd(n, pad)`.
//
// Migrated code formats timestamps and ids with these; without them they
// reached the module as undefined functions.
function stringPadStart(ptr, len, padPtr) {
    const str = readLengthPrefixedString(ptr);
    const pad = padPtr && !isNone(padPtr) ? readLengthPrefixedString(padPtr) : ' ';
    return writeLengthPrefixedString(str.padStart(Number(len), pad || ' '));
}

function stringPadEnd(ptr, len, padPtr) {
    const str = readLengthPrefixedString(ptr);
    const pad = padPtr && !isNone(padPtr) ? readLengthPrefixedString(padPtr) : ' ';
    return writeLengthPrefixedString(str.padEnd(Number(len), pad || ' '));
}

function stringChars(ptr) {
    const str = readLengthPrefixedString(ptr);
    const chars = [...str].map(ch => writeLengthPrefixedString(ch));
    return createArrayFromValues(chars);
}

// Helper for string functions that return arrays

// The `string` import module, by import name (createImports wraps it).
export const stringImports = {
        concat: stringConcat,
        push: stringPush,
        length: stringLength,
        slice: stringSlice,
    byte_length: stringByteLength,
    slice_bytes: stringSliceBytes,
    slice_chars: stringSliceChars,
        eq: stringEq,
        from_int: stringFromInt,
        from_value: stringFromValue,
        from_float: stringFromFloat,
        from_utf8: stringFromUtf8,
        // Rust's from_utf8: the text, or valid_up_to and error_len (SIGIL-853).
        from_utf8_strict: utf8Strict,
        parse_int: stringParseInt,
        parse_float: stringParseFloat,
    parse_int_ok: stringParseIntOk,
    parse_float_ok: stringParseFloatOk,
    parse_float_exact: stringParseFloatExact,
        lines: stringLines,
        split_whitespace: stringSplitWhitespace,
        split: stringSplit,
        trim: stringTrim,
        trim_start: stringTrimStart,
        trim_end: stringTrimEnd,
        to_uppercase: stringToUppercase,
        to_lowercase: stringToLowercase,
        contains: stringContains,
        starts_with: stringStartsWith,
        ends_with: stringEndsWith,
        locale_compare: stringLocaleCompare,
        encode_uri_component: encodeUriComponent,
        decode_uri_component: decodeUriComponent,
        replace: stringReplace,
        chars: stringChars,
        index_of: stringIndexOf,
        last_index_of: stringLastIndexOf,
        pad_start: stringPadStart,
        pad_end: stringPadEnd,
};
