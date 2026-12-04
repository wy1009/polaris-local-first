import { Store } from './store.js';
import { generate, type AgentConfig } from './agent.js';
import type { Diagnostic } from './memory.js';
import type { SimpleStreamOptions } from '@earendil-works/pi-ai';

export class Worker {
  private pending?: Promise<void>;
  private stopping = false;
  private active?: { id: string; controller: AbortController };
  constructor(
    private store: Store,
    private config: AgentConfig,
    private report: Diagnostic,
    private onPayload?: SimpleStreamOptions['onPayload'],
  ) {}
  wake() {
    if (this.active && this.store.run(this.active.id).status === 'cancelled') this.active.controller.abort();
    if (!this.stopping && !this.pending) {
      this.pending = Promise.resolve()
        .then(() => this.drain())
        .catch(() => this.report('worker_storage_failure'))
        .finally(() => {
          this.pending = undefined;
        });
    }
  }
  private async drain() {
    while (!this.stopping) {
      const job = this.store.claim();
      if (!job) return;
      const controller = new AbortController();
      this.active = { id: job.id, controller };
      try {
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(120_000)]);
        const text = await generate(
          this.config,
          job.conversationId,
          this.store.history(job.input),
          signal,
          this.report,
          this.onPayload,
        );
        this.store.finish(job, { text });
      } catch {
        this.store.finish(job, { error: this.stopping ? 'run_interrupted' : 'generation_failed' });
      } finally {
        this.active = undefined;
      }
    }
  }
  async close() {
    this.stopping = true;
    this.active?.controller.abort();
    await this.pending;
  }
}
