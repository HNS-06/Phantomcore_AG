use std::fmt;

/// The Register File for the PhantomCore CPU.
/// Contains 16 general-purpose 64-bit registers.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RegisterFile {
    pub r: [u64; 16],
    pub flags: u64, // Zero, Carry, Overflow, Halt, Privilege
}

impl RegisterFile {
    pub const SP: usize = 12; // Stack pointer
    pub const FP: usize = 13; // Frame pointer
    pub const LR: usize = 14; // Link register (return address)
    pub const IP: usize = 15; // Instruction pointer

    // Flags layout (bit positions)
    pub const FLAG_ZERO: u64 = 1 << 0;
    pub const FLAG_CARRY: u64 = 1 << 1;
    pub const FLAG_OVERFLOW: u64 = 1 << 2;
    pub const FLAG_HALT: u64 = 1 << 3;
    pub const FLAG_PRIVILEGE_SHIFT: u64 = 4; // bits 4-5 for privilege
    pub const FLAG_PRIVILEGE_MASK: u64 = 3 << Self::FLAG_PRIVILEGE_SHIFT;

    pub fn new() -> Self {
        Self {
            r: [0; 16],
            flags: 0,
        }
    }

    pub fn get(&self, idx: usize) -> u64 {
        self.r[idx]
    }

    pub fn set(&mut self, idx: usize, val: u64) {
        self.r[idx] = val;
    }

    pub fn get_ip(&self) -> u64 {
        self.r[Self::IP]
    }

    pub fn set_ip(&mut self, val: u64) {
        self.r[Self::IP] = val;
    }

    pub fn advance_ip(&mut self, offset: u64) {
        self.r[Self::IP] = self.r[Self::IP].wrapping_add(offset);
    }

    // Flag helpers
    pub fn is_halted(&self) -> bool {
        (self.flags & Self::FLAG_HALT) != 0
    }

    pub fn set_halted(&mut self, halted: bool) {
        if halted {
            self.flags |= Self::FLAG_HALT;
        } else {
            self.flags &= !Self::FLAG_HALT;
        }
    }
    
    pub fn is_zero(&self) -> bool {
        (self.flags & Self::FLAG_ZERO) != 0
    }
    
    pub fn update_zero_flag(&mut self, val: u64) {
        if val == 0 {
            self.flags |= Self::FLAG_ZERO;
        } else {
            self.flags &= !Self::FLAG_ZERO;
        }
    }
}

impl Default for RegisterFile {
    fn default() -> Self {
        Self::new()
    }
}
