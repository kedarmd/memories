/** Invalidates async view work when project scope or a same-scope request changes. */
export class RequestGate {
  #projectId = '';
  #epoch = 0;
  #requests = new Map<string, number>();

  constructor(projectId = '') { this.#projectId = projectId; }

  get projectId(): string { return this.#projectId; }

  selectProject(projectId: string): void {
    this.#projectId = projectId;
    this.#epoch += 1;
    this.#requests.clear();
  }

  cancel(channel: string): void {
    this.#requests.set(channel, (this.#requests.get(channel) ?? 0) + 1);
  }

  begin(channel: string): () => boolean {
    this.cancel(channel);
    const epoch = this.#epoch;
    const request = this.#requests.get(channel);
    return () => epoch === this.#epoch && request === this.#requests.get(channel);
  }
}
