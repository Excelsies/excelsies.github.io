// The `crypto` imports: randomness from the platform CSPRNG, for the sigil-lang
// wasm backend. The module, the name and the signature are fixed by that
// backend: `crypto.random_u32`, no parameters, one i32 result.
export const cryptoImports = {
    // 32 bits from the platform CSPRNG (Web Crypto: browsers, Node >= 19).
    // `| 0` makes it a signed i32 at the wasm boundary.
    random_u32: () => globalThis.crypto.getRandomValues(new Uint32Array(1))[0] | 0,
};
