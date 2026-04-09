/**
 * PhantomCore shared types — no circular imports
 */

export enum Priv { KERNEL = 0, SYSTEM = 1, USER = 2, GHOST = 3 }

export interface InstructionArgs {
  rd:   number;
  rs:   number;
  rt:   number;
  imm:  number;
  name: string;
}

// Forward-declare CPU type to avoid circular import
export interface ICpu {
  r:        bigint[];
  ip:       number;
  sp:       number;
  flag_zero:    boolean;
  flag_carry:   boolean;
  flag_overflow:boolean;
  halted:   boolean;
  yielded:  boolean;
  privilege:Priv;
  dynamicOpcodeCounter: number;
  opcodeTable:  Map<number, OpcodeEntry>;
  namedOpcodes: Map<string, number>;
  setFlags(v: bigint): void;
  stackPush(v: bigint): void;
  stackPop(): bigint;
  trap(reason: string): void;
  emit(event: string, data?: any): void;
  log(msg: string): void;
  mem: {
    readU8(addr: number): number;
    writeU8(addr: number, v: number): void;
    readU32(addr: number): number;
    writeU32(addr: number, v: number): void;
    readU64Bi(addr: number): bigint;
    writeU64Bi(addr: number, v: bigint): void;
    readString(addr: number): string;
  };
}

export type OpHandler = (args: InstructionArgs, cpu: ICpu) => void;

export interface OpcodeEntry {
  id:      number;
  name:    string;
  handler: OpHandler;
  priv:    Priv;
  dynamic: boolean;
}

// ──────────────── Opcode IDs ─────────────────────────────────────────────────
export const OP = {
  HALT: 0x00, NOP:  0x01, MOV:  0x02, MOVR: 0x03,
  LDR:  0x04, STR:  0x05, LDR8: 0x06, STR8: 0x07,
  ADD:  0x10, SUB:  0x11, MUL:  0x12, DIV:  0x13,
  AND:  0x14, OR:   0x15, XOR:  0x16, NOT:  0x17,
  SHL:  0x18, SHR:  0x19,
  JMP:  0x20, JZ:   0x21, JNZ:  0x22, JLT:  0x23, JGT:  0x24,
  CALL: 0x25, RET:  0x26, PUSH: 0x27, POP:  0x28,
  INT:  0x2F,
  DEFOP: 0xF0, KILLOP: 0xF1, MORPH: 0xF2,
  INVOKE: 0xF4, BIND: 0xF5, FREEZE: 0xF6, THAW: 0xF7,
};

// ──────────────── Core Opcode Table ──────────────────────────────────────────
export function buildCoreOpcodes(): OpcodeEntry[] {
  return [
    { id: OP.HALT, name: 'HALT', priv: Priv.USER, dynamic: false,
      handler: (_, c) => { c.halted = true; c.emit('halt'); }},
    { id: OP.NOP, name: 'NOP', priv: Priv.USER, dynamic: false,
      handler: () => {}},

    { id: OP.MOV, name: 'MOV', priv: Priv.USER, dynamic: false,
      handler: (a, c) => { c.r[a.rd] = BigInt(a.imm); c.setFlags(c.r[a.rd]); }},
    { id: OP.MOVR, name: 'MOVR', priv: Priv.USER, dynamic: false,
      handler: (a, c) => { c.r[a.rd] = c.r[a.rs]; }},

    { id: OP.LDR, name: 'LDR', priv: Priv.USER, dynamic: false,
      handler: (a, c) => { c.r[a.rd] = c.mem.readU64Bi(Number(c.r[a.rs]) + a.imm); }},
    { id: OP.STR, name: 'STR', priv: Priv.USER, dynamic: false,
      handler: (a, c) => { c.mem.writeU64Bi(Number(c.r[a.rs]) + a.imm, c.r[a.rd]); }},
    { id: OP.LDR8, name: 'LDR8', priv: Priv.USER, dynamic: false,
      handler: (a, c) => { c.r[a.rd] = BigInt(c.mem.readU8(Number(c.r[a.rs]) + a.imm)); }},
    { id: OP.STR8, name: 'STR8', priv: Priv.USER, dynamic: false,
      handler: (a, c) => { c.mem.writeU8(Number(c.r[a.rs]) + a.imm, Number(c.r[a.rd]) & 0xFF); }},

    { id: OP.ADD, name: 'ADD', priv: Priv.USER, dynamic: false,
      handler: (a, c) => { c.r[a.rd] = c.r[a.rs] + (a.rt >= 0 ? c.r[a.rt] : BigInt(a.imm)); c.setFlags(c.r[a.rd]); }},
    { id: OP.SUB, name: 'SUB', priv: Priv.USER, dynamic: false,
      handler: (a, c) => { c.r[a.rd] = c.r[a.rs] - (a.rt >= 0 ? c.r[a.rt] : BigInt(a.imm)); c.setFlags(c.r[a.rd]); }},
    { id: OP.MUL, name: 'MUL', priv: Priv.USER, dynamic: false,
      handler: (a, c) => { c.r[a.rd] = c.r[a.rs] * c.r[a.rt]; c.setFlags(c.r[a.rd]); }},
    { id: OP.DIV, name: 'DIV', priv: Priv.USER, dynamic: false,
      handler: (a, c) => { if (c.r[a.rt] === 0n) { c.trap('DIV_BY_ZERO'); return; } c.r[a.rd] = c.r[a.rs] / c.r[a.rt]; }},

    { id: OP.AND, name: 'AND', priv: Priv.USER, dynamic: false, handler: (a,c) => { c.r[a.rd] = c.r[a.rs] & c.r[a.rt]; }},
    { id: OP.OR,  name: 'OR',  priv: Priv.USER, dynamic: false, handler: (a,c) => { c.r[a.rd] = c.r[a.rs] | c.r[a.rt]; }},
    { id: OP.XOR, name: 'XOR', priv: Priv.USER, dynamic: false, handler: (a,c) => { c.r[a.rd] = c.r[a.rs] ^ c.r[a.rt]; }},
    { id: OP.NOT, name: 'NOT', priv: Priv.USER, dynamic: false, handler: (a,c) => { c.r[a.rd] = ~c.r[a.rs]; }},
    { id: OP.SHL, name: 'SHL', priv: Priv.USER, dynamic: false, handler: (a,c) => { c.r[a.rd] = c.r[a.rs] << BigInt(a.imm); }},
    { id: OP.SHR, name: 'SHR', priv: Priv.USER, dynamic: false, handler: (a,c) => { c.r[a.rd] = c.r[a.rs] >> BigInt(a.imm); }},

    { id: OP.JMP, name: 'JMP', priv: Priv.USER, dynamic: false, handler: (a,c) => { c.ip = a.imm; }},
    { id: OP.JZ,  name: 'JZ',  priv: Priv.USER, dynamic: false, handler: (a,c) => { if (c.flag_zero)  c.ip = a.imm; }},
    { id: OP.JNZ, name: 'JNZ', priv: Priv.USER, dynamic: false, handler: (a,c) => { if (!c.flag_zero) c.ip = a.imm; }},
    { id: OP.JLT, name: 'JLT', priv: Priv.USER, dynamic: false, handler: (a,c) => { if (c.r[a.rd] < c.r[a.rs]) c.ip = a.imm; }},
    { id: OP.JGT, name: 'JGT', priv: Priv.USER, dynamic: false, handler: (a,c) => { if (c.r[a.rd] > c.r[a.rs]) c.ip = a.imm; }},

    { id: OP.CALL, name: 'CALL', priv: Priv.USER, dynamic: false,
      handler: (a, c) => { c.stackPush(BigInt(c.ip)); c.r[14] = BigInt(c.ip); c.ip = a.imm; }},
    { id: OP.RET,  name: 'RET',  priv: Priv.USER, dynamic: false, handler: (_, c) => { c.ip = Number(c.stackPop()); }},
    { id: OP.PUSH, name: 'PUSH', priv: Priv.USER, dynamic: false, handler: (a, c) => { c.stackPush(c.r[a.rd]); }},
    { id: OP.POP,  name: 'POP',  priv: Priv.USER, dynamic: false, handler: (a, c) => { c.r[a.rd] = c.stackPop(); }},

    { id: OP.INT, name: 'INT', priv: Priv.USER, dynamic: false, handler: (a, c) => {
      c.emit('interrupt', a.imm);
      if (a.imm === 0x01)       { c.yielded = true; }
      else if (a.imm === 0x10)  { c.emit('stdout', c.r[0].toString()); }
      else if (a.imm === 0x11)  { c.emit('stdout', c.mem.readString(Number(c.r[0]))); }
    }},

    // ── Morphic ─────────────────────────────────────────────────────────────
    { id: OP.DEFOP, name: 'DEFOP', priv: Priv.SYSTEM, dynamic: false, handler: (a, c) => {
      if (c.privilege > Priv.SYSTEM) { c.trap('PRIV_VIOLATION'); return; }
      const name = a.name || `dyn_${c.dynamicOpcodeCounter}`;
      const opcodeId = 0x200 + c.dynamicOpcodeCounter++;
      const newEntry: OpcodeEntry = {
        id: opcodeId, name, priv: Priv.USER, dynamic: true,
        handler: (args, cpu2) => {
          cpu2.emit('dynamic_op', { name, args });
          cpu2.log(`[INVOKE] ${name} — R${args.rd}=${cpu2.r[args.rd]}`);
        }
      };
      c.opcodeTable.set(opcodeId, newEntry);
      c.namedOpcodes.set(name, opcodeId);
      c.emit('defop', newEntry);
      c.log(`[MORPHIC] ✦ DEFOP registered: ${name} → 0x${opcodeId.toString(16)}`);
    }},
    { id: OP.KILLOP, name: 'KILLOP', priv: Priv.KERNEL, dynamic: false, handler: (a, c) => {
      if (c.privilege > Priv.KERNEL) { c.trap('PRIV_VIOLATION'); return; }
      const id = c.namedOpcodes.get(a.name);
      if (id !== undefined) {
        c.opcodeTable.delete(id); c.namedOpcodes.delete(a.name);
        c.emit('killop', a.name);
        c.log(`[MORPHIC] 𝗫 KILLOP: ${a.name} unregistered`);
      }
    }},
    { id: OP.MORPH, name: 'MORPH', priv: Priv.SYSTEM, dynamic: false, handler: (a, c) => {
      const entry = c.opcodeTable.get(a.rd);
      if (!entry) return;
      const old = entry.name;
      entry.name = a.name || entry.name;
      c.log(`[MORPHIC] MORPH: ${old} → ${entry.name}`);
      c.emit('morph', { oldName: old, newName: entry.name });
    }},
    { id: OP.INVOKE, name: 'INVOKE', priv: Priv.USER, dynamic: false, handler: (a, c) => {
      const id = c.namedOpcodes.get(a.name);
      if (id === undefined) { c.trap(`UNKNOWN_OP:${a.name}`); return; }
      c.opcodeTable.get(id)?.handler(a, c);
    }},
    { id: OP.FREEZE, name: 'FREEZE', priv: Priv.USER, dynamic: false,
      handler: (_, c) => { c.emit('freeze'); c.log('[CRYSTAL] ⟡ Time Crystal captured.'); }},
    { id: OP.THAW, name: 'THAW', priv: Priv.USER, dynamic: false,
      handler: (a, c) => { c.emit('thaw', a.imm); c.log(`[CRYSTAL] ⟡ Thawing crystal #${a.imm}`); }},
  ];
}
