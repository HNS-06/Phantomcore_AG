import { PhantomCPU } from './cpu';
import { SEG_CODE_BASE, SEG_STACK_BASE, SEG_LIVE_BASE } from './memory';

export type PulseState = 'NASCENT'|'RUNNING'|'YIELDED'|'WAITING'|'DEAD';

export interface Pulse {
  id:     number;
  name:   string;
  cpu:    PhantomCPU;
  state:  PulseState;
  ticks:  number;
  priority: number;
  entryAddr: number;
}

export class PulseScheduler {
  private pulses: Pulse[] = [];
  private nextId = 1;
  private activePulse: Pulse | null = null;
  private onLog: (msg: string) => void = () => {};

  setLogger(fn: (s: string) => void) { this.onLog = fn; }

  spawn(name: string, cpu: PhantomCPU, entryAddr: number = SEG_CODE_BASE, priority = 1): Pulse {
    const pulse: Pulse = {
      id: this.nextId++,
      name,
      cpu,
      state: 'NASCENT',
      ticks: 0,
      priority,
      entryAddr,
    };
    pulse.cpu.ip = entryAddr;
    this.pulses.push(pulse);
    this.onLog(`[SCHED] Pulse #${pulse.id} "${name}" spawned at 0x${entryAddr.toString(16)}`);
    return pulse;
  }

  /** Run one round-robin tick across all live pulses */
  tick(budget = 100) {
    for (const pulse of this.pulses) {
      if (pulse.state === 'DEAD') continue;
      pulse.state = 'RUNNING';
      pulse.cpu.yielded = false;

      const ran = pulse.cpu.run(budget);
      pulse.ticks += ran;

      if (pulse.cpu.halted) {
        pulse.state = 'DEAD';
        this.onLog(`[SCHED] Pulse #${pulse.id} "${pulse.name}" halted after ${pulse.ticks} ticks`);
      } else if (pulse.cpu.yielded) {
        pulse.state = 'YIELDED';
      } else {
        pulse.state = 'RUNNING';
      }
    }
  }

  get all(): Pulse[] { return this.pulses; }
  get active(): Pulse | null { return this.activePulse; }
  getAlive(): Pulse[]  { return this.pulses.filter(p => p.state !== 'DEAD'); }

  kill(id: number) {
    const p = this.pulses.find(p => p.id === id);
    if (p) { p.state = 'DEAD'; p.cpu.halted = true; }
  }

  clear() { this.pulses = []; this.nextId = 1; }
}
