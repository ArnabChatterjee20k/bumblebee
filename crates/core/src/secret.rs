//! Random secrets and constant-time comparison.

/// 32 random bytes as hex.
pub fn token() -> String {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).expect("the operating system has no random source");
    blake3::Hash::from_bytes(bytes).to_hex().to_string()
}

/// A short random id. Not a secret.
pub fn id() -> String {
    token()[..16].to_string()
}

/// Six random digits.
pub fn pin() -> String {
    // 2^64 is so much larger than 10^6 that the modulo bias does not matter.
    let number = getrandom::u64().expect("the operating system has no random source");
    format!("{:06}", number % 1_000_000)
}

pub fn hash(secret: &str) -> String {
    blake3::hash(secret.as_bytes()).to_hex().to_string()
}

/// Compares without leaking where the two values differ.
pub fn matches(a: &str, b: &str) -> bool {
    // `blake3::Hash` compares in constant time.
    blake3::hash(a.as_bytes()) == blake3::hash(b.as_bytes())
}
