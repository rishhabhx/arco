//! the 64-bit hash `Bun.hash` computes: wyhash, final version 4, as Zig's standard library implements it. the
//! Windows pipe name depends on it, so it must match bit for bit (spec/vectors/pipes.json).

const SECRET: [u64; 4] = [0xa076_1d64_78bd_642f, 0xe703_7ed1_a0b4_28db, 0x8ebc_6af0_9c88_c6e3, 0x5899_65cc_7537_4cc3];

/// the 128-bit product of `a` and `b`, as its low and high halves.
fn mum(a: u64, b: u64) -> (u64, u64) {
    let x = u128::from(a) * u128::from(b);
    (x as u64, (x >> 64) as u64)
}

fn mix(a: u64, b: u64) -> u64 {
    let (lo, hi) = mum(a, b);
    lo ^ hi
}

/// `n` (4 or 8) little-endian bytes of `input` from `at`. every caller reads inside the input.
fn read(input: &[u8], at: usize, n: usize) -> u64 {
    let mut buf = [0u8; 8];
    if let (Some(dst), Some(src)) = (buf.get_mut(..n), input.get(at..at + n)) {
        dst.copy_from_slice(src);
    }
    u64::from_le_bytes(buf)
}

/// the hash of `input` with `seed`.
pub fn hash(seed: u64, input: &[u8]) -> u64 {
    let len = input.len();
    let mut s0 = seed ^ mix(seed ^ SECRET[0], SECRET[1]);
    let (a, b);
    if len <= 16 {
        if len >= 4 {
            let end = len - 4;
            let quarter = (len >> 3) << 2;
            a = (read(input, 0, 4) << 32) | read(input, quarter, 4);
            b = (read(input, end, 4) << 32) | read(input, end - quarter, 4);
        } else if len > 0 {
            let byte = |i: usize| u64::from(input.get(i).copied().unwrap_or(0));
            a = (byte(0) << 16) | (byte(len >> 1) << 8) | byte(len - 1);
            b = 0;
        } else {
            a = 0;
            b = 0;
        }
    } else {
        let mut i = 0;
        if len >= 48 {
            let (mut s1, mut s2) = (s0, s0);
            while i + 48 < len {
                s0 = mix(read(input, i, 8) ^ SECRET[1], read(input, i + 8, 8) ^ s0);
                s1 = mix(read(input, i + 16, 8) ^ SECRET[2], read(input, i + 24, 8) ^ s1);
                s2 = mix(read(input, i + 32, 8) ^ SECRET[3], read(input, i + 40, 8) ^ s2);
                i += 48;
            }
            s0 ^= s1 ^ s2;
        }
        while i + 16 < len {
            s0 = mix(read(input, i, 8) ^ SECRET[1], read(input, i + 8, 8) ^ s0);
            i += 16;
        }
        a = read(input, len - 16, 8);
        b = read(input, len - 8, 8);
    }
    let (a, b) = mum(a ^ SECRET[1], b ^ s0);
    mix(a ^ SECRET[0] ^ len as u64, b ^ SECRET[1])
}
