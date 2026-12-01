// float.fma_f32 / float.fma_f64 (SIGIL-991 HP-L1, HP-L2): `a·b + c` rounded
// ONCE, IEEE 754 fusedMultiplyAdd, as Rust's f32::mul_add / f64::mul_add
// and LLVM's llvm.fma give it on run and AOT. wasm has no fused multiply-add
// instruction and JavaScript no Math.fma, and `a * b + c` rounds twice:
// 0.1 * 10 - 1 is 0 where the fused answer is 2^-54. So the sum is formed
// exactly, as BigInts, and rounded once, to nearest with ties to even.
//
// A NaN answer is NaN: its bits are the engine's (run and AOT already
// disagree on a NaN's bits, for `0.0 * inf` as for this). Every other answer
// is the exact bits: signed zeros, subnormals, overflow to infinity.

const view = new DataView(new ArrayBuffer(8));

// A finite double as [m, e], x = m · 2^e exactly, m a signed BigInt.
function exact(x) {
    view.setFloat64(0, x);
    const hi = view.getUint32(0);
    const lo = view.getUint32(4);
    const biased = (hi >>> 20) & 0x7ff;
    let m = (BigInt(hi & 0xfffff) << 32n) | BigInt(lo);
    let e = -1074;
    if (biased !== 0) {
        m |= 1n << 52n;
        e = biased - 1075;
    }
    return [hi >>> 31 ? -m : m, e];
}

const negative = (x) => x < 0 || Object.is(x, -0);
const bitLength = (n) => n.toString(2).length;

// m · 2^e rounded once to a float of `precision` bits whose least exponent
// is `least` (the lowest subnormal's) and which overflows at 2^`limit`.
function roundExact(m, e, [precision, least, limit]) {
    if (m === 0n) return 0; // an exact cancellation is +0 (round to nearest)
    const sign = m < 0n;
    let mag = sign ? -m : m;
    let q = Math.max(e + bitLength(mag) - precision, least);
    if (q > e) {
        const shift = BigInt(q - e);
        const rest = mag & ((1n << shift) - 1n);
        const half = 1n << (shift - 1n);
        mag >>= shift;
        if (rest > half || (rest === half && (mag & 1n) === 1n)) mag += 1n;
        if (bitLength(mag) > precision) {
            mag >>= 1n;
            q += 1;
        }
    } else {
        mag <<= BigInt(e - q);
    }
    if (mag !== 0n && q + bitLength(mag) > limit) return sign ? -Infinity : Infinity;
    const r = Number(mag) * 2 ** q; // exact: the value is a float of this width
    return sign ? -r : r;
}

function fused(a, b, c, width) {
    if (Number.isNaN(a) || Number.isNaN(b) || Number.isNaN(c)) return NaN;
    if (!Number.isFinite(a) || !Number.isFinite(b)) return a * b + c; // inf·0 is NaN
    if (!Number.isFinite(c)) return c; // a finite product plus an infinity
    const [ma, ea] = exact(a);
    const [mb, eb] = exact(b);
    const [mc, ec] = exact(c);
    const mp = ma * mb;
    if (mp === 0n && mc === 0n) {
        // Two zeros add to -0 only when both are -0.
        return negative(a) !== negative(b) && negative(c) ? -0 : 0;
    }
    if (mp === 0n) return c;
    const ep = ea + eb;
    const e = Math.min(ep, ec);
    const sum = (mp << BigInt(ep - e)) + (mc << BigInt(ec - e));
    return roundExact(sum, e, width);
}

const F64 = [53, -1074, 1024];
const F32 = [24, -149, 128];

export function fmaF64(a, b, c) {
    return fused(a, b, c, F64);
}

// An f32 arrives in the f64 that carries it; one not yet an f32 is the f32
// it rounds to, as run's `as f32` and AOT's fptrunc make it.
export function fmaF32(a, b, c) {
    return fused(Math.fround(a), Math.fround(b), Math.fround(c), F32);
}
