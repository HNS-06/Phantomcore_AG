use std::collections::HashMap;

/// A page represents a copy-on-write 4KB block
pub struct CoWPage {
    pub data: Vec<u8>,
}

pub struct GhostMemory {
    pub live: Vec<u8>,
    pub shadows: HashMap<u64, CoWPage>,
}

impl GhostMemory {
    pub fn new() -> Self {
        Self {
            live: vec![0; 1024 * 1024 * 16], // 16 MB live segment memory
            shadows: HashMap::new(),
        }
    }

    pub fn read_u64(&self, addr: u64) -> u64 {
        // Simple little-endian read for now, ignoring shadow logic initially
        let addr = addr as usize;
        if addr + 8 <= self.live.len() {
            let mut buf = [0u8; 8];
            buf.copy_from_slice(&self.live[addr..addr + 8]);
            u64::from_le_bytes(buf)
        } else {
            0
        }
    }

    pub fn write_u64(&mut self, addr: u64, val: u64) {
        let addr = addr as usize;
        if addr + 8 <= self.live.len() {
            self.live[addr..addr + 8].copy_from_slice(&val.to_le_bytes());
        }
    }
}

impl Default for GhostMemory {
    fn default() -> Self {
        Self::new()
    }
}
