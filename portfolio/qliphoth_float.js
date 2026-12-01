// SPDX-License-Identifier: MIT OR Apache-2.0
// Copyright (c) 2026 Daemoniorum, LLC

// The `float` host module: `float.repr(x)`, Sigil's `float_repr` (SIGIL-514),
// the one float primitive a tome cannot write in Sigil. It returns the SHORTEST
// digits that read back to x, spelled exactly as Rust's `{:e}` renders them:
// 1e21, 1.5e300, 5e-324, 3.0000000000000004e-1, -0e0, NaN, inf, -inf.
//
// Layout -- where JSON puts ".0", when it switches to exponent form -- is NOT
// here: it is written once, in Sigil, in dogma's json tome. This is only the
// digits, and they must be byte-identical to the interpreter's `{:e}` and the
// C runtime's sigil_float_repr. Proven over 400k doubles (SIGIL-515).
//
// NOT String(x) / x.toString(): that is JS's layout (1e+21, and -0 as "0"),
// which is why wasm float Display disagrees with the interpreter (SIGIL-507).
// toExponential() with no argument is specified to give as many digits as are
// needed to be unique -- the shortest round trip -- but it drops -0's sign and
// spells the exponent "e+21"; both are corrected here.
//
// And it breaks an EXACT TIE the other way (SIGIL-536). When x's exact decimal
// value is halfway between the two shortest candidates, JS takes the EVEN one
// and Rust the one ABOVE (measured over 200,000 ties: always above). So
// 2217584071010271.25 was ...712e15 here and ...713e15 in `sigil run`, for half
// of all ties -- and both read back, so the 400k random doubles, which almost
// never land on a tie, could not see it. The tie is detected exactly, in
// integers, and the candidate above taken when it reads back, as Rust does.
//
// Its own module because sigil_runtime.js is at its size ceiling; the string
// is an i64 handle, as json.*'s are.
import { fmaF32, fmaF64 } from './qliphoth_fma.js';
import { writeLengthPrefixedString } from './sigil_runtime.js';
import { trace } from './qliphoth_console.js';

const TEN_18 = 10n ** 18n;

// |x|'s exact decimal digits and exponent, when they end in the tie digit
// within 18 significant digits -- the only ties at 17 digits or fewer that can
// read back -- else null. x = m * 2^e with m odd. An integer (e >= 0) has none:
// its 5 would sit at 10^e, half a step of 5 * 10^e, wider than the values
// reading back to x (at most 2^e either side). For e < 0, x = m * 5^-e / 10^-e,
// whose digits are those of m * 5^-e: they end in 5, as m is odd.
function tieDigits(x) {
    const view = new DataView(new ArrayBuffer(8));
    view.setFloat64(0, Math.abs(x));
    const bits = view.getBigUint64(0);
    const biased = Number((bits >> 52n) & 0x7ffn);
    let m = bits & 0xfffffffffffffn;
    let e = biased ? biased - 1075 : -1074;
    if (biased) m |= 1n << 52n;
    while ((m & 1n) === 0n) { m >>= 1n; e++; }
    if (e >= 0) return null;
    for (let i = 0; i < -e; i++) {
        m *= 5n;
        if (m >= TEN_18) return null;
    }
    const digits = m.toString();
    return { digits, exp: digits.length - 1 + e };
}

// Rust's shortest `{:e}` digits for a finite, nonzero x.
function shortestE(x) {
    const text = x.toExponential().replace('e+', 'e');
    const tie = tieDigits(x);
    if (!tie) return text;
    const n = tie.digits.length - 1; // the length at which x is halfway
    if (text.split('e')[0].replace(/[-.]/g, '').length !== n) return text;
    let above = (BigInt(tie.digits.slice(0, n)) + 1n).toString();
    let exp = tie.exp;
    if (above.length > n) { above = above.slice(0, n); exp += 1; } // 9.99 -> 1.00, a place up
    const spelled = (x < 0 ? '-' : '') + above[0] + (n > 1 ? '.' + above.slice(1) : '') + 'e' + exp;
    return Number(spelled) === x ? spelled : text;
}

export function floatRepr(x) {
    let text;
    if (Number.isNaN(x)) text = 'NaN';
    else if (x === Infinity) text = 'inf';
    else if (x === -Infinity) text = '-inf';
    else if (Object.is(x, -0)) text = '-0e0';
    else if (x === 0) text = '0e0';
    else text = shortestE(x);
    return BigInt(writeLengthPrefixedString(text));
}

// `string.from_float`: an f64's `{}` text, as Rust writes it (SIGIL-507;
// docs/specs/RUNTIME-FLOAT-DISPLAY-SPEC.md). C13 and its "plain" ruling: the
// shortest digits that read back, laid out plainly, never an exponent; no
// point on a whole number; -0 keeps its sign (F1). The digits are float.repr's,
// so an exact tie goes above, as in Rust (SIGIL-536). Not String(x): that is
// JS's layout (1e-7, 1e+300, -0 as "0").
export function displayText(x) {
    if (Number.isNaN(x)) return 'NaN';
    if (x === Infinity) return 'inf';
    if (x === -Infinity) return '-inf';
    if (x === 0) return Object.is(x, -0) ? '-0' : '0';
    const [mantissa, exp] = shortestE(x).split('e');
    const sign = mantissa[0] === '-' ? '-' : '';
    const digits = mantissa.replace(/[-.]/g, '');
    const e = Number(exp);
    const n = digits.length;
    if (e >= n - 1) return sign + digits + '0'.repeat(e - n + 1);
    if (e >= 0) return sign + digits.slice(0, e + 1) + '.' + digits.slice(e + 1);
    return sign + '0.' + '0'.repeat(-e - 1) + digits;
}

export function stringFromFloat(value) {
    const str = displayText(value);
    trace('[string.from_float]', value, '=>', JSON.stringify(str));
    return writeLengthPrefixedString(str);
}

// `float.to_fixed(x, digits)`: Rust's `{:.N}` of an f64, x's EXACT value
// rounded to `digits` places (SIGIL-610). The `{:.2}` that wasm wrote as the
// plain value. Not `value.to_fixed`, which is JS-interop: it takes a JS value
// and keeps JS's rounding.
//
// toFixed is exact -- it rounds x's exact binary value, not its shortest
// digits -- but breaks an exact TIE away from zero (0.125 -> "0.13", 2.5 ->
// "3"), where Rust takes the EVEN neighbour ("0.12", "2"). A tie at d places
// is x = (2k + 1) / (2 * 10^d); x is dyadic, so that holds exactly when
// x * 2^(d + 1) is an odd integer, and scaling by a power of two is exact.
// toFixed also spells |x| >= 1e21 in exponent form, where Rust writes every
// digit (an integer there, so BigInt has them), and NaN and the infinities
// are Rust's words. The sign is kept on -0 and on what rounds to zero.
export function fixedText(x, digits) {
    const d = Math.max(0, Math.min(100, Math.trunc(Number(digits))));
    if (Number.isNaN(x)) return 'NaN';
    if (x === Infinity) return 'inf';
    if (x === -Infinity) return '-inf';
    const sign = x < 0 || Object.is(x, -0) ? '-' : '';
    const a = Math.abs(x);
    if (a >= 1e21) return sign + BigInt(a).toString() + (d ? '.' + '0'.repeat(d) : '');
    let text = a.toFixed(d);
    const w = a * 2 ** (d + 1);
    const odd = Number.isInteger(w) && w % 2 === 1;
    if (odd && Number(text[text.length - 1]) % 2 === 1) {
        // toFixed took the odd neighbour above; Rust the even one below.
        const below = (BigInt(text.replace('.', '')) - 1n).toString().padStart(d + 1, '0');
        text = d ? below.slice(0, -d) + '.' + below.slice(-d) : below;
    }
    return sign + text;
}

export function floatToFixed(x, digits) {
    return BigInt(writeLengthPrefixedString(fixedText(x, digits)));
}

// `float.repr_f32(x)`: float.repr for an f32 (SIGIL-883, CS42 F), the fewest
// digits that read back to the same F32, as Rust's `{:e}` of an f32 writes
// them: 2/3 is 6.666667e-1, not its f64 carrier's 6.666666865348816e-1. A
// carrier not yet rounded is shown as the f32 it rounds to (Math.fround).
//
// JS has no f32 shortest, and Number(text) then fround rounds twice, so this
// is exact, in integers. x = m * 2^e, read back from the interval reaching
// half a gap either side (a quarter below a power of two), its ends included
// when m is even. At each length k, the k-digit decimals either side of x;
// the first length with one inside wins, the closer of two, a tie above (as
// Rust breaks it, SIGIL-536). Held to rustc in tests/float-repr-f32.rustc.txt;
// docs/specs/RUNTIME-FLOAT-REPR-F32-SPEC.md.
const pow = (b, n) => BigInt(b) ** BigInt(n);
// The sign of a * 10^p - b * 2^q.
function cmpDecBin(a, p, b, q) {
    const l = a * (p > 0 ? pow(10, p) : 1n) * (q < 0 ? pow(2, -q) : 1n);
    const r = b * (q > 0 ? pow(2, q) : 1n) * (p < 0 ? pow(10, -p) : 1n);
    return l < r ? -1 : l > r ? 1 : 0;
}

function shortestF32(a) {
    const view = new DataView(new ArrayBuffer(4));
    view.setFloat32(0, a);
    const bits = view.getUint32(0);
    const biased = bits >>> 23, frac = BigInt(bits & 0x7fffff);
    const m = biased ? frac | (1n << 23n) : frac;
    const e = biased ? biased - 150 : -149;
    const [lo, loQ] = frac === 0n && biased > 1 ? [4n * m - 1n, e - 2] : [2n * m - 1n, e - 1];
    const [hi, hiQ] = [2n * m + 1n, e - 1];
    const closed = (m & 1n) === 0n;
    const inside = (c, p) => {
        const below = cmpDecBin(c, p, lo, loQ), above = cmpDecBin(c, p, hi, hiQ);
        return (below > 0 || (closed && below === 0)) && (above < 0 || (closed && above === 0));
    };
    let E = Math.floor(Math.log10(a));
    while (cmpDecBin(1n, E, m, e) > 0) E--;
    while (cmpDecBin(1n, E + 1, m, e) <= 0) E++;
    for (let k = 1; ; k++) {
        const p = E - k + 1;
        const num = m * (e > 0 ? pow(2, e) : 1n) * (p < 0 ? pow(10, -p) : 1n);
        const c0 = num / ((e < 0 ? pow(2, -e) : 1n) * (p > 0 ? pow(10, p) : 1n));
        const c1 = c0 + 1n;
        const in0 = inside(c0, p), in1 = inside(c1, p);
        if (!in0 && !in1) continue;
        const toward = cmpDecBin(2n * c0 + 1n, p, m, e + 1); // midpoint against x
        const c = in0 && (!in1 || toward > 0) ? c0 : c1;
        const digits = c.toString().replace(/0+$/, '');
        const exp = E + (c.toString().length - k);
        return digits[0] + (digits.length > 1 ? '.' + digits.slice(1) : '') + 'e' + exp;
    }
}

export function floatReprF32(x) {
    const f = Math.fround(x);
    let text;
    if (Number.isNaN(f)) text = 'NaN';
    else if (f === Infinity) text = 'inf';
    else if (f === -Infinity) text = '-inf';
    else if (f === 0) text = Object.is(f, -0) ? '-0e0' : '0e0';
    else text = (f < 0 ? '-' : '') + shortestF32(Math.abs(f));
    return BigInt(writeLengthPrefixedString(text));
}

export const floatImports = {
    fma_f32: fmaF32,
    fma_f64: fmaF64,
    repr: floatRepr,
    repr_f32: floatReprF32,
    to_fixed: floatToFixed,
};
