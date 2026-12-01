// Math imports, carved out of sigil_runtime.js byte-identical (only `export`
// added). Pure: no runtime state.
//
// Under CS35 (SIGIL-882; docs/specs/RUNTIME-MATH-SPEC.md): `clamp` STOPS when
// lo > hi, since no value satisfies both bounds. The float min/max/clamp
// imports are not built: wasm compiles float min/max/clamp inline (sigil-lang
// numeric_methods.rs), so nothing calls them, and their JS Math.min/max would
// contradict CS18's order (NaN greatest; -0.0 == 0.0, a tie to the first).
const notBuilt = (name) => () => {
    throw new Error(`math.${name} is not built: no codegen path calls it; wasm's float min/max/clamp are compiled (SIGIL-882)`);
};

function clampInt(x, lo, hi) {
    if (lo > hi) throw new Error(`clamp: lo > hi (lo = ${lo}, hi = ${hi}): no value satisfies both bounds (CS35)`);
    return x < lo ? lo : (x > hi ? hi : x);
}

// =============================================================================
// Math
// =============================================================================

export const mathImports = {
    sqrt: (x) => Math.sqrt(Number(x)),
    sin: (x) => Math.sin(Number(x)),
    cos: (x) => Math.cos(Number(x)),
    tan: (x) => Math.tan(Number(x)),
    pow: (x, y) => Math.pow(Number(x), Number(y)),
    exp: (x) => Math.exp(Number(x)),
    log: (x) => Math.log(Number(x)),
    floor: (x) => Math.floor(Number(x)),
    ceil: (x) => Math.ceil(Number(x)),
    round: (x) => Math.round(Number(x)),
    abs: (x) => Math.abs(Number(x)),
    abs_int: (x) => x < 0n ? -x : x,
    random: Math.random,
    clamp: notBuilt('clamp'),
    clamp_int: clampInt,
    min: notBuilt('min'),
    max: notBuilt('max'),
    min_int: (a, b) => a < b ? a : b,
    max_int: (a, b) => a > b ? a : b,
    signum: (x) => x > 0 ? 1.0 : (x < 0 ? -1.0 : 0.0),
    signum_int: (x) => x > 0n ? 1n : (x < 0n ? -1n : 0n),
};
