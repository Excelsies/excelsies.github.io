// SPDX-License-Identifier: MIT OR Apache-2.0
// Copyright (c) 2026 Daemoniorum, LLC

// The `morpheme` host module's import table, carved out of sigil_runtime.js's
// createImports at its size ceiling: the entries unchanged. createImports now
// passes `morphemeImports`. The functions it names stay in sigil_runtime.js and
// are imported from it; array_has and array_pop (SIGIL-194) live here.
import {
    arrayNew, vecJoin, arrayPush, arrayGet, arraySet, arrayLen,
    arrayMap, arrayFilter, arrayReduce, arraySort, arraySortBy, arrayFirst,
    arrayLast, arrayNth, arraySum, arrayProduct, arrayMin, arrayMax,
    arrayAll, arrayAny, arrayFind, arrayPosition, arrayAnyBy, arrayAllBy,
    arrayFlatMap, arrayFlatten, arrayReverse, arrayRandomElement, arrayParallelMap, arrayParallelFilter,
    arrayParallelReduce,
    arrays, sets, maps, setHas, mapKey, toI64,
} from './sigil_runtime.js';

// Whether `id` holds `key`, without side effects (SIGIL-194): an Option-making
// call asks this before array_get, since array_get answers 0 both for a stored
// 0 and for "absent". `x·get(k)` reaches array_get whatever the receiver is, so
// this dispatches as array_get does: set, then map, then array (by index).
function arrayHas(id, key) {
    const n = Number(id);
    if (sets.has(n)) return setHas(n, key) ? 1 : 0;
    const m = maps.get(n);
    if (m) return m.has(mapKey(key)) ? 1 : 0;
    const arr = arrays.get(n);
    if (!arr) return 0;
    const i = Number(key);
    return Number.isInteger(i) && i >= 0 && i < arr.length ? 1 : 0;
}

// `v·pop()` (SIGIL-194): removes and returns the last element. The module asks
// array_len first and calls this only when it's above 0, so an empty or
// unknown array answering 0n is defensive.
function arrayPop(id) {
    const arr = arrays.get(Number(id));
    if (!arr || arr.length === 0) return 0n;
    return toI64(arr.pop());
}

// `__end(v)` of a Vec (sigil-lang SIGIL-1472, #3397): the compiler says the Vec's
// owner is done with it, and the array goes. Only the array: its elements are
// ended by the compiler first, as on AOT. A new import, not `memory.free`:
// that takes a heap address, and a collection id is a different number space
// that a grown heap's addresses can reach, so one entry for both could delete
// a live array when a block is freed. Unknown ids (a map's, a set's, an
// already-freed array's) are ignored, so a second end is harmless.
function arrayFree(id) {
    arrays.delete(Number(id));
}

// The `morpheme` import module, by import name.
export const morphemeImports = {
        array_new: arrayNew,
        vec_join: vecJoin,
        array_push: arrayPush,
        array_get: arrayGet,
    array_has: arrayHas,
        array_set: arraySet,
        array_len: arrayLen,
        array_map: arrayMap,
        array_filter: arrayFilter,
        array_reduce: arrayReduce,
        array_sort: arraySort,
        array_sort_by: arraySortBy,
        array_first: arrayFirst,
        array_last: arrayLast,
    array_pop: arrayPop,
    array_free: arrayFree,
        array_nth: arrayNth,
        array_sum: arraySum,
        array_product: arrayProduct,
        array_min: arrayMin,
        array_max: arrayMax,
        array_all: arrayAll,
        array_any: arrayAny,
        array_find: arrayFind,
        array_position: arrayPosition,
        array_any_by: arrayAnyBy,
        array_all_by: arrayAllBy,
        array_flat_map: arrayFlatMap,
        array_flatten: arrayFlatten,
        array_reverse: arrayReverse,
        array_random_element: arrayRandomElement,
        array_parallel_map: arrayParallelMap,
        array_parallel_filter: arrayParallelFilter,
        array_parallel_reduce: arrayParallelReduce,
};
