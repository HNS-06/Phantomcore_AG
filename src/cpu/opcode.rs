use crate::cpu::registers::RegisterFile;
use crate::memory::ghost::GhostMemory;

/// The structure containing the decoded instruction arguments.
pub struct InstructionArgs {
    pub rd: usize,    // Destination register index
    pub rs: usize,    // Source register index
    pub imm: u64,     // Immediate value
}

pub trait OpHandler {
    fn execute(&self, args: InstructionArgs, regs: &mut RegisterFile, memory: &mut GhostMemory) -> Result<(), &'static str>;
}

// Fixed core Opcode constants
pub const OP_HALT: u16 = 0x00;
pub const OP_MOV: u16  = 0x01;
pub const OP_LDR: u16  = 0x02;
pub const OP_STR: u16  = 0x03;
pub const OP_ADD: u16  = 0x04;
pub const OP_SUB: u16  = 0x05;
pub const OP_JMP: u16  = 0x10;
pub const OP_JZ:  u16  = 0x11;

// Morphic Layer Constants
pub const OP_DEFOP: u16 = 0xF0;
pub const OP_KILLOP: u16 = 0xF1;
pub const OP_MORPH: u16 = 0xF2;
pub const OP_GHOST: u16 = 0xF3;
pub const OP_INVOKE: u16 = 0xF4;

// Default execution implementations for standard instructions
pub struct MovOp;
impl OpHandler for MovOp {
    fn execute(&self, args: InstructionArgs, regs: &mut RegisterFile, _memory: &mut GhostMemory) -> Result<(), &'static str> {
        // Here we can assume either imm is used or rs is used based on some instruction encoding details.
        // For simplicity:
        regs.set(args.rd, args.imm); // If it's a MOV Rd, #imm
        Ok(())
    }
}

pub struct HaltOp;
impl OpHandler for HaltOp {
    fn execute(&self, _args: InstructionArgs, regs: &mut RegisterFile, _memory: &mut GhostMemory) -> Result<(), &'static str> {
        regs.set_halted(true);
        Ok(())
    }
}

pub struct AddOp;
impl OpHandler for AddOp {
    fn execute(&self, args: InstructionArgs, regs: &mut RegisterFile, _memory: &mut GhostMemory) -> Result<(), &'static str> {
        let rd_val = regs.get(args.rd);
        let rs_val = regs.get(args.rs);
        // We can just add the immediate offset as well or base it.
        let result = rd_val.wrapping_add(rs_val).wrapping_add(args.imm);
        regs.set(args.rd, result);
        Ok(())
    }
}
