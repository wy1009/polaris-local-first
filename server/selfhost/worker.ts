import { chatRoute } from './provider.js';
import { prepareTurn, prepareOutput } from './profileRules.js';
import { Store } from './store.js';
import { generate, type AgentConfig } from './agent.js';
import { entryMemoryPrompt, migrateEntryMemories, type Diagnostic } from './memory.js';
import type { SimpleStreamOptions } from '@earendil-works/pi-ai';

import type { Projection } from './projection.js';
import { socialConnections, type SocialTarget, type ToolActivity } from './socialMcp.js';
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
    private speech?: { wake(): void; available(): boolean },
    private socialTargets: SocialTarget[] = [],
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
    await migrateEntryMemories(this.store.db, this.config.memory, this.report);
    while (!this.stopping) {
      const job = this.store.claim();
      if (!job) {
        if (this.projection && !(await this.projection.flush())) this.report('memory_projection_pending');
        return;
      }
      const controller = new AbortController();
      this.active = { id: job.id, controller };
      let deadline = Date.now() + 120_000;
      let timer = setTimeout(() => controller.abort(), 120_000);
      try {
        const signal = controller.signal;
        let partial = '',
          published = 0;
        const clean = !this.projection || (await this.projection.flush());
        const profile = this.store.collaborator(this.config.systemPrompt).config;
        const prefs = profile.advanced;
        const route = chatRoute(this.store.workspace, this.config, prefs?.modelOverride, prefs?.providerId);
        const { modelId } = route;
        const raw = this.store.modelHistory(job.input);
        const [prepared, entryPrompt] = await Promise.all([
          prepareTurn(profile, modelId, raw),
          entryMemoryPrompt(this.config.memory, signal, this.report),
        ]);
        const recallEnabled = profile.memory?.inheritGlobal !== false || profile.memory.crossConversationRecallEnabled !== false;
        const activity: ToolActivity = {
          // External calls have their own workspace timeout. Keep the remaining
          // generation budget for the model to interpret the result afterwards.
          waitForTool: async (call) => {
            const remaining = Math.max(1, deadline - Date.now());
            clearTimeout(timer);
            const heartbeat = setInterval(() => {
              try {
                const lease = this.store.db.prepare("UPDATE runs SET leaseUntil=? WHERE id=? AND status='running'")
                  .run(Date.now() + 180_000, job.id);
                if (!lease.changes) controller.abort();
              } catch {
                controller.abort();
              }
            }, 30_000);
            try {
              return await call();
            } finally {
              clearInterval(heartbeat);
              deadline = Date.now() + remaining;
              timer = setTimeout(() => controller.abort(), remaining);
            }
          },
          intent: (callId, name) => {
            if (this.store.run(job.id).status !== 'running') throw new Error('run_cancelled');
            this.store.db.prepare("INSERT INTO run_tools VALUES (?,?,?,'started')").run(job.id, callId, name);
          },
          outcome: (callId, status) => {
            this.store.db.prepare('UPDATE run_tools SET status=? WHERE id=? AND callId=?').run(status, job.id, callId);
          },
        };
        const memory = clean && recallEnabled
          ? { ...this.config.memory, ...activity, sourceCurrent: this.projection ? () => this.projection!.clean() : undefined }
          : {};
        const connections = socialConnections(this.store.workspace.value('mcpServers'), this.socialTargets, profile.mcp);
        let spoken: string | undefined;
        const config = {
          ...route,
          modelId, preferences: prefs, memoryTurns: raw,
          systemPrompt: [prepared.prompt, entryPrompt].filter(Boolean).join('\n\n'),
          memory,
          social: connections.length ? { connections, activity, timeoutSeconds: this.store.workspace.value('mcpToolTimeoutSeconds') } : undefined,
          requestSpeech: this.speech?.available()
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
          prepared.turns,
          signal,
          this.report,
          this.onPayload,
          prefs?.streaming === false || prefs?.regexRules ? undefined : (delta) => {
            partial += delta;
            if (Date.now() - published >= 250) {
              this.store.progress(job, partial);
              published = Date.now();
            }
          },
        );
        this.store.finish(job, { text: await prepareOutput(text, prefs?.regexRules), speech: spoken });
        if (spoken) this.speech?.wake();
      } catch {
        this.store.finish(job, { error: this.stopping ? 'run_interrupted' : 'generation_failed' });
      } finally {
        clearTimeout(timer);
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
