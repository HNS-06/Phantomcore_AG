/**
 * PhantomCore — Complete Self-Contained VM
 * All kernel logic in one file to eliminate module resolution issues
 */

import './style.css';

// ─── SEGMENT CONSTANTS ────────────────────────────────────────────────────────
const SEG_CODE_BASE   = 0x10000;   // We use a scaled-down offset (lower 20 bits of full addr)
const SEG_LIVE_BASE   = 0x40000;
const SEG_STACK_BASE  = 0xB0000;
const SEG_SHADOW_BASE = 0xC0000;
const SEG_VOID_BASE   = 0xE0000;
const SEG_OPMAP_BASE  = 0xF0000;
const MEM_SIZE        = 1024 * 1024; // 1MB

// ─── GHOST MEMORY ────────────────────────────────────────────────────────────
interface MemActivity { addr: number; time: number; write: boolean; }

class GhostMemory {
  buffer: ArrayBuffer;
  view:   DataView;
  u8:     Uint8Array;
  activity: MemActivity[] = [];

  constructor() {
    this.buffer = new ArrayBuffer(MEM_SIZE);
    this.view   = new DataView(this.buffer);
    this.u8     = new Uint8Array(this.buffer);
  }

  private norm(addr: number): number {
    return addr & (MEM_SIZE - 1);
  }
  private track(addr: number, write: boolean) {
    this.activity.push({ addr: this.norm(addr), time: performance.now(), write });
    if (this.activity.length > 512) this.activity.shift();
  }

  readU8(addr: number): number { this.track(addr, false); return this.u8[this.norm(addr)] ?? 0; }
  writeU8(addr: number, v: number) {
    if (addr >= SEG_VOID_BASE && addr < SEG_OPMAP_BASE) { this.track(addr, true); return; }
    this.u8[this.norm(addr)] = v & 0xFF; this.track(addr, true);
  }
  readU32(addr: number): number {
    const n = this.norm(addr);
    if (n + 4 > MEM_SIZE) return 0;
    this.track(addr, false);
    return this.view.getUint32(n, true);
  }
  writeU32(addr: number, v: number) {
    const n = this.norm(addr);
    if (n + 4 > MEM_SIZE) return;
    this.view.setUint32(n, v >>> 0, true); this.track(addr, true);
  }
  readU64Bi(addr: number): bigint {
    const lo = this.readU32(addr), hi = this.readU32(addr + 4);
    return (BigInt(hi) << 32n) | BigInt(lo >>> 0);
  }
  writeU64Bi(addr: number, v: bigint) {
    this.writeU32(addr, Number(v & 0xFFFFFFFFn));
    this.writeU32(addr + 4, Number((v >> 32n) & 0xFFFFFFFFn));
  }
  readString(addr: number): string {
    let s = '', i = 0, n = this.norm(addr);
    while (i < 256 && n + i < MEM_SIZE) {
      const c = this.u8[n + i++]; if (!c) break; s += String.fromCharCode(c);
    }
    return s;
  }
  freeze(): Uint8Array { return new Uint8Array(this.buffer.slice(0)); }
  thaw(snap: Uint8Array) { this.u8.set(snap.slice(0, MEM_SIZE)); }

  heatGrid(cols: number, rows: number): Float32Array {
    const grid = new Float32Array(cols * rows);
    const now  = performance.now();
    const blockSize = Math.floor(MEM_SIZE / (cols * rows));
    for (const { addr, time, write } of this.activity) {
      const block = Math.floor(addr / blockSize);
      if (block >= cols * rows) continue;
      const age = Math.max(0, Math.min(1, (now - time) / 2500));
      grid[block] = Math.max(grid[block], (write ? 1.0 : 0.45) * (1 - age));
    }
    return grid;
  }
}

// ─── OPCODE TABLE ────────────────────────────────────────────────────────────
const OP = {
  HALT: 0x00, NOP:0x01, MOV:0x02, MOVR:0x03,
  LDR:0x04,  STR:0x05, LDR8:0x06, STR8:0x07,
  ADD:0x10,  SUB:0x11, MUL:0x12,  DIV:0x13,
  AND:0x14,  OR:0x15,  XOR:0x16,  NOT:0x17, SHL:0x18, SHR:0x19,
  JMP:0x20,  JZ:0x21,  JNZ:0x22,  JLT:0x23,  JGT:0x24,
  CALL:0x25, RET:0x26, PUSH:0x27, POP:0x28,
  INT:0x2F,
  DEFOP:0xF0, KILLOP:0xF1, MORPH:0xF2, INVOKE:0xF4, FREEZE:0xF6, THAW:0xF7,
};

interface IArgs { rd:number; rs:number; rt:number; imm:number; name:string; }
interface IOp   { id:number; name:string; dynamic:boolean; priv:number; handler:(a:IArgs,c:CPU)=>void; }

// ─── PHANTOM CPU ─────────────────────────────────────────────────────────────
interface TraceEntry { tick:number; ip:number; opName:string; args:string; }
type EvtHnd = (data?: any) => void;

class CPU {
  r     = new Array<bigint>(16).fill(0n);
  ip    = SEG_CODE_BASE;
  sp    = SEG_STACK_BASE - 8;
  priv  = 1; // USER
  flag_zero = false; flag_carry = false; flag_overflow = false;
  halted = false; yielded = false;
  ticks  = 0;
  dynamicOpcodeCounter = 0;
  mem    = new GhostMemory();
  ops    = new Map<number, IOp>();
  named  = new Map<string, number>();
  trace: TraceEntry[] = [];
  private evts = new Map<string, EvtHnd[]>();

  constructor() { this._loadCore(); }

  // Event bus
  on(e:string, h:EvtHnd) { const a=this.evts.get(e)??[]; a.push(h); this.evts.set(e,a); }
  emit(e:string, d?:any) { this.evts.get(e)?.forEach(h=>h(d)); }
  log(m:string) { this.emit('log',m); }

  // Flags
  setFlags(v:bigint) {
    this.flag_zero = v===0n;
    this.flag_carry = v > 0xFFFFFFFFFFFFFFFFn;
    this.flag_overflow = v < -0x8000000000000000n || v > 0x7FFFFFFFFFFFFFFFn;
  }

  // Stack
  push(v:bigint) { this.sp-=8; this.mem.writeU64Bi(this.sp,v); }
  pop():bigint   { const v=this.mem.readU64Bi(this.sp); this.sp+=8; return v; }

  // Trap
  trap(r:string) { this.log(`[TRAP] !! ${r} at IP=0x${this.ip.toString(16)}`); this.emit('trap',r); this.halted=true; }

  // Single tick
  tick():boolean {
    if (this.halted) return false;
    this.yielded = false;
    this.r[15] = BigInt(this.ip);
    this.r[12] = BigInt(this.sp);
    const word = this.mem.readU32(this.ip);
    const prevIP = this.ip;
    this.ip += 4;
    const opcode = (word>>>24)&0xFF;
    const rd=(word>>>20)&0xF, rs=(word>>>16)&0xF, rt=(word>>>12)&0xF;
    const immRaw=word&0xFFFF;
    const imm = immRaw>=0x8000 ? immRaw-0x10000 : immRaw;
    const entry = this.ops.get(opcode);
    const opName = entry?.name ?? `UNK_0x${opcode.toString(16)}`;
    this.trace.push({ tick:this.ticks, ip:prevIP, opName, args:`R${rd},R${rs},#${imm}` });
    if (this.trace.length > 64) this.trace.shift();
    if (!entry) { if (opcode!==0) this.trap(`ILLEGAL_OP:0x${opcode.toString(16)}`); return false; }
    entry.handler({ rd, rs, rt, imm, name:'' }, this);
    this.ticks++;
    return true;
  }

  run(budget=200): number {
    let n=0;
    while (!this.halted && !this.yielded && n<budget) { this.tick(); n++; }
    return n;
  }

  loadProgram(words:number[], addr=SEG_CODE_BASE) {
    this.ip=addr;
    for (let i=0;i<words.length;i++) this.mem.writeU32(addr+i*4, words[i]);
  }

  defop(name:string) {
    const id = 0x200 + this.dynamicOpcodeCounter++;
    const entry:IOp = {
      id, name, dynamic:true, priv:2,
      handler:(a,c)=>{ c.emit('dynamic_op',{name,a}); c.log(`[INVOKE] ${name} — R${a.rd}=${c.r[a.rd]}`); }
    };
    this.ops.set(id,entry);
    this.named.set(name,id);
    this.emit('defop',entry);
    this.log(`[MORPHIC] ✦ DEFOP registered: ${name} → 0x${id.toString(16)}`);
  }

  freezeState() {
    return {
      ts: Date.now(), ticks:this.ticks, r:[...this.r], ip:this.ip, sp:this.sp,
      flag_zero:this.flag_zero, flag_carry:this.flag_carry, flag_overflow:this.flag_overflow,
      mem:this.mem.freeze(),
      opcodes: Array.from(this.ops.values()).map(e=>({id:e.id,name:e.name,priv:e.priv,dynamic:e.dynamic})),
      trace:[...this.trace],
    };
  }
  thawState(s:ReturnType<CPU['freezeState']>) {
    this.r=[...s.r]; this.ip=s.ip; this.sp=s.sp; this.ticks=s.ticks;
    this.flag_zero=s.flag_zero; this.flag_carry=s.flag_carry; this.flag_overflow=s.flag_overflow;
    this.mem.thaw(s.mem); this.halted=false; this.yielded=false; this.trace=[...s.trace];
    this.log('[CRYSTAL] ⟡ VM state restored from Time Crystal snapshot.');
  }

  resetHard() {
    this.r=new Array<bigint>(16).fill(0n); this.ip=SEG_CODE_BASE; this.sp=SEG_STACK_BASE-8;
    this.halted=false; this.yielded=false; this.flag_zero=false; this.flag_carry=false;
    this.flag_overflow=false; this.ticks=0; this.trace=[]; this.dynamicOpcodeCounter=0;
    this.mem=new GhostMemory(); this.ops.clear(); this.named.clear(); this._loadCore();
  }

  _loadCore() {
    const reg=(e:IOp)=>{ this.ops.set(e.id,e); this.named.set(e.name,e.id); };
    const c1=(id:number,name:string,priv:number,fn:(a:IArgs,c:CPU)=>void)=>reg({id,name,dynamic:false,priv,handler:fn});
    c1(OP.HALT,'HALT',2,(_,c)=>{c.halted=true;c.emit('halt');});
    c1(OP.NOP, 'NOP', 2,()=>{});
    c1(OP.MOV, 'MOV', 2,(a,c)=>{c.r[a.rd]=BigInt(a.imm);c.setFlags(c.r[a.rd]);});
    c1(OP.MOVR,'MOVR',2,(a,c)=>{c.r[a.rd]=c.r[a.rs];});
    c1(OP.LDR, 'LDR', 2,(a,c)=>{c.r[a.rd]=c.mem.readU64Bi(Number(c.r[a.rs])+a.imm);});
    c1(OP.STR, 'STR', 2,(a,c)=>{c.mem.writeU64Bi(Number(c.r[a.rs])+a.imm,c.r[a.rd]);});
    c1(OP.LDR8,'LDR8',2,(a,c)=>{c.r[a.rd]=BigInt(c.mem.readU8(Number(c.r[a.rs])+a.imm));});
    c1(OP.STR8,'STR8',2,(a,c)=>{c.mem.writeU8(Number(c.r[a.rs])+a.imm,Number(c.r[a.rd])&0xFF);});
    c1(OP.ADD,'ADD',2,(a,c)=>{c.r[a.rd]=c.r[a.rs]+(a.rt?c.r[a.rt]:BigInt(a.imm));c.setFlags(c.r[a.rd]);});
    c1(OP.SUB,'SUB',2,(a,c)=>{c.r[a.rd]=c.r[a.rs]-(a.rt?c.r[a.rt]:BigInt(a.imm));c.setFlags(c.r[a.rd]);});
    c1(OP.MUL,'MUL',2,(a,c)=>{c.r[a.rd]=c.r[a.rs]*c.r[a.rt];c.setFlags(c.r[a.rd]);});
    c1(OP.DIV,'DIV',2,(a,c)=>{if(!c.r[a.rt]){c.trap('DIV_BY_ZERO');return;}c.r[a.rd]=c.r[a.rs]/c.r[a.rt];});
    c1(OP.AND,'AND',2,(a,c)=>{c.r[a.rd]=c.r[a.rs]&c.r[a.rt];});
    c1(OP.OR, 'OR', 2,(a,c)=>{c.r[a.rd]=c.r[a.rs]|c.r[a.rt];});
    c1(OP.XOR,'XOR',2,(a,c)=>{c.r[a.rd]=c.r[a.rs]^c.r[a.rt];});
    c1(OP.NOT,'NOT',2,(a,c)=>{c.r[a.rd]=~c.r[a.rs];});
    c1(OP.SHL,'SHL',2,(a,c)=>{c.r[a.rd]=c.r[a.rs]<<BigInt(a.imm);});
    c1(OP.SHR,'SHR',2,(a,c)=>{c.r[a.rd]=c.r[a.rs]>>BigInt(a.imm);});
    c1(OP.JMP,'JMP',2,(a,c)=>{c.ip=a.imm;});
    c1(OP.JZ, 'JZ', 2,(a,c)=>{if(c.flag_zero) c.ip=a.imm;});
    c1(OP.JNZ,'JNZ',2,(a,c)=>{if(!c.flag_zero) c.ip=a.imm;});
    c1(OP.JLT,'JLT',2,(a,c)=>{if(c.r[a.rd]<c.r[a.rs]) c.ip=a.imm;});
    c1(OP.JGT,'JGT',2,(a,c)=>{if(c.r[a.rd]>c.r[a.rs]) c.ip=a.imm;});
    c1(OP.CALL,'CALL',2,(a,c)=>{c.push(BigInt(c.ip));c.r[14]=BigInt(c.ip);c.ip=a.imm;});
    c1(OP.RET, 'RET', 2,(_,c)=>{c.ip=Number(c.pop());});
    c1(OP.PUSH,'PUSH',2,(a,c)=>{c.push(c.r[a.rd]);});
    c1(OP.POP, 'POP', 2,(a,c)=>{c.r[a.rd]=c.pop();});
    c1(OP.INT, 'INT', 2,(a,c)=>{
      c.emit('interrupt',a.imm);
      if (a.imm===0x01) c.yielded=true;
      else if (a.imm===0x10) c.emit('stdout',c.r[0].toString());
      else if (a.imm===0x11) c.emit('stdout',c.mem.readString(Number(c.r[0])));
    });
    c1(OP.DEFOP,  'DEFOP',  1,(a,c)=>{ c.defop(`dyn_${c.dynamicOpcodeCounter}`); });
    c1(OP.KILLOP, 'KILLOP', 0,(a,c)=>{
      const id=c.named.get(a.name);
      if(id!==undefined){c.ops.delete(id);c.named.delete(a.name);c.emit('killop',a.name);c.log(`[MORPHIC] 𝗫 KILLOP: ${a.name}`);}
    });
    c1(OP.MORPH,  'MORPH',  1,(a,c)=>{
      const e=c.ops.get(a.rd);if(!e)return;
      const old=e.name;e.name=a.name||e.name;c.log(`[MORPHIC] MORPH: ${old} → ${e.name}`);c.emit('morph',{old,n:e.name});
    });
    c1(OP.INVOKE, 'INVOKE', 2,(a,c)=>{
      const id=c.named.get(a.name);
      if(id===undefined){c.trap(`UNKNOWN_OP:${a.name}`);return;}
      c.ops.get(id)?.handler(a,c);
    });
    c1(OP.FREEZE, 'FREEZE', 2,(_,c)=>{ c.emit('freeze'); c.log('[CRYSTAL] ⟡ Time Crystal captured.'); });
    c1(OP.THAW,   'THAW',   2,(a,c)=>{ c.emit('thaw',a.imm); c.log(`[CRYSTAL] ⟡ Thawing crystal #${a.imm}`); });
  }
}

// ─── ASSEMBLER ───────────────────────────────────────────────────────────────
function encW(op:number,rd=0,rs=0,imm=0):number {
  return (((op&0xFF)<<24)|((rd&0xF)<<20)|((rs&0xF)<<16)|(imm&0xFFFF))>>>0;
}
function enc(op:number,rd=0,rs=0,rt=0,imm=0):number {
  return (((op&0xFF)<<24)|((rd&0xF)<<20)|((rs&0xF)<<16)|((rt&0xF)<<12)|(imm&0xFFF))>>>0;
}
function pReg(s:string):number|null {
  if (!s) return null;
  const u=s.toUpperCase();
  if(u==='SP') return 12; if(u==='FP') return 13; if(u==='LR') return 14; if(u==='IP') return 15;
  if(u.startsWith('R')){const n=parseInt(u.slice(1));if(!isNaN(n)&&n>=0&&n<=15)return n;}
  return null;
}
function pImm(s:string):number|null {
  if(!s) return null;
  const v=s.replace(/^#/,'').trim();
  if(v.startsWith('0x')||v.startsWith('0X')) return parseInt(v,16);
  if(v.startsWith('0b')) return parseInt(v.slice(2),2);
  const n=parseInt(v,10); return isNaN(n)?null:n;
}
function stripCom(l:string):string { const i=l.indexOf(';'); return i>=0?l.slice(0,i):l; }

function assemble(src:string,base=SEG_CODE_BASE):{words:number[];errors:{line:number;msg:string}[];labels:Map<string,number>} {
  const words:number[]=[], errors:{line:number;msg:string}[]=[], labels=new Map<string,number>();
  const lines=src.split('\n');
  // Pass 1: labels
  let off=0;
  for (const l of lines) {
    const raw=stripCom(l).trim();
    if(!raw) continue;
    if(raw.endsWith(':')) labels.set(raw.slice(0,-1).trim(), base+off*4);
    else if(!raw.startsWith('.')) off++;
  }
  // Pass 2: emit
  for (let i=0;i<lines.length;i++) {
    const raw=stripCom(lines[i]).trim();
    if(!raw||raw.endsWith(':')||(raw.startsWith('.') && !raw.includes(' '))) continue;
    const parts=raw.split(/[\s,]+/).filter(Boolean);
    const mne=parts[0].toUpperCase();
    const ln=i+1;
    const r=(idx:number)=>pReg(parts[idx]??'');
    const im=(idx:number)=>pImm(parts[idx]??'');
    const lbl=(idx:number)=>{const a=labels.get(parts[idx]);if(a===undefined){errors.push({line:ln,msg:`Unknown label: ${parts[idx]}`});return 0;}return a;};
    try {
      switch(mne) {
        case 'MOV':{const rd=r(1)??0;const iv=im(2);if(iv!==null)words.push(encW(OP.MOV,rd,0,iv));else words.push(enc(OP.MOVR,rd,r(2)??0));break;}
        case 'LDR':   words.push(enc(OP.LDR,  r(1)??0,r(2)??0,0,im(3)??0)); break;
        case 'STR':   words.push(enc(OP.STR,  r(1)??0,r(2)??0,0,im(3)??0)); break;
        case 'LDR8':  words.push(enc(OP.LDR8, r(1)??0,r(2)??0,0,im(3)??0)); break;
        case 'STR8':  words.push(enc(OP.STR8, r(1)??0,r(2)??0,0,im(3)??0)); break;
        case 'ADD':{const rd=r(1)??0,rs=r(2)??0;const rt3=r(3),iv=im(3);if(rt3!==null)words.push(enc(OP.ADD,rd,rs,rt3));else words.push(encW(OP.ADD,rd,rs,iv??0));break;}
        case 'SUB':{const rd=r(1)??0,rs=r(2)??0;const rt3=r(3),iv=im(3);if(rt3!==null)words.push(enc(OP.SUB,rd,rs,rt3));else words.push(encW(OP.SUB,rd,rs,iv??0));break;}
        case 'MUL':   words.push(enc(OP.MUL, r(1)??0,r(2)??0,r(3)??0)); break;
        case 'DIV':   words.push(enc(OP.DIV, r(1)??0,r(2)??0,r(3)??0)); break;
        case 'AND':   words.push(enc(OP.AND, r(1)??0,r(2)??0,r(3)??0)); break;
        case 'OR':    words.push(enc(OP.OR,  r(1)??0,r(2)??0,r(3)??0)); break;
        case 'XOR':   words.push(enc(OP.XOR, r(1)??0,r(2)??0,r(3)??0)); break;
        case 'NOT':   words.push(enc(OP.NOT, r(1)??0,r(2)??0)); break;
        case 'SHL':   words.push(encW(OP.SHL,r(1)??0,r(2)??0,im(3)??0)); break;
        case 'SHR':   words.push(encW(OP.SHR,r(1)??0,r(2)??0,im(3)??0)); break;
        case 'JMP':{const t=labels.get(parts[1])??lbl(1);words.push(encW(OP.JMP,0,0,t));break;}
        case 'JZ': {const t=labels.get(parts[1])??lbl(1);words.push(encW(OP.JZ, 0,0,t));break;}
        case 'JNZ':{const t=labels.get(parts[1])??lbl(1);words.push(encW(OP.JNZ,0,0,t));break;}
        case 'JLT':{const rd=r(1)??0,rs=r(2)??0;const t=labels.get(parts[3])??lbl(3);words.push(enc(OP.JLT,rd,rs,0,t&0xFFF));break;}
        case 'JGT':{const rd=r(1)??0,rs=r(2)??0;const t=labels.get(parts[3])??lbl(3);words.push(enc(OP.JGT,rd,rs,0,t&0xFFF));break;}
        case 'CALL':{const t=labels.get(parts[1])??lbl(1);words.push(encW(OP.CALL,0,0,t));break;}
        case 'RET':   words.push(enc(OP.RET)); break;
        case 'PUSH':  words.push(enc(OP.PUSH,r(1)??0)); break;
        case 'POP':   words.push(enc(OP.POP, r(1)??0)); break;
        case 'INT':   words.push(encW(OP.INT,0,0,im(1)??0)); break;
        case 'NOP':   words.push(enc(OP.NOP)); break;
        case 'HALT':  words.push(enc(OP.HALT)); break;
        case 'DEFOP': words.push(enc(OP.DEFOP)); break;
        case 'KILLOP':words.push(enc(OP.KILLOP)); break;
        case 'FREEZE':words.push(enc(OP.FREEZE)); break;
        case 'THAW':  words.push(encW(OP.THAW,0,0,im(1)??0)); break;
        case 'INVOKE':words.push(enc(OP.INVOKE)); break;
        default: errors.push({line:ln,msg:`Unknown mnemonic: ${mne}`});
      }
    } catch(e:any) { errors.push({line:ln,msg:e.message??String(e)}); }
  }
  return {words,errors,labels};
}

function disassemble(words:number[],base=SEG_CODE_BASE):string[] {
  const names=new Map<number,string>(Object.entries(OP).map(([k,v])=>[v,k]));
  return words.map((w,i)=>{
    const addr=(base+i*4).toString(16).padStart(8,'0');
    const op=(w>>>24)&0xFF,rd=(w>>>20)&0xF,rs=(w>>>16)&0xF,imm=w&0xFFFF;
    return `0x${addr}  ${w.toString(16).padStart(8,'0')}  ${(names.get(op)??'???').padEnd(7)} R${rd}, R${rs}, #${imm}`;
  });
}

// ─── LIVING FILESYSTEM ───────────────────────────────────────────────────────
function fakeHash(s:string):string {
  let h=0x811c9dc5;
  for(let i=0;i<s.length;i++){h^=s.charCodeAt(i);h=Math.imul(h,0x01000193)>>>0;}
  return h.toString(16).padStart(8,'0')+(Date.now()&0xFFFFFF).toString(16).padStart(6,'0');
}
interface FSObj { type:string; hash:string; }
interface Blob  extends FSObj { type:'blob'; content:string; }
interface Tree  extends FSObj { type:'tree'; entries:Record<string,string>; }
interface Commit extends FSObj { type:'commit'; tree:string; parent:string|null; message:string; ts:number; }

class LivingFS {
  private objects=new Map<string,Blob|Tree|Commit>();
  private head:string|null=null;
  private store(o:Blob|Tree|Commit):string { this.objects.set(o.hash,o);return o.hash; }
  private curTree():Record<string,string> {
    if(!this.head)return {};
    const c=this.objects.get(this.head) as Commit|undefined;
    const t=this.objects.get(c?.tree??'') as Tree|undefined;
    return t?{...t.entries}:{};
  }
  write(path:string,content:string):string {
    const blob:Blob={type:'blob',hash:fakeHash(content+path),content};
    this.store(blob);
    const entries={...this.curTree(),[path]:blob.hash};
    const tree:Tree={type:'tree',hash:fakeHash(JSON.stringify(entries)),entries};
    this.store(tree);
    const commit:Commit={type:'commit',hash:fakeHash(tree.hash+(this.head??'')+content),tree:tree.hash,parent:this.head,message:`write:${path}`,ts:Date.now()};
    this.store(commit);
    this.head=commit.hash;
    return blob.hash;
  }
  read(path:string):string|null {
    const e=this.curTree(); const bH=e[path];
    return bH?(this.objects.get(bH) as Blob|undefined)?.content??null:null;
  }
  readAt(path:string,commitHash:string):string|null {
    const c=this.objects.get(commitHash) as Commit|undefined;
    const t=this.objects.get(c?.tree??'') as Tree|undefined;
    const bH=t?.entries[path];
    return bH?(this.objects.get(bH) as Blob|undefined)?.content??null:null;
  }
  log(path:string):Commit[] {
    const r:Commit[]=[]; let h=this.head;
    while(h){const c=this.objects.get(h) as Commit|undefined;if(!c)break;const t=this.objects.get(c.tree) as Tree|undefined;if(t?.entries[path]!==undefined)r.push(c);h=c.parent;}
    return r;
  }
  ls():string[] { return Object.keys(this.curTree()); }
  commits():Commit[] {
    const r:Commit[]=[]; let h=this.head;
    while(h){const c=this.objects.get(h) as Commit|undefined;if(!c)break;r.push(c);h=c.parent;}
    return r;
  }
}

// ─── PULSE SCHEDULER ─────────────────────────────────────────────────────────
interface Pulse { id:number; name:string; cpu:CPU; state:string; ticks:number; }
class Scheduler {
  pulses:Pulse[] = []; nextId=1; logger=(m:string)=>{};
  spawn(name:string,cpu:CPU,addr=SEG_CODE_BASE):Pulse {
    const p:Pulse={id:this.nextId++,name,cpu,state:'NASCENT',ticks:0};
    cpu.ip=addr; this.pulses.push(p);
    this.logger(`[SCHED] Pulse #${p.id} "${name}" spawned`);
    return p;
  }
  tick(budget=50) {
    for(const p of this.pulses){
      if(p.state==='DEAD')continue;
      p.state='RUNNING'; p.cpu.yielded=false;
      const ran=p.cpu.run(budget); p.ticks+=ran;
      p.state=p.cpu.halted?'DEAD':p.cpu.yielded?'YIELDED':'RUNNING';
    }
  }
  clear(){this.pulses=[];this.nextId=1;}
}

// ─── GLOBAL STATE ────────────────────────────────────────────────────────────
const cpu  = new CPU();
const sched = new Scheduler();
const vfs  = new LivingFS();

type CrystalSnap = ReturnType<CPU['freezeState']>;
const crystals:CrystalSnap[] = [];
let selCrystal = -1;
let running = false;
let activePanel = 'vm';

// ─── DOM ─────────────────────────────────────────────────────────────────────
const $  = (id:string) => document.getElementById(id)!;
const elStatus   = $('status-pill');
const elStatTxt  = $('status-text');
const elTick     = $('tick-count');
const elBtnRun   = $('btn-run') as HTMLButtonElement;
const termBody   = $('terminal-body');
const termInput  = $('term-input') as HTMLInputElement;
const memCanvas  = $('mem-canvas') as HTMLCanvasElement;
const memHov     = $('mem-hover-addr');
const regGrid    = $('register-grid');
const opList     = $('opcode-list');
const opCnt      = $('op-count');
const pulseList  = $('pulse-list');
const traceList  = $('trace-list');
const asmEditor  = $('asm-editor') as HTMLTextAreaElement;
const lineNums   = $('line-numbers');
const byteOut    = $('bytecode-output');

// ─── LOGGING ─────────────────────────────────────────────────────────────────
function tlog(text:string, cls='sys') {
  const div=document.createElement('div');
  div.className=`term-line ${cls}`;
  const p=document.createElement('span');
  p.className='prompt';
  p.textContent=cls==='user-cmd'?'PC›':cls==='error'?'!!›':cls==='morph'?'⟡›':cls==='crystal'?'⟡›':'  ';
  const t=document.createElement('span');
  t.className='text';
  t.textContent=text;
  div.appendChild(p); div.appendChild(t);
  termBody.appendChild(div);
  termBody.scrollTop=termBody.scrollHeight;
}

cpu.on('log',(m:string)=>tlog(m, m.startsWith('[MORPHIC]')?'morph':m.startsWith('[CRYSTAL]')?'crystal':m.startsWith('[TRAP]')?'error':'sys'));
cpu.on('stdout',(m:string)=>tlog(`stdout: ${m}`,'success'));
cpu.on('trap',()=>setStatus('halted'));
cpu.on('halt',()=>{ if(running)stopLoop(); setStatus('halted'); });
cpu.on('defop',()=>renderOps());
cpu.on('freeze',()=>doFreeze());
cpu.on('thaw',(i:number)=>doThaw(i));
sched.logger = (m:string)=>tlog(m,'sys');

// ─── STATUS ──────────────────────────────────────────────────────────────────
function setStatus(s:'idle'|'running'|'halted') {
  elStatus.className=`status-pill ${s}`;
  elStatTxt.textContent=s.toUpperCase();
}

// ─── PANEL NAV ───────────────────────────────────────────────────────────────
function switchPanel(name:string) {
  activePanel=name;
  document.querySelectorAll('.panel-view').forEach(p=>p.classList.remove('active'));
  document.querySelectorAll('.nav-btn').forEach(b=>b.classList.remove('active'));
  $(`panel-${name}`)?.classList.add('active');
  $(`nav-${name}`)?.classList.add('active');
  if(name==='crystal') renderCrystals();
  if(name==='fs') renderFS();
}
document.querySelectorAll('.nav-btn').forEach(btn=>{
  btn.addEventListener('click',()=>switchPanel((btn as HTMLElement).dataset.panel??'vm'));
});

// ─── REGISTERS ───────────────────────────────────────────────────────────────
function initRegGrid() {
  regGrid.innerHTML='';
  const ali:Record<number,string>={12:'SP',13:'FP',14:'LR',15:'IP'};
  for(let i=0;i<16;i++){
    const row=document.createElement('div');
    row.className='reg-row'; row.id=`rr-${i}`;
    row.innerHTML=`<span class="reg-name">${ali[i]??`R${i}`}</span><span class="reg-val" id="rv-${i}">0x0000000000000000</span>`;
    regGrid.appendChild(row);
  }
}
let prevRegs=new Array<string>(16).fill('');
function renderRegs() {
  for(let i=0;i<16;i++){
    const el=document.getElementById(`rv-${i}`); if(!el) continue;
    const disp=`0x${cpu.r[i].toString(16).padStart(16,'0')}`;
    if(disp!==prevRegs[i]){
      el.textContent=disp; prevRegs[i]=disp;
      const row=document.getElementById(`rr-${i}`);
      row?.classList.add('just-written');
      setTimeout(()=>row?.classList.remove('just-written'),350);
    }
  }
  const sf=(id:string,on:boolean)=>{const e=document.getElementById(id);on?e?.classList.add('active'):e?.classList.remove('active');};
  sf('flag-z',cpu.flag_zero); sf('flag-c',cpu.flag_carry); sf('flag-o',cpu.flag_overflow); sf('flag-h',cpu.halted);
  const pb=$('privilege-badge');
  if(pb) pb.textContent=['KERNEL','SYSTEM','USER'][cpu.priv]??'?';
}

// ─── OPCODE MAP ──────────────────────────────────────────────────────────────
function renderOps() {
  opList.innerHTML='';
  const entries=[...cpu.ops.values()].sort((a,b)=>a.id-b.id);
  for(const e of entries){
    const div=document.createElement('div');
    div.className=`op-entry ${e.dynamic?'meta defop':'core'}`;
    div.innerHTML=`<span class="op-hex">0x${e.id.toString(16).padStart(2,'0')}</span><span class="op-name">${e.name}</span><span class="op-priv">${['KERNEL','SYSTEM','USER'][e.priv]??'?'}</span>`;
    opList.appendChild(div);
  }
  opCnt.textContent=`${entries.length} ops`;
}

// ─── MEMORY CANVAS ───────────────────────────────────────────────────────────
let ctx:CanvasRenderingContext2D|null=null;
const COLS=80, ROWS=32;

function initCanvas() {
  const dpr=window.devicePixelRatio||1;
  const rect=memCanvas.parentElement!.getBoundingClientRect();
  const W=rect.width>0?rect.width:800, H=rect.height>0?rect.height:180;
  memCanvas.width=W*dpr; memCanvas.height=H*dpr;
  memCanvas.style.width=W+'px'; memCanvas.style.height=H+'px';
  ctx=memCanvas.getContext('2d');
  ctx?.scale(dpr,dpr);
}
function renderMem() {
  if(!ctx) return;
  const W=memCanvas.width/(window.devicePixelRatio||1);
  const H=memCanvas.height/(window.devicePixelRatio||1);
  const cW=W/COLS, cH=H/ROWS;
  const heat=cpu.mem.heatGrid(COLS,ROWS);
  const blockSize=Math.floor(MEM_SIZE/(COLS*ROWS));
  ctx.fillStyle='rgba(4,4,14,0.9)'; ctx.fillRect(0,0,W,H);
  for(let y=0;y<ROWS;y++){
    for(let x=0;x<COLS;x++){
      const idx=y*COLS+x, h=heat[idx];
      const addr=idx*blockSize;
      let r=99,g=102,b=241;
      if(addr>=SEG_OPMAP_BASE)       {r=244;g=114;b=182;}
      else if(addr>=SEG_VOID_BASE)   {r= 55;g= 65;b= 81;}
      else if(addr>=SEG_SHADOW_BASE) {r= 45;g=212;b=191;}
      else if(addr>=SEG_LIVE_BASE)   {r= 34;g=211;b=238;}
      // base dim + heat glow
      const timeWave = Math.sin(performance.now() / 1000 + (x * 0.1) + (y * 0.05)) * 0.05 + 0.05;
      let baseAlpha = 0.12 + timeWave;
      if (addr === 0) baseAlpha += 0.1;
      
      const alpha = Math.min(1, baseAlpha + h * 0.95);
      ctx.fillStyle = `rgba(${r},${g},${b},${alpha})`;
      ctx.fillRect(x * cW + 0.5, y * cH + 0.5, cW - 1, cH - 1);
      
      if(h > 0.3){
        ctx.shadowColor = `rgb(${r},${g},${b})`; 
        ctx.shadowBlur = 8 + (h * 10);
        ctx.fillStyle = `rgba(${r},${g},${b},${h * 0.8})`;
        ctx.fillRect(x * cW + 0.5, y * cH + 0.5, cW - 1, cH - 1);
        ctx.shadowBlur = 0;
      }
    }
  }
  // IP cursor
  const ipOff=cpu.ip&(MEM_SIZE-1);
  const ipBlock=Math.floor(ipOff/blockSize);
  if(ipBlock<COLS*ROWS){
    const cx=(ipBlock%COLS)*cW+cW/2, cy=Math.floor(ipBlock/COLS)*cH+cH/2;
    ctx.fillStyle='#f59e0b'; ctx.shadowColor='#f59e0b'; ctx.shadowBlur=10;
    ctx.beginPath(); ctx.arc(cx,cy,3,0,Math.PI*2); ctx.fill();
    ctx.shadowBlur=0;
  }
}
memCanvas.addEventListener('mousemove',e=>{
  const rect=memCanvas.getBoundingClientRect();
  const cW=rect.width/COLS, cH=rect.height/ROWS;
  const col=Math.floor((e.clientX-rect.left)/cW), row=Math.floor((e.clientY-rect.top)/cH);
  const blockSize=Math.floor(MEM_SIZE/(COLS*ROWS));
  memHov.textContent=`[0x${((row*COLS+col)*blockSize).toString(16).toUpperCase()}]`;
});
memCanvas.addEventListener('mouseleave',()=>{memHov.textContent='';});

// ─── TRACE ───────────────────────────────────────────────────────────────────
function renderTrace() {
  traceList.innerHTML='';
  for(const t of [...cpu.trace].reverse().slice(0,32)){
    const div=document.createElement('div');
    div.className='trace-entry';
    div.innerHTML=`<span class="tr-tick">#${t.tick}</span><span class="tr-addr">0x${t.ip.toString(16).padStart(5,'0')}</span><span class="tr-op">${t.opName}</span><span class="tr-args">${t.args}</span>`;
    traceList.appendChild(div);
  }
}

// ─── PULSES ──────────────────────────────────────────────────────────────────
function renderPulses() {
  pulseList.innerHTML='';
  if(!sched.pulses.length){
    pulseList.innerHTML='<div style="color:var(--text-muted);font-size:0.72rem;padding:0.5rem">No pulses spawned.</div>';
    return;
  }
  for(const p of sched.pulses){
    const div=document.createElement('div');
    div.className=`pulse-entry ${p.state.toLowerCase()}`;
    const col=p.state==='RUNNING'?'var(--green-400)':p.state==='DEAD'?'var(--text-muted)':'var(--orange-400)';
    div.innerHTML=`<span class="pulse-dot"></span><span class="pulse-name">⟁ ${p.name}</span><span class="pulse-ticks">${p.ticks}t</span><span class="pulse-state" style="color:${col}">${p.state}</span>`;
    pulseList.appendChild(div);
  }
}

// ─── CRYSTALS ────────────────────────────────────────────────────────────────
function doFreeze() {
  const snap=cpu.freezeState(); crystals.push(snap);
  tlog(`⟡ Crystal #${crystals.length-1} frozen — tick ${snap.ticks}, ${snap.opcodes.length} ops`,'crystal');
  renderCrystals();
}
function doThaw(idx:number) {
  const s=crystals[idx]; if(!s){tlog(`No crystal #${idx}`,'error');return;}
  cpu.thawState(s); renderAll();
  tlog(`⟡ Restored from Crystal #${idx}`,'crystal');
}
function renderCrystals() {
  const el=$('crystal-list');
  if(!crystals.length){el.innerHTML='<div class="crystal-empty">No Time Crystals. Click <strong>⟡ Freeze Crystal</strong> to capture a snapshot.</div>';return;}
  el.innerHTML='';
  crystals.forEach((c,i)=>{
    const div=document.createElement('div');
    div.className=`crystal-item${selCrystal===i?' selected':''}`;
    div.innerHTML=`<div class="crystal-item-id">⟡ Crystal #${i}</div><div class="crystal-item-meta">Tick ${c.ticks} · ${c.opcodes.length} ops · ${new Date(c.ts).toLocaleTimeString()}</div>`;
    div.onclick=()=>{selCrystal=i;renderCrystals();renderCrystalDetail(c);};
    el.appendChild(div);
  });
}
function renderCrystalDetail(s:CrystalSnap) {
  const el=$('crystal-detail');
  const ali:Record<number,string>={12:'SP',13:'FP',14:'LR',15:'IP'};
  el.innerHTML=`
    <div class="crystal-section-title">Registers at Tick ${s.ticks}</div>
    <div class="crystal-reg-grid">${s.r.map((v,i)=>`<div class="crystal-reg"><div class="name">${ali[i]??`R${i}`}</div><div class="val">0x${v.toString(16).padStart(8,'0')}</div></div>`).join('')}</div>
    <div class="crystal-section-title">Opcodes (${s.opcodes.length})</div>
    ${s.opcodes.slice(0,20).map(o=>`<div style="font-size:0.68rem;color:${o.dynamic?'var(--pink-400)':'var(--green-400)'}">0x${o.id.toString(16).padStart(2,'0')} ${o.name}</div>`).join('')}
    <div class="crystal-section-title" style="margin-top:0.75rem">Last Instructions</div>
    ${s.trace.slice(-8).map(t=>`<div style="font-size:0.68rem;color:var(--text-secondary)">#${t.tick} <span style="color:var(--purple-400)">${t.opName}</span> ${t.args}</div>`).join('')}
  `;
}

// ─── FILESYSTEM ──────────────────────────────────────────────────────────────
function renderFS() {
  const el=$('fs-tree');
  const files=vfs.ls();
  const commits=vfs.commits();
  if(!files.length){el.innerHTML='<div style="color:var(--text-muted);font-size:0.75rem;padding:0.5rem">No files. Use the inspector below.</div>';return;}
  el.innerHTML=`<div class="fs-node"><span class="fn-icon">⌂</span><span class="fn-name">/</span></div>`
    +files.map(f=>`<div class="fs-node" style="padding-left:1.5rem" onclick="document.getElementById('fs-path').value='${f}';readFSFile()"><span class="fn-icon">⌁</span><span class="fn-name">${f}</span><span class="fn-hash">${vfs.read(f)?.length??0}B</span></div>`).join('')
    +`<div style="color:var(--text-muted);font-size:0.65rem;padding:0.5rem;text-transform:uppercase;letter-spacing:.06em">${commits.length} commits in DAG</div>`;
}
(window as any).readFSFile=()=>{
  const path=($('fs-path') as HTMLInputElement).value;
  ($('fs-content') as HTMLTextAreaElement).value=vfs.read(path)??'';
};
$('btn-fs-write').addEventListener('click',()=>{
  const path=($('fs-path') as HTMLInputElement).value.trim();
  const content=($('fs-content') as HTMLTextAreaElement).value;
  if(!path)return;
  const hash=vfs.write(path,content);
  tlog(`💾 fs.write("${path}") → ${hash.slice(0,8)}…`,'success');
  renderFS(); renderFSHistory(path);
});
$('btn-fs-read').addEventListener('click',()=>{(window as any).readFSFile();renderFSHistory(($('fs-path') as HTMLInputElement).value);});
function renderFSHistory(path:string) {
  const el=$('fs-history');
  const log=vfs.log(path);
  if(!log.length){el.innerHTML='<span class="placeholder-text">No history</span>';return;}
  el.innerHTML=log.map(c=>`<div class="fs-hist-entry"><span class="fs-hist-hash">${c.hash.slice(0,10)}…</span><span class="fs-hist-preview">${vfs.readAt(path,c.hash)?.slice(0,60)??''}</span></div>`).join('');
}

// ─── ASM EDITOR ──────────────────────────────────────────────────────────────
function updateLN() {
  const lines=asmEditor.value.split('\n').length;
  lineNums.textContent=Array.from({length:lines},(_,i)=>i+1).join('\n');
}
asmEditor.addEventListener('input',updateLN);
asmEditor.addEventListener('keydown',e=>{
  if(e.key==='Tab'){e.preventDefault();const s=asmEditor.selectionStart;asmEditor.value=asmEditor.value.slice(0,s)+'    '+asmEditor.value.slice(s);asmEditor.selectionStart=asmEditor.selectionEnd=s+4;updateLN();}
});
updateLN();

$('btn-asm-assemble').addEventListener('click',()=>{
  const res=assemble(asmEditor.value);
  if(res.errors.length){
    byteOut.innerHTML=res.errors.map(e=>`<span style="color:var(--red-400)">L${e.line}: ${e.msg}</span>`).join('\n');
    res.errors.forEach(e=>tlog(`ASM Error L${e.line}: ${e.msg}`,'error'));
    return;
  }
  cpu.loadProgram(res.words); cpu.halted=false;
  byteOut.innerHTML=disassemble(res.words).map(l=>`<span>${l}</span>`).join('\n');
  tlog(`ASM: ${res.words.length} instructions loaded at 0x${SEG_CODE_BASE.toString(16)}`,'success');
  setStatus('idle'); renderAll(); switchPanel('vm');
});
$('btn-asm-clear').addEventListener('click',()=>{asmEditor.value='';byteOut.innerHTML='<span class="placeholder-text">Assemble code to see bytecode...</span>';updateLN();});

// ─── TERMINAL ────────────────────────────────────────────────────────────────
const cmdHistory:string[]=[];
let histIdx=-1;

termInput.addEventListener('keydown',e=>{
  if(e.key==='ArrowUp'){histIdx=Math.min(histIdx+1,cmdHistory.length-1);termInput.value=cmdHistory[histIdx]??'';return;}
  if(e.key==='ArrowDown'){histIdx=Math.max(histIdx-1,-1);termInput.value=histIdx>=0?cmdHistory[histIdx]:'';return;}
  if(e.key!=='Enter')return;
  const raw=termInput.value.trim(); if(!raw)return;
  cmdHistory.unshift(raw); histIdx=-1;
  tlog(raw,'user-cmd'); termInput.value='';
  handleREPL(raw);
});

function handleREPL(raw:string) {
  const u=raw.toUpperCase(); const parts=raw.split(/\s+/);
  if(u==='HELP'){
    tlog('Commands: HELP, STATUS, REGS, OPCODES, LS, STEP, RUN, HALT, RESET, FREEZE, THAW <n>','sys');
    tlog('ASM instructions: MOV R0, #42 | ADD R1, R0, #5 | DEFOP | HALT','sys');
    return;
  }
  if(u==='STATUS'){tlog(`IP=0x${cpu.ip.toString(16)} TICKS=${cpu.ticks} HALTED=${cpu.halted} OPS=${cpu.ops.size}`,'sys');return;}
  if(u==='REGS'){const ali:Record<number,string>={12:'SP',13:'FP',14:'LR',15:'IP'};for(let i=0;i<16;i++)tlog(`  ${(ali[i]??`R${i}`).padEnd(3)} = 0x${cpu.r[i].toString(16).padStart(16,'0')}`,'sys');return;}
  if(u==='OPCODES'){for(const e of cpu.ops.values())tlog(`  0x${e.id.toString(16).padStart(2,'0')} ${e.name} [${['KERNEL','SYSTEM','USER'][e.priv]??'?'}]${e.dynamic?' ⬧ DYNAMIC':''}`,'sys');return;}
  if(u==='LS'){tlog(vfs.ls().join('\n')||'(empty filesystem)','sys');return;}
  if(u==='FREEZE'){doFreeze();return;}
  if(u.startsWith('THAW')){doThaw(parseInt(parts[1]??'0'));return;}
  if(u==='STEP'){doStep();return;}
  if(u==='RUN'){startLoop();return;}
  if(u==='HALT'){stopLoop();return;}
  if(u==='RESET'){doReset();return;}

  // Try to DEFOP by name: "DEFOP myop"
  if(u.startsWith('DEFOP ')&&parts[1]){
    cpu.defop(parts[1]);
    renderOps();
    return;
  }

  // Assemble inline
  const res=assemble(raw);
  if(res.errors.length){tlog(res.errors[0].msg,'error');return;}
  if(res.words.length){
    cpu.loadProgram(res.words); cpu.halted=false;
    cpu.run(res.words.length+2);
    renderAll();
    tlog(`Executed ${res.words.length} instruction(s). IP=0x${cpu.ip.toString(16)}`,'sys');
  }
}

// ─── RUN LOOP ────────────────────────────────────────────────────────────────
function startLoop() {
  if(running)return;
  if(cpu.halted){tlog('CPU halted. Use RESET to restart.','error');return;}
  running=true; setStatus('running');
  elBtnRun.textContent='⬛ Halt'; elBtnRun.classList.add('halting');
  rafLoop();
}
function stopLoop() {
  running=false; setStatus(cpu.halted?'halted':'idle');
  elBtnRun.textContent='▶ Run'; elBtnRun.classList.remove('halting');
}
function rafLoop() {
  if(!running)return;
  if(cpu.halted){stopLoop();return;}
  sched.tick(50); cpu.run(50);
  renderAll(); elTick.textContent=cpu.ticks.toLocaleString();
  requestAnimationFrame(rafLoop);
}
function doStep() {
  if(cpu.halted){tlog('Halted. RESET to restart.','error');return;}
  cpu.tick(); renderAll(); elTick.textContent=cpu.ticks.toLocaleString();
}
function doReset() {
  stopLoop(); cpu.resetHard(); sched.clear();
  termBody.innerHTML=''; prevRegs.fill('');
  tlog('PhantomCore VM reset — Morphic layer re-initialized.','sys');
  tlog(`Core instructions: ${cpu.ops.size} opcodes in dispatch table.`,'sys');
  elTick.textContent='0'; setStatus('idle'); renderAll();
}

// ─── MASTER RENDER & DIAGNOSTICS ─────────────────────────────────────────────
let lastTime = performance.now();
let lastTicks = 0;
let smoothedLoad = 0;

function renderAll() {
  renderRegs(); renderOps(); renderMem(); renderTrace(); renderPulses();
  const dLoad = document.getElementById('diag-load');
  const dMem  = document.getElementById('diag-mem');
  const dBus  = document.getElementById('diag-bus');
  const dEnt  = document.getElementById('diag-ent');
  
  const now = performance.now();
  const dt = now - lastTime;
  
  if (dt >= 100) { // Update diagnostics every 100ms
    const ticksDelta = cpu.ticks - lastTicks;
    
    // CPU Load: based on ticks per ms vs theoretical max (e.g. 50 ticks per 16ms = ~3 ticks/ms)
    const rawLoad = running ? Math.min(100, (ticksDelta / dt) * 33) : 0;
    smoothedLoad = smoothedLoad * 0.8 + rawLoad * 0.2;
    
    // Mem Cycle: proportional to recent ghost memory activity
    const activityLevel = cpu.mem.activity.length;
    let cycleTime = running ? Math.max(1, 20 - (activityLevel / 20)) : 0;
    
    // Bus Rate: instructions + memory access
    const busRate = running ? ((ticksDelta * 4 + activityLevel) / dt).toFixed(2) : '0.00';
    
    // Entropy: rough estimate based on unique active memory blocks
    let entropyStr = "Ultra Low";
    if (activityLevel > 300) entropyStr = "CRITICAL";
    else if (activityLevel > 150) entropyStr = "High";
    else if (activityLevel > 40) entropyStr = "Nominal";
    else if (running) entropyStr = "Low";

    if(dLoad) {
      dLoad.textContent = smoothedLoad.toFixed(1) + '%';
      dLoad.style.color = smoothedLoad > 80 ? 'var(--pink-400)' : 'var(--green-400)';
    }
    if(dMem)  dMem.textContent  = cycleTime.toFixed(1) + 'ns';
    if(dBus)  dBus.textContent  = busRate + ' MB/s';
    if(dEnt) {
      dEnt.textContent = entropyStr;
      dEnt.style.color = activityLevel > 300 ? 'var(--red-400)' : 'var(--pink-400)';
    }

    lastTime = now;
    lastTicks = cpu.ticks;
  }
}

// ─── DEMO ────────────────────────────────────────────────────────────────────
const DEMO_ASM=`; PhantomCore Demo — Fibonacci sequence
; R0=fib(n-2), R1=fib(n-1), R2=counter, R3=limit

.code
main:
    MOV   R0, #0
    MOV   R1, #1
    MOV   R2, #0
    MOV   R3, #25
.fib_loop:
    ADD   R4, R0, R1
    MOV   R0, R1
    MOV   R1, R4
    ADD   R2, R2, #1
    JLT   R2, R3, .fib_loop
    DEFOP
    HALT
`;
$('btn-demo').addEventListener('click',()=>{
  asmEditor.value=DEMO_ASM; updateLN(); switchPanel('asm');
  vfs.write('/sys/demo.pasm',DEMO_ASM);
  vfs.write('/sys/readme.txt','PhantomCore v1.0 — Morphic Virtual Machine');
  vfs.write('/home/user/notes.txt','Hello from the content-addressed DAG filesystem!');
  tlog('Demo program loaded in ASM Editor. Press ▶ Assemble & Load.','sys');
});

// ─── GLOBAL CLICK DELEGATION for Crystal panel buttons ───────────────────────
document.addEventListener('click',e=>{
  const t=e.target as HTMLElement;
  if(t.id==='btn-freeze') doFreeze();
  if(t.id==='btn-thaw'){
    if(selCrystal>=0)doThaw(selCrystal);
    else tlog('Select a crystal in the list first.','error');
  }
});
$('btn-run').addEventListener('click',()=>running?stopLoop():startLoop());
$('btn-step').addEventListener('click',doStep);
$('btn-reset').addEventListener('click',doReset);
$('btn-spawn-pulse').addEventListener('click',()=>{
  const nc=new CPU(); nc.mem.thaw(cpu.mem.freeze());
  const p=sched.spawn(`pulse_${sched.pulses.length+1}`,nc,SEG_CODE_BASE);
  renderPulses(); tlog(`[SCHED] Pulse "${p.name}" #${p.id} spawned`,'sys');
});

// ─── BOOT ─────────────────────────────────────────────────────────────────────
function boot() {
  initRegGrid();

  // Canvas init needs a small defer to get real layout dimensions
  setTimeout(()=>{
    initCanvas();
    new ResizeObserver(()=>{initCanvas();renderMem();}).observe(memCanvas.parentElement!);

    tlog('PhantomCore Morphic VM v1.0 — booting...','sys');
    setTimeout(()=>tlog(`Dispatch table: ${cpu.ops.size} core instructions initialized.`,'sys'),300);
    setTimeout(()=>tlog('Ghost Memory: 1MB ArrayBuffer segmented LIVE/SHADOW/VOID/OPMAP.','sys'),600);
    setTimeout(()=>tlog('Pulse Scheduler: cooperative round-robin priority queue ready.','sys'),900);
    setTimeout(()=>tlog('Living Filesystem: content-addressed DAG with append-only object store.','sys'),1200);
    setTimeout(()=>tlog('Type HELP for commands, or click Load Demo to see Fibonacci + DEFOP.','sys'),1500);
    setTimeout(()=>{
      // Capture a Genesis Crystal so the user has an immediate snapshot to interact with
      const snap = cpu.freezeState();
      crystals.push(snap);
      renderCrystals();
      tlog('⟡ Crystal #0 (Genesis State) frozen automatically.','crystal');
      
      setStatus('idle'); renderAll();
      // ── Idle animation: write scattered across all segments ──
      function idle() {
        if(!running){
          const segs=[0x0000,0x1000,SEG_CODE_BASE,SEG_LIVE_BASE,SEG_SHADOW_BASE,SEG_VOID_BASE,SEG_OPMAP_BASE];
          // Flood memory with visual noise for the morphic visualizer effect
          for(let i = 0; i < 40; i++) {
            if(Math.random()<0.85) {
              const seg = segs[Math.floor(Math.random() * segs.length)];
              cpu.mem.writeU8(seg+Math.floor(Math.random()*4096), (Math.random()*255)|0);
            }
          }
          renderMem();
        }
        requestAnimationFrame(idle);
      }
      idle();
    },1800);
  },100);
}

boot();
