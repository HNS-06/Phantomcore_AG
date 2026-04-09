/**
 * PhantomASM Assembler
 * Parses PhantomASM source text and emits 32-bit instruction words.
 *
 * Instruction encoding:
 *   [8-bit opcode] [4-bit Rd] [4-bit Rs] [4-bit Rt] [12-bit imm-lo → sign extended]
 *   Packed as a 32-bit big-int:
 *   bits 31-24: opcode
 *   bits 23-20: Rd
 *   bits 19-16: Rs
 *   bits 15-12: Rt
 *   bits 11-0:  imm (sign will be handled at runtime via 16-bit decode)
 *
 * For wider immediates we use full 16-bit in bits 15-0;
 * For JMP/CALL targets the imm holds the lower 16 bits; upper bits are extended.
 */

import { OP } from './opcodes';
import { SEG_CODE_BASE, SEG_LIVE_BASE } from './memory';

export interface AsmError {
  line: number;
  msg:  string;
}

export interface AssemblerResult {
  words:    number[];   // 32-bit instruction words
  labels:   Map<string, number>;
  dataAddrs:Map<string, number>;
  errors:   AsmError[];
}

function encode(op: number, rd=0, rs=0, rt=0, imm=0): number {
  const immU = imm & 0xFFFF;
  return (((op & 0xFF) << 24) | ((rd & 0xF) << 20) | ((rs & 0xF) << 16) | ((rt & 0xF) << 12) | (immU & 0xFFF)) >>> 0;
}
// Wide imm variant: uses lower 16 bits fully
function encodeW(op: number, rd=0, rs=0, imm=0): number {
  return (((op & 0xFF) << 24) | ((rd & 0xF) << 20) | ((rs & 0xF) << 16) | (imm & 0xFFFF)) >>> 0;
}

function parseReg(s: string): number | null {
  if (!s) return null;
  const upper = s.toUpperCase();
  if (upper === 'SP') return 12;
  if (upper === 'FP') return 13;
  if (upper === 'LR') return 14;
  if (upper === 'IP') return 15;
  if (upper.startsWith('R')) {
    const n = parseInt(upper.slice(1));
    if (!isNaN(n) && n >= 0 && n <= 15) return n;
  }
  return null;
}

function parseImm(s: string): number | null {
  if (!s) return null;
  const v = s.replace(/^#/, '').trim();
  if (v.startsWith('0x') || v.startsWith('0X')) return parseInt(v, 16);
  if (v.startsWith('0b')) return parseInt(v.slice(2), 2);
  const n = parseInt(v, 10);
  return isNaN(n) ? null : n;
}

function stripComment(line: string): string {
  const idx = line.indexOf(';');
  return idx >= 0 ? line.slice(0, idx) : line;
}

export function assemble(source: string, baseAddr: number = SEG_CODE_BASE): AssemblerResult {
  const words:    number[]          = [];
  const labels    = new Map<string, number>();
  const dataAddrs = new Map<string, number>();
  const errors:   AsmError[]        = [];
  
  // Strings/data go in live segment after code
  let dataOffset = SEG_LIVE_BASE;

  const lines = source.split('\n');

  // ── Pass 1: Collect labels to enable forward references ──────────────────
  let codeOffset = 0; // word count
  for (let i = 0; i < lines.length; i++) {
    let raw = stripComment(lines[i]).trim();
    if (!raw) continue;
    if (raw.startsWith('.')) continue; // section directive
    if (raw.endsWith(':')) {
      const lbl = raw.slice(0, -1).trim();
      labels.set(lbl, baseAddr + codeOffset * 4);
    } else {
      // Count instruction
      codeOffset++;
    }
  }

  // ── Pass 2: Emit ─────────────────────────────────────────────────────────
  for (let i = 0; i < lines.length; i++) {
    let raw = stripComment(lines[i]).trim();
    if (!raw) continue;
    if (raw.startsWith('.')) continue;
    if (raw.endsWith(':')) continue; // label definition

    const parts = raw.split(/[\s,]+/).filter(Boolean);
    const mne   = parts[0].toUpperCase();
    const lineNum = i + 1;

    const r = (idx: number) => parseReg(parts[idx]);
    const im = (idx: number) => parseImm(parts[idx]);
    const lbl = (idx: number) => {
      const s = parts[idx];
      const addr = labels.get(s);
      if (addr === undefined) { errors.push({ line: lineNum, msg: `Unknown label: ${s}` }); return 0; }
      return addr;
    };

    try {
      switch (mne) {
        // ── Data movement ──────────────────────────────────────────────────
        case 'MOV':   {
          const rd = r(1) ?? 0;
          const imv = im(2);
          if (imv !== null) {
            // MOV Rd, #imm — split into two words if needed for big immediates
            words.push(encodeW(OP.MOV, rd, 0, imv)); 
          } else {
            const rs = r(2) ?? 0;
            words.push(encode(OP.MOVR, rd, rs));
          }
          break;
        }
        case 'LDR':   words.push(encode(OP.LDR,  r(1)??0, r(2)??0, 0, im(3)??0)); break;
        case 'STR':   words.push(encode(OP.STR,  r(1)??0, r(2)??0, 0, im(3)??0)); break;
        case 'LDR8':  words.push(encode(OP.LDR8, r(1)??0, r(2)??0, 0, im(3)??0)); break;
        case 'STR8':  words.push(encode(OP.STR8, r(1)??0, r(2)??0, 0, im(3)??0)); break;

        // ── Arithmetic ────────────────────────────────────────────────────
        case 'ADD': {
          const rd=r(1)??0, rs=r(2)??0;
          const rts=r(3), imv=im(3);
          if (rts !== null) words.push(encode(OP.ADD, rd, rs, rts??0, 0));
          else words.push(encodeW(OP.ADD, rd, rs, imv??0));
          break;
        }
        case 'SUB': {
          const rd=r(1)??0, rs=r(2)??0;
          const rts=r(3), imv=im(3);
          if (rts !== null) words.push(encode(OP.SUB, rd, rs, rts??0, 0));
          else words.push(encodeW(OP.SUB, rd, rs, imv??0));
          break;
        }
        case 'MUL':   words.push(encode(OP.MUL, r(1)??0, r(2)??0, r(3)??0)); break;
        case 'DIV':   words.push(encode(OP.DIV, r(1)??0, r(2)??0, r(3)??0)); break;

        // ── Bitwise ───────────────────────────────────────────────────────
        case 'AND':   words.push(encode(OP.AND, r(1)??0, r(2)??0, r(3)??0)); break;
        case 'OR':    words.push(encode(OP.OR,  r(1)??0, r(2)??0, r(3)??0)); break;
        case 'XOR':   words.push(encode(OP.XOR, r(1)??0, r(2)??0, r(3)??0)); break;
        case 'NOT':   words.push(encode(OP.NOT, r(1)??0, r(2)??0)); break;
        case 'SHL':   words.push(encodeW(OP.SHL, r(1)??0, r(2)??0, im(3)??0)); break;
        case 'SHR':   words.push(encodeW(OP.SHR, r(1)??0, r(2)??0, im(3)??0)); break;

        // ── Jumps ─────────────────────────────────────────────────────────
        case 'JMP': {
          const target = labels.get(parts[1]) ?? lbl(1);
          words.push(encodeW(OP.JMP, 0, 0, target & 0xFFFF));
          break;
        }
        case 'JZ':  { const t=labels.get(parts[1])??lbl(1); words.push(encodeW(OP.JZ,  0, 0, t&0xFFFF)); break; }
        case 'JNZ': { const t=labels.get(parts[1])??lbl(1); words.push(encodeW(OP.JNZ, 0, 0, t&0xFFFF)); break; }
        case 'JLT': {
          // JLT Rd, Rs, label
          const rd=r(1)??0, rs=r(2)??0;
          const t = labels.get(parts[3]) ?? lbl(3);
          words.push(encode(OP.JLT, rd, rs, 0, t & 0xFFF));
          break;
        }
        case 'JGT': {
          const rd=r(1)??0, rs=r(2)??0;
          const t = labels.get(parts[3]) ?? lbl(3);
          words.push(encode(OP.JGT, rd, rs, 0, t & 0xFFF));
          break;
        }

        // ── Subroutine ────────────────────────────────────────────────────
        case 'CALL': { const t=labels.get(parts[1])??lbl(1); words.push(encodeW(OP.CALL, 0, 0, t&0xFFFF)); break; }
        case 'RET':   words.push(encode(OP.RET)); break;
        case 'PUSH':  words.push(encode(OP.PUSH, r(1)??0)); break;
        case 'POP':   words.push(encode(OP.POP,  r(1)??0)); break;

        // ── System ────────────────────────────────────────────────────────
        case 'INT':   words.push(encodeW(OP.INT, 0, 0, im(1)??0)); break;
        case 'NOP':   words.push(encode(OP.NOP)); break;
        case 'HALT':  words.push(encode(OP.HALT)); break;

        // ── Morphic ───────────────────────────────────────────────────────
        case 'DEFOP': {
          // DEFOP name, priv
          // We encode just the DEFOP opcode; the name is resolved at runtime through
          // a separate side-channel (nameTable). Encode rd as a handle index.
          words.push(encode(OP.DEFOP, 0, 0));
          break;
        }
        case 'KILLOP': words.push(encode(OP.KILLOP)); break;
        case 'FREEZE': words.push(encode(OP.FREEZE)); break;
        case 'THAW':   words.push(encodeW(OP.THAW, 0, 0, im(1)??0)); break;
        case 'INVOKE': {
          words.push(encode(OP.INVOKE));
          break;
        }

        default:
          errors.push({ line: lineNum, msg: `Unknown mnemonic: ${mne}` });
      }
    } catch (e: any) {
      errors.push({ line: lineNum, msg: e.message ?? String(e) });
    }
  }

  return { words, labels, dataAddrs, errors };
}

export function disassemble(words: number[], baseAddr: number = SEG_CODE_BASE): string[] {
  const opNames = new Map<number, string>(
    Object.entries(OP).map(([k, v]) => [v as number, k])
  );
  return words.map((w, i) => {
    const addr = (baseAddr + i * 4).toString(16).padStart(8, '0');
    const op  = (w >>> 24) & 0xFF;
    const rd  = (w >>> 20) & 0x0F;
    const rs  = (w >>> 16) & 0x0F;
    const imm = w & 0xFFFF;
    const name = opNames.get(op) ?? `op_${op.toString(16)}`;
    return `0x${addr}  ${w.toString(16).padStart(8,'0')}  ${name.padEnd(8)} R${rd}, R${rs}, #${imm}`;
  });
}
