import { Store } from './store.js';
import { generate, type AgentConfig } from './agent.js';
import type { Diagnostic } from './memory.js';
import type { SimpleStreamOptions } from '@earendil-works/pi-ai';

import type { Projection } from './projection.js';
export class Worker {
  private pending?: Promise<void>;
  private stopping = false;
  private active?: { id: string; controller: AbortController };
  constructor(
    private store: Store,
    private config: AgentConfig,
    private report: Diagnostic,
    private onPayload?: SimpleStreamOptions['onPayload'],
    private projection?: Projection,
    private speech?: { wake(): void },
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
      if (!job) {
        if (this.projection && !(await this.projection.flush())) this.report('memory_projection_pending');
        return;
      }
      const controller = new AbortController();
      this.active = { id: job.id, controller };
      try {
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(120_000)]);
        let partial = '',
          published = 0;
        const clean = !this.projection || (await this.projection.flush());
        const persona = this.store.db.prepare("SELECT value FROM settings WHERE name='persona'").get()?.value;
        const memory = clean
          ? {
              ...this.config.memory,
              sourceCurrent: this.projection ? () => this.projection!.clean() : undefined,
              intent: (callId: string, name: string) => {
                if (this.store.run(job.id).status !== 'running') throw new Error('run_cancelled');
                this.store.db
                  .prepare("INSERT INTO run_tools VALUES (?,?,?,'started')")
                  .run(job.id, callId, name);
              },
              outcome: (callId: string, status: string) => {
                this.store.db
                  .prepare('UPDATE run_tools SET status=? WHERE id=? AND callId=?')
                  .run(status, job.id, callId);
              },
            }
          : {};
        let spoken: string | undefined;
        const config = {
          ...this.config,
          systemPrompt: typeof persona === 'string' ? persona : this.config.systemPrompt,
          memory,
          requestSpeech: this.speech
            ? (text: string) => {
                if (spoken && spoken !== text) throw Error('speech_already_requested');
                spoken = text;
              }
            : undefined,
        };
        if (!clean) this.report('memory_pending_reads_suspended');
        const text = await generate(
          config,
          job.conversationId,
          this.store.modelHistory(job.input),
          signal,
          this.report,
          this.onPayload,
          (delta) => {
            partial += delta;
            if (Date.now() - published >= 250) {
              this.store.progress(job, partial);
              published = Date.now();
            }
          },
        );
        this.store.finish(job, { text, speech: spoken });
        if (spoken) this.speech?.wake();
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
