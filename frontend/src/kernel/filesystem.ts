/** Content-addressed living DAG filesystem */

export interface Blob { type: 'blob'; hash: string; content: string; }
export interface Tree { type: 'tree'; hash: string; entries: Record<string, string>; }
export interface Commit { type: 'commit'; hash: string; tree: string; parent: string|null; message: string; ts: number; }

function fakeHash(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = (Math.imul(h, 0x1000193) | 0) >>> 0;
  }
  return h.toString(16).padStart(8, '0') + (Date.now() % 0xFFFFFF).toString(16).padStart(6, '0');
}

export class LivingFilesystem {
  private objects = new Map<string, Blob|Tree|Commit>();
  private refHead: string | null = null; // HEAD commit hash

  private store(obj: Blob|Tree|Commit): string {
    this.objects.set(obj.hash, obj);
    return obj.hash;
  }

  private currentTreeEntries(): Record<string, string> {
    if (!this.refHead) return {};
    const c = this.objects.get(this.refHead) as Commit|undefined;
    if (!c) return {};
    const t = this.objects.get(c.tree) as Tree|undefined;
    return t ? { ...t.entries } : {};
  }

  write(path: string, content: string): string {
    const blob: Blob = { type: 'blob', hash: fakeHash(content + path), content };
    this.store(blob);

    const entries = this.currentTreeEntries();
    entries[path] = blob.hash;
    const treeHash = fakeHash(JSON.stringify(entries));
    const tree: Tree = { type: 'tree', hash: treeHash, entries };
    this.store(tree);

    const commit: Commit = {
      type: 'commit',
      hash: fakeHash(treeHash + this.refHead + content),
      tree: treeHash,
      parent: this.refHead,
      message: `write: ${path}`,
      ts: Date.now(),
    };
    this.store(commit);
    this.refHead = commit.hash;
    return blob.hash;
  }

  read(path: string): string | null {
    const entries = this.currentTreeEntries();
    const blobHash = entries[path];
    if (!blobHash) return null;
    const blob = this.objects.get(blobHash) as Blob|undefined;
    return blob?.content ?? null;
  }

  /** Read file as it existed at a given commit hash */
  readAt(path: string, commitHash: string): string | null {
    const c = this.objects.get(commitHash) as Commit|undefined;
    if (!c) return null;
    const t = this.objects.get(c.tree) as Tree|undefined;
    if (!t) return null;
    const bH = t.entries[path];
    if (!bH) return null;
    const b = this.objects.get(bH) as Blob|undefined;
    return b?.content ?? null;
  }

  /** All commits that affected a given path */
  log(path: string): Commit[] {
    const result: Commit[] = [];
    let hash = this.refHead;
    while (hash) {
      const c = this.objects.get(hash) as Commit|undefined;
      if (!c) break;
      const t = this.objects.get(c.tree) as Tree|undefined;
      if (t && t.entries[path] !== undefined) result.push(c);
      hash = c.parent ?? null;
    }
    return result;
  }

  /** List all files in current tree */
  ls(): string[] {
    return Object.keys(this.currentTreeEntries());
  }

  /** List all commits in DAG (linear for now) */
  commits(): Commit[] {
    const result: Commit[] = [];
    let hash = this.refHead;
    while (hash) {
      const c = this.objects.get(hash) as Commit|undefined;
      if (!c) break;
      result.push(c);
      hash = c.parent ?? null;
    }
    return result;
  }

  get head(): string|null { return this.refHead; }
}
