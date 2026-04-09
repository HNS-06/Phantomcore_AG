import { GhostMemory, SEG_CODE_BASE, SEG_STACK_BASE } from './memory';
import { Priv, buildCoreOpcodes } from './opcodes';
import type { OpcodeEntry, InstructionArgs, ICpu } from './opcodes';

export interface TraceEntry {
  tick:   number;
  ip:     number;
  opName: string;
  args:   string;
}

type EventName = 'halt'|'interrupt'|'stdout'|'stderr'|'defop'|'killop'|'morph'|'freeze'|'thaw'|'dynamic_op'|'trap'|'log';
type EventHandler = (data?: any) => void;

// ──────────────────────────────────────────────────────────────────────────────
export class PhantomCPU {
  // Register file — 16 × 64-bit BigInt
  public r: bigint[] = new Array(16).fill(0n);

  // FLAGS
  public flag_zero     = false;
  public flag_carry    = false;
  public flag_overflow = false;
  public halted        = false;
  public yielded       = false;

  // Instruction pointer  (index into code memory)
  public ip: number = SEG_CODE_BASE;

  // Stack pointer (grows down from STACK_BASE)
  public sp: number = SEG_STACK_BASE - 8;

  // Privilege level
  public privilege: Priv = Priv.USER;

  // Memory
  public mem: GhostMemory;

  // Morphic dispatch
  public opcodeTable  = new Map<number, OpcodeEntry>();
  public namedOpcodes = new Map<string, number>();
  public dynamicOpcodeCounter = 0;

  // Execution trace ring buffer
  public trace: TraceEntry[] = [];
  private maxTrace = 64;

  // Tick counter
  public ticks = 0;

  // Event emitter
  private listeners = new Map<EventName, EventHandler[]>();

  constructor() {
    this.mem = new GhostMemory(1);
    // Initialize SP alias in registers
    this.r[12] = BigInt(this.ip);       // IP alias R12
    this.r[13] = 0n;                    // FP
    this.r[14] = 0n;                    // LR
    this.r[15] = BigInt(this.ip);       // IP

    // Load core opcode table
    for (const entry of buildCoreOpcodes()) {
      this.opcodeTable.set(entry.id, entry);
      this.namedOpcodes.set(entry.name, entry.id);
    }
  }

  // ── Event Bus ─────────────────────────────────────────────────────────────
  on(event: EventName, handler: EventHandler) {
    let arr = this.listeners.get(event);
    if (!arr) { arr = []; this.listeners.set(event, arr); }
    arr.push(handler);
  }
  emit(event: EventName, data?: any) {
    this.listeners.get(event)?.forEach(h => h(data));
  }
  log(msg: string) {
    this.emit('log', msg);
  }

  // ── Flags ─────────────────────────────────────────────────────────────────
  setFlags(val: bigint) {
    this.flag_zero = (val === 0n);
    this.flag_carry = val > 0xFFFFFFFFFFFFFFFFn;
    this.flag_overflow = val < -0x8000000000000000n || val > 0x7FFFFFFFFFFFFFFFn;
  }

  // ── Stack ──────────────────────────────────────────────────────────────────
  stackPush(val: bigint) {
    this.sp -= 8;
    this.mem.writeU64Bi(this.sp, val);
  }
  stackPop(): bigint {
    const v = this.mem.readU64Bi(this.sp);
    this.sp += 8;
    return v;
  }

  // ── Trap / Fault ──────────────────────────────────────────────────────────
  trap(reason: string) {
    this.log(`[TRAP] !! ${reason} at IP=0x${this.ip.toString(16)}`);
    this.emit('trap', reason);
    this.halted = true;
  }

  // ── Core Tick ─────────────────────────────────────────────────────────────
  tick(): boolean {
    if (this.halted) return false;
    this.yielded = false;

    // Sync IP register
    this.r[15] = BigInt(this.ip);
    this.r[12] = BigInt(this.sp);

    // Fetch 32-bit instruction word
    const word = this.mem.readU32(this.ip);
    const nextIP = this.ip + 4;
    this.ip = nextIP; // advance before decode (allows jumps to override)

    // ── Decode ──────────────────────────────────────────────────────────────
    // Encoding: [8-bit opcode] [4-bit Rd] [4-bit Rs] [16-bit imm/Rt]
    const opcode = (word >>> 24) & 0xFF;
    const rd     = (word >>> 20) & 0x0F;
    const rs     = (word >>> 16) & 0x0F;
    const immRaw = word & 0xFFFF;
    // Sign-extend 16-bit imm
    const imm    = immRaw >= 0x8000 ? immRaw - 0x10000 : immRaw;
    const rt     = (word >>> 12) & 0x0F;

    // ── Dispatch ────────────────────────────────────────────────────────────
    const entry = this.opcodeTable.get(opcode);
    const args = { rd, rs, rt, imm, name: '' };

    // Record trace
    const opName = entry?.name ?? `0x${opcode.toString(16).padStart(2,'0')}`;
    this.trace.push({
      tick:   this.ticks,
      ip:     nextIP - 4,
      opName,
      args:   `R${rd}, R${rs}, #${imm}`,
    });
    if (this.trace.length > this.maxTrace) this.trace.shift();

    if (!entry) {
      if (opcode !== 0) this.trap(`ILLEGAL_OP:0x${opcode.toString(16)}`);
      return false;
    }
    entry.handler(args, this);

    this.ticks++;
    return true;
  }

  /** Run up to `budget` ticks or until halted/yielded */
  run(budget = 200): number {
    let ran = 0;
    while (!this.halted && !this.yielded && ran < budget) {
      this.tick();
      ran++;
    }
    return ran;
  }

  /** Full state snapshot */
  freezeState() {
    return {
      ts:          Date.now(),
      ticks:       this.ticks,
      r:           [...this.r],
      ip:          this.ip,
      sp:          this.sp,
      flag_zero:   this.flag_zero,
      flag_carry:  this.flag_carry,
      flag_overflow: this.flag_overflow,
      mem:         this.mem.freeze(),
      opcodes:     Array.from(this.opcodeTable.values()).map(e => ({ id: e.id, name: e.name, priv: e.priv, dynamic: e.dynamic })),
      trace:       [...this.trace],
    };
  }

  /** Restore from snapshot */
  thawState(snap: ReturnType<PhantomCPU['freezeState']>) {
    this.ticks      = snap.ticks;
    this.r          = [...snap.r];
    this.ip         = snap.ip;
    this.sp         = snap.sp;
    this.flag_zero  = snap.flag_zero;
    this.flag_carry = snap.flag_carry;
    this.flag_overflow = snap.flag_overflow;
    this.mem.thaw(snap.mem);
    this.halted     = false;
    this.yielded    = false;
    this.trace      = [...snap.trace];
    this.log('[CRYSTAL] ⟡ VM state restored from Time Crystal snapshot.');
  }

  /** Load a bytecode array into code segment */
  loadProgram(words: number[], addr: number = SEG_CODE_BASE) {
    this.ip = addr;
    for (let i = 0; i < words.length; i++) {
      this.mem.writeU32(addr + i * 4, words[i]);
    }
  }

  /** Reset to clean initial state */
  resetHard() {
    this.r = new Array(16).fill(0n);
    this.ip = SEG_CODE_BASE;
    this.sp = SEG_STACK_BASE - 8;
    this.halted = false;
    this.yielded = false;
    this.flag_zero = false;
    this.flag_carry = false;
    this.flag_overflow = false;
    this.ticks = 0;
    this.trace = [];
    this.dynamicOpcodeCounter = 0;
    this.mem = new GhostMemory(1);
    // Reload core ops
    this.opcodeTable.clear();
    this.namedOpcodes.clear();
    for (const entry of buildCoreOpcodes()) {
      this.opcodeTable.set(entry.id, entry);
      this.namedOpcodes.set(entry.name, entry.id);
    }
  }
}
