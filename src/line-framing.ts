/** Splits newline-delimited IPC while applying limits to each frame, not each socket chunk. */
export class LineFrameDecoder {
  #remainder = Buffer.alloc(0);
  readonly maxFrameBytes: number;

  constructor(maxFrameBytes: number) {
    if (!Number.isSafeInteger(maxFrameBytes) || maxFrameBytes < 1) throw new Error('Frame limit must be a positive integer');
    this.maxFrameBytes = maxFrameBytes;
  }

  push(chunk: Buffer, onFrame: (frame: Buffer) => void): void {
    let offset = 0;
    for (;;) {
      const newline = chunk.indexOf(0x0a, offset);
      if (newline < 0) break;
      const segment = chunk.subarray(offset, newline);
      const frameBytes = this.#remainder.length + segment.length + 1;
      if (frameBytes > this.maxFrameBytes) {
        this.#remainder = Buffer.alloc(0);
        throw new Error(`IPC frame exceeds ${this.maxFrameBytes} bytes`);
      }
      const frame = this.#remainder.length ? Buffer.concat([this.#remainder, segment]) : segment;
      this.#remainder = Buffer.alloc(0);
      onFrame(frame);
      offset = newline + 1;
    }
    const remainder = chunk.subarray(offset);
    if (this.#remainder.length + remainder.length >= this.maxFrameBytes) {
      this.#remainder = Buffer.alloc(0);
      throw new Error(`IPC frame exceeds ${this.maxFrameBytes} bytes`);
    }
    if (remainder.length) this.#remainder = this.#remainder.length ? Buffer.concat([this.#remainder, remainder]) : Buffer.from(remainder);
  }

  clear(): void { this.#remainder = Buffer.alloc(0); }
}
