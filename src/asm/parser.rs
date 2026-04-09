use crate::asm::lexer::Token;

#[derive(Debug, PartialEq, Clone)]
pub enum Operand<'a> {
    Register(usize),
    Imm(u64),
    LabelRef(&'a str),
}

#[derive(Debug, PartialEq, Clone)]
pub struct Instruction<'a> {
    pub mnemonic: &'a str,
    pub operands: Vec<Operand<'a>>,
}

#[derive(Debug, PartialEq, Clone)]
pub enum Statement<'a> {
    Label(&'a str),
    Instruction(Instruction<'a>),
    Section(&'a str),
    DataString(&'a str, &'a str), // Label, Value
}

pub fn parse_line<'a>(tokens: &'a [Token<'a>]) -> Result<Option<Statement<'a>>, String> {
    if tokens.is_empty() {
        return Ok(None);
    }

    match &tokens[0] {
        Token::Section(name) => Ok(Some(Statement::Section(name))),
        Token::Label(name) => {
            // Check if it's a data string like: msg: "Hello"
            if tokens.len() > 1 {
                if let Token::StringLiteral(s) = &tokens[1] {
                    return Ok(Some(Statement::DataString(name, s)));
                }
            }
            Ok(Some(Statement::Label(name)))
        },
        Token::Opcode(mnemonic) => {
            let mut operands = Vec::new();
            let mut i = 1;
            while i < tokens.len() {
                match &tokens[i] {
                    Token::Register(r) => operands.push(Operand::Register(*r)),
                    Token::ImmediateHex(v) => operands.push(Operand::Imm(*v)),
                    Token::ImmediateDec(v) => operands.push(Operand::Imm(*v)),
                    Token::Opcode(name) => operands.push(Operand::LabelRef(name)), // Treated as identifier
                    Token::Comma => {}, // skip
                    _ => return Err(format!("Unexpected token in operands: {:?}", tokens[i])),
                }
                i += 1;
            }
            Ok(Some(Statement::Instruction(Instruction { mnemonic, operands })))
        },
        _ => Err(format!("Unexpected token at start of line: {:?}", tokens[0])),
    }
}
