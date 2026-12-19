// Pure-JS synchronous SHA-1 implementation (20-byte digest).
// Needed by foliate-js EPUB font deobfuscation over plain HTTP on a LAN where
// `crypto.subtle` is unavailable. Output matches Web Crypto `SHA-1` exactly.

const encoder = new TextEncoder();

function toBytes(input: Uint8Array | string): Uint8Array {
  return typeof input === "string" ? encoder.encode(input) : input;
}

function rotl(x: number, n: number): number {
  return ((x << n) | (x >>> (32 - n))) >>> 0;
}

/**
 * Compute the SHA-1 digest of `input` synchronously.
 * Accepts a UTF-8 string or raw bytes and returns a 20-byte Uint8Array.
 */
export function sha1Bytes(input: Uint8Array | string): Uint8Array {
  const data = toBytes(input);
  const byteLength = data.length;

  // Pre-processing: append 0x80, zero-pad to 56 mod 64, then 64-bit bit length.
  const bitLength = byteLength * 8;
  const withPaddingLength = (((byteLength + 9 + 63) >> 6) << 6);
  const padded = new Uint8Array(withPaddingLength);
  padded.set(data, 0);
  padded[byteLength] = 0x80;

  // 64-bit big-endian bit length. JS lengths are exact integers below 2^53.
  const highBits = Math.floor(bitLength / 0x100000000);
  const lowBits = bitLength >>> 0;
  const lenOffset = withPaddingLength - 8;
  padded[lenOffset] = (highBits >>> 24) & 0xff;
  padded[lenOffset + 1] = (highBits >>> 16) & 0xff;
  padded[lenOffset + 2] = (highBits >>> 8) & 0xff;
  padded[lenOffset + 3] = highBits & 0xff;
  padded[lenOffset + 4] = (lowBits >>> 24) & 0xff;
  padded[lenOffset + 5] = (lowBits >>> 16) & 0xff;
  padded[lenOffset + 6] = (lowBits >>> 8) & 0xff;
  padded[lenOffset + 7] = lowBits & 0xff;

  let h0 = 0x67452301;
  let h1 = 0xefcdab89;
  let h2 = 0x98badcfe;
  let h3 = 0x10325476;
  let h4 = 0xc3d2e1f0;

  const w = new Uint32Array(80);

  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let i = 0; i < 16; i++) {
      const j = offset + i * 4;
      w[i] = (
        ((padded[j] << 24) |
          (padded[j + 1] << 16) |
          (padded[j + 2] << 8) |
          padded[j + 3]) >>> 0
      );
    }
    for (let i = 16; i < 80; i++) {
      w[i] = rotl(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;

    for (let i = 0; i < 80; i++) {
      let f: number;
      let k: number;
      if (i < 20) {
        f = (b & c) | (~b & d);
        k = 0x5a827999;
      } else if (i < 40) {
        f = b ^ c ^ d;
        k = 0x6ed9eba1;
      } else if (i < 60) {
        f = (b & c) | (b & d) | (c & d);
        k = 0x8f1bbcdc;
      } else {
        f = b ^ c ^ d;
        k = 0xca62c1d6;
      }
      const temp = (rotl(a, 5) + f + e + k + w[i]) >>> 0;
      e = d;
      d = c;
      c = rotl(b, 30);
      b = a;
      a = temp;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
  }

  const out = new Uint8Array(20);
  const words = [h0, h1, h2, h3, h4];
  for (let i = 0; i < 5; i++) {
    const word = words[i];
    out[i * 4] = (word >>> 24) & 0xff;
    out[i * 4 + 1] = (word >>> 16) & 0xff;
    out[i * 4 + 2] = (word >>> 8) & 0xff;
    out[i * 4 + 3] = word & 0xff;
  }
  return out;
}

/** Async wrapper with the exact signature expected by foliate-js `epub.js`. */
export async function sha1Async(input: Uint8Array): Promise<Uint8Array> {
  return sha1Bytes(input);
}
