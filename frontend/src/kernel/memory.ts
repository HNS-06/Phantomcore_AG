/** PhantomCore Ghost Memory — Segmented Virtual Address Space
 *
 *  0x00000000 – 0x0FFFFFFF  Kernel reserved (OS/opcode table)
 *  0x10000000 – 0x3FFFFFFF  Code segment
 *  0x40000000 – 0x7FFFFFFF  LIVE heap (read/write)
 *  0x80000000 – 0xAFFFFFFF  Stack (grows down from 0xB0000000)
 *  0xB0000000 – 0xDFFFFFFF  SHADOW (copy-on-write)
 *  0xE0000000 – 0xEFFFFFFF  VOID (write-only black hole)
 *  0xF0000000 – 0xFFFFFFFF  OPMAP (read-only live opcode mirror)
 */

export const SEG_CODE_BASE   = 0x10000000;
export const SEG_LIVE_BASE   = 0x40000000;
export const SEG_STACK_BASE  = 0xB0000000;
export const SEG_SHADOW_BASE = 0xB0000000;
export const SEG_VOID_BASE   = 0xE0000000;
export const SEG_OPMAP_BASE  = 0xF0000000;

const MEM_SIZE = 1 * 1024 * 1024; // 1 MB – practical in browser

export interface MemoryActivity {
  addr: number;
  time: number;
  write: boolean;
}

export class GhostMemory {
  public buffer: ArrayBuffer;
  public view: DataView;
  public u8: Uint8Array;
  
  /** Ring buffer of recent memory accesses for heatmap visualization */
  public activity: MemoryActivity[] = [];
  private maxActivity = 256;

  constructor(sizeMB: number = 1) {
    const size = sizeMB * 1024 * 1024;
    this.buffer = new ArrayBuffer(size);
    this.view   = new DataView(this.buffer);
    this.u8     = new Uint8Array(this.buffer);
  }

  private norm(addr: number): number {
    // Strip high segment bits for actual buffer access
    if (addr >= SEG_OPMAP_BASE)   return -1; // OPMAP - handled outside
    if (addr >= SEG_VOID_BASE)    return -2; // VOID
    if (addr >= SEG_SHADOW_BASE)  return addr & (MEM_SIZE - 1);
    if (addr >= SEG_LIVE_BASE)    return addr & (MEM_SIZE - 1);
    if (addr >= SEG_CODE_BASE)    return addr & (MEM_SIZE - 1);
    return addr & (MEM_SIZE - 1); // kernel range
  }

  private track(addr: number, write: boolean) {
    this.activity.push({ addr, time: performance.now(), write });
    if (this.activity.length > this.maxActivity) {
      this.activity.shift();
    }
  }

  readU8(addr: number): number {
    const n = this.norm(addr);
    if (n < 0) return 0;
    this.track(addr, false);
    return this.u8[n] ?? 0;
  }

  writeU8(addr: number, val: number) {
    const n = this.norm(addr);
    if (n === -1) return; // OPMAP is read-only
    if (n === -2) { this.track(addr, true); return; } // VOID - discard
    this.u8[n] = val & 0xFF;
    this.track(addr, true);
  }

  readU32(addr: number): number {
    const n = this.norm(addr);
    if (n < 0 || n + 4 > this.u8.length) return 0;
    this.track(addr, false);
    return this.view.getUint32(n, true);
  }

  writeU32(addr: number, val: number) {
    const n = this.norm(addr);
    if (n < 0 || n + 4 > this.u8.length) return;
    this.view.setUint32(n, val >>> 0, true);
    this.track(addr, true);
  }

  readU64Bi(addr: number): bigint {
    const lo = this.readU32(addr);
    const hi = this.readU32(addr + 4);
    return (BigInt(hi) << 32n) | BigInt(lo >>> 0);
  }

  writeU64Bi(addr: number, val: bigint) {
    this.writeU32(addr,     Number(val & 0xFFFFFFFFn));
    this.writeU32(addr + 4, Number((val >> 32n) & 0xFFFFFFFFn));
  }

  /** Zero out a segment range */
  zeroRange(start: number, len: number) {
    const n = this.norm(start);
    if (n < 0) return;
    this.u8.fill(0, n, Math.min(n + len, this.u8.length));
  }

  /** Write a string as ASCII bytes */
  writeString(addr: number, s: string) {
    for (let i = 0; i < s.length; i++) {
      this.writeU8(addr + i, s.charCodeAt(i));
    }
    this.writeU8(addr + s.length, 0);
  }

  /** Read null-terminated ASCII string */
  readString(addr: number): string {
    let s = '';
    let i = 0;
    while (i < 512) {
      const c = this.readU8(addr + i);
      if (c === 0) break;
      s += String.fromCharCode(c);
      i++;
    }
    return s;
  }

  /** Snapshot for Time Crystal */
  freeze(): Uint8Array {
    return new Uint8Array(this.buffer.slice(0));
  }

  /** Restore from Time Crystal */
  thaw(snap: Uint8Array) {
    this.u8.set(snap.slice(0, this.u8.length));
  }

  /** Get current heat grid: 80×40 => 0..255 intensity per block */
  heatGrid(cols: number, rows: number): Float32Array {
    const grid = new Float32Array(cols * rows);
    const now  = performance.now();
    const blockSize = Math.floor(this.u8.length / (cols * rows));
    
    for (const { addr, time, write } of this.activity) {
      const n = this.norm(addr);
      if (n < 0) continue;
      const block = Math.floor(n / blockSize);
      if (block >= cols * rows) continue;
      const age = (now - time) / 2000; // 0..1 over 2s
      const intensity = write ? 1.0 : 0.5;
      grid[block] = Math.max(grid[block], intensity * (1 - age));
    }
    return grid;
  }
}
