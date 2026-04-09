pub mod registers;
pub mod opcode;
pub mod dispatch;

use registers::RegisterFile;
use opcode::{OpHandler, InstructionArgs};
use crate::memory::ghost::GhostMemory;
use std::collections::HashMap;

/// The PhantomCore CPU
pub struct PhantomCpu {
    pub registers: RegisterFile,
    pub opcode_table: HashMap<u16, Box<dyn OpHandler>>,
    pub memory: GhostMemory,
}

#[derive(Debug)]
pub enum HaltSignal {
    InvalidOpcode,
    Halted,
    ExecutionError(&'static str),
}

impl PhantomCpu {
    pub fn new() -> Self {
        let mut cpu = Self {
            registers: RegisterFile::new(),
            opcode_table: HashMap::new(),
            memory: GhostMemory::new(),
        };
        cpu.init_core_opcodes();
        cpu
    }

    fn init_core_opcodes(&mut self) {
        self.opcode_table.insert(opcode::OP_HALT, Box::new(opcode::HaltOp));
        self.opcode_table.insert(opcode::OP_MOV, Box::new(opcode::MovOp));
        self.opcode_table.insert(opcode::OP_ADD, Box::new(opcode::AddOp));
    }

    pub fn tick(&mut self) -> Result<(), HaltSignal> {
        if self.registers.is_halted() {
            return Err(HaltSignal::Halted);
        }

        let ip = self.registers.get_ip();
        // Read 32-bit instruction
        let word = self.memory.read_u64(ip) as u32; 
        
        let (op, args) = Self::decode(word);

        // Map opcode
        if let Some(handler) = self.opcode_table.get(&op) {
            match handler.execute(args, &mut self.registers, &mut self.memory) {
                Ok(()) => {
                    self.registers.advance_ip(4);
                    Ok(())
                }
                Err(e) => Err(HaltSignal::ExecutionError(e))
            }
        } else {
            Err(HaltSignal::InvalidOpcode)
        }
    }

    pub fn decode(word: u32) -> (u16, InstructionArgs) {
        // Extremely simple decoding:
        // [16-bit Opcode] [4-bit Rd] [4-bit Rs] [8-bit Imm]
        let op = (word >> 16) as u16;
        let rd = ((word >> 12) & 0xF) as usize;
        let rs = ((word >> 8) & 0xF) as usize;
        let imm = (word & 0xFF) as u64;

        (op, InstructionArgs { rd, rs, imm })
    }
}
