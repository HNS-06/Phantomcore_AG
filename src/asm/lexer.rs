use nom::{
    branch::alt,
    bytes::complete::{tag, take_while1},
    character::complete::{char as nom_char, digit1, hex_digit1, space0, line_ending, not_line_ending, space1},
    combinator::{map, map_res, opt, recognize},
    sequence::{delimited, preceded, tuple},
    IResult,
};

#[derive(Debug, PartialEq, Clone)]
pub enum Token<'a> {
    Opcode(&'a str),
    Register(usize),
    ImmediateHex(u64),
    ImmediateDec(u64),
    Label(&'a str),
    LabelRef(&'a str),
    Comma,
    Newline,
    Section(&'a str),
    StringLiteral(&'a str),
}

pub fn is_identifier_char(c: char) -> bool {
    c.is_alphanumeric() || c == '_' || c == '.'
}

fn parse_hex(input: &str) -> IResult<&str, Token> {
    map_res(
        preceded(alt((tag("0x"), tag("#0x"))), hex_digit1),
        |s: &str| u64::from_str_radix(s, 16).map(Token::ImmediateHex)
    )(input)
}

fn parse_dec(input: &str) -> IResult<&str, Token> {
    map_res(
        preceded(opt(tag("#")), digit1),
        |s: &str| s.parse::<u64>().map(Token::ImmediateDec)
    )(input)
}

fn parse_register(input: &str) -> IResult<&str, Token> {
    map_res(
        preceded(tag("R"), digit1),
        |s: &str| s.parse::<usize>().map(Token::Register)
    )(input)
}

fn parse_identifier(input: &str) -> IResult<&str, &'str> {
    take_while1(is_identifier_char)(input)
}

fn parse_string_literal(input: &str) -> IResult<&str, Token> {
    map(
        delimited(nom_char('"'), take_while1(|c| c != '"'), nom_char('"')),
        Token::StringLiteral
    )(input)
}

fn parse_label(input: &str) -> IResult<&str, Token> {
    map(
        tuple((parse_identifier, nom_char(':'))),
        |(ident, _)| Token::Label(ident)
    )(input)
}

fn parse_token(input: &str) -> IResult<&str, Token> {
    alt((
        map(tag(","), |_| Token::Comma),
        parse_hex,
        parse_dec,
        parse_register,
        parse_string_literal,
        parse_label,
        map(preceded(tag("."), parse_identifier), Token::Section),
        map(parse_identifier, Token::Opcode) // Overloaded as general identifier/label ref
    ))(input)
}

pub fn lex_line(input: &str) -> IResult<&str, Vec<Token>> {
    let (input, _) = space0(input)?;
    let (input, comment) = opt(preceded(tag(";"), not_line_ending))(input)?;
    
    // Ignore lines that are just comments or empty
    if comment.is_some() || input.is_empty() {
        return Ok((input, vec![]));
    }

    let mut tokens = Vec::new();
    let mut current_input = input;

    while !current_input.is_empty() {
        let (next_input, _) = space0(current_input)?;
        current_input = next_input;
        
        if current_input.is_empty() {
            break;
        }

        let (next_input, token) = parse_token(current_input)?;
        tokens.push(token);
        current_input = next_input;
    }

    Ok((current_input, tokens))
}
