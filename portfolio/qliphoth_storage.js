// SPDX-License-Identifier: MIT OR Apache-2.0
// Copyright (c) 2026 Daemoniorum, LLC

// The `storage` and `router` host modules (localStorage, history and
// location), carved out of sigil_runtime.js at its size ceiling (SIGIL-408),
// byte-identical: the functions are its old Storage and Router sections, and
// the two import tables are createImports' `storage` and `router` objects,
// entry for entry. createImports now passes them.
import { readLengthPrefixedString, writeLengthPrefixedString, arrayNew, arrayPush } from './sigil_runtime.js';

// =============================================================================
// Storage
// =============================================================================

function storageLocalGet(keyPtr) {
    const key = readLengthPrefixedString(keyPtr);
    const value = localStorage.getItem(key);
    if (value) {
        return writeLengthPrefixedString(value);
    }
    return 0;
}

function storageLocalSet(keyPtr, valuePtr) {
    const key = readLengthPrefixedString(keyPtr);
    const value = readLengthPrefixedString(valuePtr);
    localStorage.setItem(key, value);
}

function storageLocalRemove(keyPtr) {
    const key = readLengthPrefixedString(keyPtr);
    localStorage.removeItem(key);
}

function storageLocalClear() {
    localStorage.clear();
}

function storageLocalKeys() {
    const keys = Object.keys(localStorage);
    // Return as morpheme array handle
    const arrId = arrayNew();
    keys.forEach(k => arrayPush(arrId, writeLengthPrefixedString(k)));
    return arrId;
}

// =============================================================================
// Router
// =============================================================================

function routerPushState(urlPtr) {
    const url = readLengthPrefixedString(urlPtr);
    history.pushState(null, '', url);
}

function routerReplaceState(urlPtr) {
    const url = readLengthPrefixedString(urlPtr);
    history.replaceState(null, '', url);
}

function routerGetPathname() {
    return writeLengthPrefixedString(location.pathname);
}

function routerGo(delta) {
    history.go(delta);
}

function routerBack() {
    history.back();
}

function routerForward() {
    history.forward();
}


// The `storage` and `router` import modules, by import name.
export const storageImports = {
        local_get: storageLocalGet,
        local_set: storageLocalSet,
        local_remove: storageLocalRemove,
        local_clear: storageLocalClear,
        local_keys: storageLocalKeys,
};

export const routerImports = {
        push_state: routerPushState,
        replace_state: routerReplaceState,
        get_pathname: routerGetPathname,
        go: routerGo,
        back: routerBack,
        forward: routerForward,
};
