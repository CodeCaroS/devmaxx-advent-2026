import { createHash } from 'node:crypto';

/** A piece of GPU memory with what the model remembers about `blockSize` tokens. */
export interface Block {
  /** Names the content and everything before it. null while it is not full. */
  hash: string | null;
  /** How many running answers use it. */
  users: number;
}

/**
 * The memory of one GPU. While an answer is written, the model needs its notes about every token before.
 * That memory, not computing power, limits how many answers fit on a GPU.
 * Full blocks stay after use, in case somebody comes back with the same beginning. The longest unused go first.
 */
export function createMemory({ blocks, blockSize, caching = true }: { blocks: number; blockSize: number; caching?: boolean }) {
  const known = new Map<string, Block>();
  const idle = new Set<Block>(); // known, but nobody uses them; oldest first
  let used = 0;

  const use = (block: Block) => {
    if (block.users++ === 0) {
      idle.delete(block);
      used++;
    }
    return block;
  };

  return {
    free: () => blocks - used,
    used: () => used,
    /** The names of all full blocks. Up to `shared` tokens the content is the same for everybody, after that it belongs to `owner`. */
    names(tokens: string[], shared: number, owner: string, from: { index: number; parent: string } = { index: 0, parent: '' }) {
      const names: string[] = [];
      let parent = from.parent;
      for (let i = from.index; (i + 1) * blockSize <= tokens.length; i++) {
        const end = (i + 1) * blockSize;
        // With the owner in the name, nobody can find out by the speed of an answer what others have asked.
        const text = JSON.stringify([parent, end > shared ? owner : '', tokens.slice(end - blockSize, end)]);
        names.push((parent = createHash('sha256').update(text).digest('base64')));
      }
      return names;
    },
    /** How many blocks from the beginning are there already. */
    find(names: string[]) {
      if (!caching) return 0;
      const missing = names.findIndex((name) => !known.has(name));
      return missing < 0 ? names.length : missing;
    },
    /** How many of these would come out of the reserve of unused blocks. */
    idleAmong: (names: string[]) => names.filter((name) => idle.has(known.get(name)!)).length,
    reuse: (name: string) => use(known.get(name)!),
    /** An empty block, or null if every one is in use. */
    take(): Block | null {
      if (used === blocks) return null;
      if (used + idle.size === blocks) {
        const [oldest] = idle;
        idle.delete(oldest);
        known.delete(oldest.hash!);
      }
      return use({ hash: null, users: 0 });
    },
    /** The block is full: from now on others may share it. */
    name(block: Block, hash: string) {
      if (!caching || known.has(hash)) return; // two at the same time wrote the same: one is enough
      block.hash = hash;
      known.set(hash, block);
    },
    /** Gives blocks back, the last one first: the beginning of a conversation is worth more than its end. */
    release(list: Block[]) {
      for (const block of list.toReversed()) {
        if (--block.users) continue;
        used--;
        if (block.hash) idle.add(block);
      }
    },
  };
}
