// SPDX-License-Identifier: MIT OR Apache-2.0
// Copyright (c) 2026 Daemoniorum, LLC

// The `fs` host module: synchronous files for dogma·fs and dogma·path under the
// sigil-lang wasm backend (HOST-CONTRACT.md §3d). Real files under Node; in a
// browser every call answers ENOSYS.
//
// Every parameter and result is an i64, so a BigInt here. A path is a string
// handle; a byte vector is a host array of one BigInt per byte, and a list of
// names is a host array of string handles, both as the module's own pushes
// store them. Failure is never a throw: it is -(errno).
import { arrays, arrayNew, arrayPush, readLengthPrefixedString, writeLengthPrefixedString } from './sigil_runtime.js';
import { strerrorText } from './qliphoth_strerror.js';
import { linuxErrno } from './qliphoth_errno.js';

const ENOSYS = -38n;
const EINVAL = 22;
const EFBIG = 27;

// No static import: this runtime also loads in browsers. Looked up per call,
// so a runtime loaded without `process` still instantiates.
function host() {
    const fs = globalThis.process?.getBuiltinModule?.('node:fs');
    const os = globalThis.process?.getBuiltinModule?.('node:os');
    return fs ? { fs, os } : null;
}

// Linux's number for the error's code name, never the host's own numbering,
// so it always matches fs.strerror's table (SIGIL-834); EIO without one.
function errno(err) {
    return BigInt(-linuxErrno(err?.code));
}

// Run `body(fs, os)` and return its result; ENOSYS without node:fs, -errno on
// any throw (from node:fs or from `process`, as chdir can).
function call(body) {
    const h = host();
    if (!h) return ENOSYS;
    try {
        return body(h.fs, h.os);
    } catch (err) {
        return errno(err);
    }
}

const STRING = (text) => BigInt(writeLengthPrefixedString(text));

function arrayOf(values) {
    const id = arrayNew();
    for (const v of values) arrayPush(id, v);
    return BigInt(id);
}

const PATH = (p) => readLengthPrefixedString(p);

// path_open flags, bit by bit: READ 1, WRITE 2, CREATE 4, TRUNC 8, APPEND 16, EXCL 32.
function openFlags(fs, bits) {
    const b = Number(bits);
    const c = fs.constants;
    const rw = b & 3;
    let f = rw === 3 ? c.O_RDWR : rw === 2 ? c.O_WRONLY : c.O_RDONLY;
    if (b & 4) f |= c.O_CREAT;
    if (b & 8) f |= c.O_TRUNC;
    if (b & 16) f |= c.O_APPEND;
    if (b & 32) f |= c.O_EXCL;
    return f;
}

// WASI filetype numbering.
function fileType(st) {
    if (st.isBlockDevice()) return 1n;
    if (st.isCharacterDevice()) return 2n;
    if (st.isDirectory()) return 3n;
    if (st.isFile()) return 4n;
    if (st.isSocket()) return 6n;
    return 0n;
}

// One read of at most `n` bytes; `position` null is the sequential position.
function fdRead(fs, fd, n, position = null) {
    const buf = Buffer.alloc(Math.max(0, Number(n)));
    const got = fs.readSync(Number(fd), buf, 0, buf.length, position);
    return arrayOf(Array.from(buf.subarray(0, got), (x) => BigInt(x)));
}

// A byte vector's bytes, or null for an array id that does not exist.
function bytesOf(bytesId) {
    const arr = arrays.get(Number(bytesId));
    return arr ? Buffer.from(arr.map((x) => Number(x) & 0xff)) : null;
}

function fdWrite(fs, fd, bytesId) {
    const buf = bytesOf(bytesId);
    if (!buf) return BigInt(-EINVAL);
    return BigInt(fs.writeSync(Number(fd), buf));
}

// At an offset, leaving the descriptor's position (WASI's fd_pread). A
// negative offset is refused before node sees it: readSync reads -1 at the
// current position and moves it. Any other offset goes to readSync as the
// BigInt it arrives as, exactly; past the end it reads nothing.
function fdPread(fs, fd, offset, n) {
    if (offset < 0n) return BigInt(-EINVAL);
    return fdRead(fs, fd, n, offset);
}

// At an offset, leaving the descriptor's position (WASI's fd_pwrite). Node's
// writeSync honours only a number position and writes a BigInt one at the
// current position, so the offset is converted, and one a number can't hold
// exactly (above 2^53-1) is EFBIG. Never pass the BigInt to writeSync. On an
// append descriptor the OS puts the bytes at the end (Linux pwrite(2)).
function fdPwrite(fs, fd, offset, bytesId) {
    if (offset < 0n) return BigInt(-EINVAL);
    if (offset > BigInt(Number.MAX_SAFE_INTEGER)) return BigInt(-EFBIG);
    const buf = bytesOf(bytesId);
    if (!buf) return BigInt(-EINVAL);
    return BigInt(fs.writeSync(Number(fd), buf, 0, buf.length, Number(offset)));
}

function filestat(fs, path) {
    const st = fs.statSync(PATH(path), { bigint: true });
    return arrayOf([fileType(st), st.size, st.mtimeNs]);
}

// The `fs` import module, by import name.
export const fsImports = {
    path_open: (path, flags) => call((fs) => BigInt(fs.openSync(PATH(path), openFlags(fs, flags), 0o666))),
    fd_read: (fd, n) => call((fs) => fdRead(fs, fd, n)),
    fd_write: (fd, bytes) => call((fs) => fdWrite(fs, fd, bytes)),
    fd_pread: (fd, offset, n) => call((fs) => fdPread(fs, fd, offset, n)),
    fd_pwrite: (fd, offset, bytes) => call((fs) => fdPwrite(fs, fd, offset, bytes)),
    fd_close: (fd) => call((fs) => (fs.closeSync(Number(fd)), 0n)),
    path_filestat_get: (path) => call((fs) => filestat(fs, path)),
    path_readdir: (path) => call((fs) => arrayOf(fs.readdirSync(PATH(path)).map(STRING))),
    path_create_directory: (path) => call((fs) => (fs.mkdirSync(PATH(path), { mode: 0o777 }), 0n)),
    path_remove_directory: (path) => call((fs) => (fs.rmdirSync(PATH(path)), 0n)),
    path_unlink_file: (path) => call((fs) => (fs.unlinkSync(PATH(path)), 0n)),
    path_rename: (from, to) => call((fs) => (fs.renameSync(PATH(from), PATH(to)), 0n)),
    // The working directory and the temp dir, as string handles.
    cwd: () => call(() => STRING(globalThis.process.cwd())),
    chdir: (path) => call(() => (globalThis.process.chdir(PATH(path)), 0n)),
    temp_dir: () => call((fs, os) => (os ? STRING(os.tmpdir()) : ENOSYS)),
    // glibc's text for an errno, as a string handle. Needs no host, so never ENOSYS.
    strerror: (n) => STRING(strerrorText(n)),
};
