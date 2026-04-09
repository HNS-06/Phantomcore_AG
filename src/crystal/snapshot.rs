use serde::{Serialize, Deserialize};

#[derive(Serialize, Deserialize)]
pub struct TimeCrystal {
    pub tick: u64,
    pub live_memory_hash: String,
    pub register_state: [u64; 16],
}

impl TimeCrystal {
    pub fn new(tick: u64, regs: [u64; 16]) -> Self {
        Self {
            tick,
            live_memory_hash: String::from("dummy_sha256_hash_here"),
            register_state: regs,
        }
    }
}
