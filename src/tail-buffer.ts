/** Collects bytes but keeps only the last `limit`; bounds the memory a command's output can take. */
export class TailBuffer {
  private chunks: Buffer[] = [];
  private size = 0;
  /** True once any bytes were dropped. */
  truncated = false;
  private readonly limit: number;

  constructor(limit: number) {
    this.limit = limit;
  }

  push(chunk: Buffer): void {
    this.chunks.push(chunk);
    this.size += chunk.length;
    while (this.size > this.limit) {
      const excess = this.size - this.limit;
      this.truncated = true;
      const first = this.chunks[0];
      if (first === undefined) break;
      if (first.length <= excess) {
        this.chunks.shift();
        this.size -= first.length;
      } else {
        this.chunks[0] = first.subarray(excess);
        this.size -= excess;
      }
    }
  }

  /** The bytes kept. */
  bytes(): Buffer {
    return Buffer.concat(this.chunks);
  }

  /** Decoded once, so multi-byte characters split across chunks stay intact. */
  text(): string {
    return Buffer.concat(this.chunks).toString("utf8");
  }
}
