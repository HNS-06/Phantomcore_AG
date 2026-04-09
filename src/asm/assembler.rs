use crate::asm::parser::{Statement, Operand};
use crate::cpu::opcode;
use std::collections::HashMap;

pub struct Assembler {
    pub bytecode: Vec<u32>,
    pub labels: HashMap<String, usize>, // label name -> byte offset
}

impl Assembler {
    pub fn new() -> Self {
        Self {
            bytecode: Vec::new(),
            labels: HashMap::new(),
        }
    }

    pub fn assemble(&mut self, statements: Vec<Statement>) -> Result<(), String> {
        // Pass 1: Record labels
        let mut offset = 0;
        for stmt in &statements {
            match stmt {
                Statement::Label(name) => {
                    self.labels.insert(name.to_string(), offset);
                }
                Statement::Instruction(_) => {
                    offset += 4; // 32-bit instructions
                }
                _ => {}
            }
        }

        // Pass 2: Emit bytecode
        for stmt in statements {
            if let Statement::Instruction(inst) = stmt {
                let encoded = self.encode_instruction(&inst)?;
                self.bytecode.push(encoded);
            }
        }

        Ok(())
    }

    fn encode_instruction(&self, inst: &crate::asm::parser::Instruction) -> Result<u32, String> {
        let op = match inst.mnemonic {
            "HALT" => opcode::OP_HALT,
            "MOV" => opcode::OP_MOV,
            "ADD" => opcode::OP_ADD,
            "DEFOP" => opcode::OP_DEFOP,
            "INVOKE" => opcode::OP_INVOKE,
            _ => return Err(format!("Unknown mnemonic: {}", inst.mnemonic)),
        };

        let mut rd = 0;
        let mut rs = 0;
        let mut imm = 0;

        if inst.operands.len() > 0 {
            match &inst.operands[0] {
                Operand::Register(r) => rd = *r as u32,
                _ => {}
            }
        }

        if inst.operands.len() > 1 {
            match &inst.operands[1] {
                Operand::Register(r) => rs = *r as u32,
                Operand::Imm(v) => imm = *v as u32,
                Operand::LabelRef(l) => {
                    if let Some(addr) = self.labels.get(*l) {
                        imm = *addr as u32;
                    } else {
                        // We might just pack custom opcode names by simple hash for DEFOP
                        imm = 0; // simplified
                    }
                }
            }
        }

        // [16-bit Opcode] [4-bit Rd] [4-bit Rs] [8-bit Imm]
        let word = ((op as u32) << 16) | ((rd & 0xF) << 12) | ((rs & 0xF) << 8) | (imm & 0xFF);
        Ok(word)
    }
}
