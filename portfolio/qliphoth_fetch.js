// SPDX-License-Identifier: MIT OR Apache-2.0
// Copyright (c) 2026 Daemoniorum, LLC

// The `fetch` import module: the polling registry (start/poll/get_*) and the
// promise-shaped calls from qliphoth_promise.js, by import name. Carved out of
// sigil_runtime.js unchanged (SIGIL-833, CQ-272) so it stays under its size
// baseline while the `hostenv` module is added.
import { readString, writeLengthPrefixedString } from './sigil_runtime.js';
import { promises, fetchRequest, fetchStatus, fetchOk } from './qliphoth_promise.js';

// =============================================================================
// Fetch
// =============================================================================

const fetchRequests = new Map();
let nextFetchId = 1;

function fetchStart(urlPtr, urlLen, method) {
    const url = readString(urlPtr, urlLen);
    const id = nextFetchId++;

    fetch(url)
        .then(res => {
            fetchRequests.set(id, { status: res.status, body: null, done: false, response: res });
            return res.text();
        })
        .then(body => {
            const req = fetchRequests.get(id);
            if (req) {
                req.body = body;
                req.done = true;
            }
        })
        .catch(err => {
            fetchRequests.set(id, { status: 0, body: null, done: true, error: err });
        });

    fetchRequests.set(id, { status: 0, body: null, done: false });
    return id;
}

function fetchPoll(id) {
    const req = fetchRequests.get(Number(id));
    return req?.done ? 1 : 0;
}

function fetchGetStatus(id) {
    const req = fetchRequests.get(Number(id));
    return req?.status ?? 0;
}

function fetchGetBody(id) {
    // A handle from `fetch.request` — the promise-shaped API — keeps its body
    // here rather than in the polling registry below.
    const p = promises.get(Number(id));
    if (p && typeof p.text === 'string') {
        return writeLengthPrefixedString(p.text);
    }
    const req = fetchRequests.get(Number(id));
    if (req?.body) {
        return writeLengthPrefixedString(req.body);
    }
    return 0;
}

function fetchGetHeaders(id) {
    const req = fetchRequests.get(Number(id));
    if (req?.response) {
        const headers = {};
        req.response.headers.forEach((value, key) => {
            headers[key] = value;
        });
        return writeLengthPrefixedString(JSON.stringify(headers));
    }
    return 0;
}

function fetchAbort(id) {
    fetchRequests.delete(Number(id));
}

// The `fetch` import module, by import name.
export const fetchImports = {
    request: fetchRequest,
    status: fetchStatus,
    ok: fetchOk,
    start: fetchStart,
    poll: fetchPoll,
    get_status: fetchGetStatus,
    get_body: fetchGetBody,
    get_headers: fetchGetHeaders,
    abort: fetchAbort,
};
