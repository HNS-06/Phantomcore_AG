pub mod asm;
pub mod cpu;
pub mod crystal;
pub mod fs;
pub mod memory;
pub mod process;
pub mod specter;

use wasm_bindgen::prelude::*;
use cpu::PhantomCpu;
use asm::{lexer::lex_line, parser::parse_line};

#[wasm_bindgen]
pub struct PhantomVM {
    cpu: PhantomCpu,
}

#[wasm_bindgen]
impl PhantomVM {
    #[wasm_bindgen(constructor)]
    pub fn new() -> PhantomVM {
        PhantomVM {
            cpu: PhantomCpu::new(),
        }
    }

    pub fn tick(&mut self) -> Result<(), JsValue> {
        self.cpu.tick().map_err(|e| JsValue::from_str(&format!("{:?}", e)))
    }

    pub fn read_memory(&self, addr: u32) -> u32 {
        self.cpu.memory.read_u64(addr as u64) as u32
    }
    
    pub fn execute_asm(&mut self, source: &str) -> String {
        // very basic compilation / execution hook for testing
        let mut output = String::new();
        match lex_line(source) {
            Ok((_, tokens)) => {
                match parse_line(&tokens) {
                    Ok(Some(stmt)) => { output.push_str(&format!("Parsed: {:?}", stmt)); }
                    Ok(None) => {}, // empty line
                    Err(e) => { output.push_str(&format!("Parse error: {}", e)); }
                }
            }
            Err(e) => { output.push_str(&format!("Lex error: {:?}", e)); }
        }
        output
    }
}
