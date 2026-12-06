import { workspaceWebSearch } from './webSearch.js';
import type { GatewayLogs } from './gatewayLogs.js';
import { chatRoute } from './provider.js';
import { prepareTurn, prepareOutput } from './profileRules.js';
import { Store } from './store.js';
import { generate, type AgentConfig } from './agent.js';
import { entryMemoryPrefix, entryMemoryPrompt, migrateEntryMemories, sereinToolConnection, type Diagnostic } from './memory.js';
import type { SimpleStreamOptions } from '@earendil-works/pi-ai';

import type { Projection } from './projection.js';
import { selectedLibraryTools, socialConnections, type SocialTarget, type ToolActivity } from './socialMcp.js';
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
    private logs?: GatewayLogs,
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
      let progressTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        const signal = controller.signal;
        let partial = '',
          published = 0;
        const clean = !this.projection || (await this.projection.flush());
        const { primary, profile } = this.store.runProfile(job.conversationId, this.config.systemPrompt);
        const prefs = profile.advanced;
        const route = chatRoute(this.store.workspace, this.config, prefs?.modelOverride, prefs?.providerId);
        const { modelId } = route;
        const { raw, turns } = this.store.modelHistory(job.input, prefs?.contextMessageLimit);
        const notices: string[] = [];
        const report: Diagnostic = (code) => {
          if (code === 'serein_entry_memories_unavailable') notices.push('条目记忆读取失败');
          if (code === 'serein_events_unavailable') notices.push('事件记忆召回失败');
          if (code === 'serein_materials_unavailable') notices.push('资料召回失败');
          this.report(code);
        };
        const mcpRows = this.store.workspace.value('mcpServers');
        const configured = this.config.memory;
        const librarySelection = configured.nativeTools && configured.entrySource
          ? selectedLibraryTools(mcpRows, profile.mcp, new URL('/serein/mcp', configured.entrySource.apiUrl).href)
          : undefined;
        const turnMemory = { ...configured, librarySelection, ownerDirect: this.store.isOwnerDirectRun(job.id),
          privateRecall: this.store.runAllowsPrivateRecall(job.id),
          privateRecallCurrent: () => this.store.runAllowsPrivateRecall(job.id),
          canWriteMemory: () => this.store.conversationMemoryEnabled(job.conversationId) };
        const [prepared, entryPrompt] = await Promise.all([
          prepareTurn(profile, modelId, turns),
          primary ? entryMemoryPrompt(turnMemory, signal, report) : Promise.resolve(''),
        ]);
        const recallEnabled = profile.memory?.inheritGlobal !== false || profile.memory.crossConversationRecallEnabled !== false;
        if (!recallEnabled) notices.push('已关闭跨会话召回');
        else if (!clean) notices.push('记忆同步中，本轮暂停召回');
        else if (!this.config.memory.apiUrl) notices.push('未配置 Serein 召回');
        else if (!this.config.memory.evidenceUrl) notices.push('未配置事件记忆召回');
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
        const memory = primary && clean && recallEnabled
          ? { ...turnMemory, ...activity, sourceCurrent: this.projection ? () => this.projection!.clean() : undefined }
          : {};
        const serein = sereinToolConnection(memory, () => this.store.isOwnerDirectRun(job.id));
        const connections = socialConnections(mcpRows, this.socialTargets, profile.mcp, serein);
        let spoken: string | undefined;
        let thinkingText = '';
        const publishProgress = () => {
          progressTimer = undefined;
          published = Date.now();
          this.store.progress(job, partial, thinkingText);
        };
        const scheduleProgress = () => {
          if (progressTimer) return;
          const remaining = 250 - (Date.now() - published);
          if (remaining <= 0) publishProgress();
          else progressTimer = setTimeout(() => {
            try { publishProgress(); }
            catch {
              this.report('worker_storage_failure');
              controller.abort();
            }
          }, remaining);
        };
        const config: AgentConfig = {
          ...route,
          webSearch: workspaceWebSearch(this.store.workspace),
          onToolReceipt: (receipt, started) => {
            const clearPartial = started && partial.length > 0;
            if (clearPartial) {
              partial = '';
              published = 0;
            }
            // Make the preceding thought available before a reader can see its tool.
            if (started && progressTimer) {
              clearTimeout(progressTimer);
              publishProgress();
            }
            this.store.toolProgress(job, receipt, clearPartial);
          },
          onThinking: (text) => {
            thinkingText = text;
            if (prefs?.streaming !== false) scheduleProgress();
          },
          log: this.logs && { store: this.logs, entries: entryPrompt.slice(entryMemoryPrefix.length), notices },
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
          report,
          this.onPayload,
          prefs?.streaming === false || prefs?.regexRules ? undefined : (delta) => {
            partial += delta;
            scheduleProgress();
          },
        );
        this.store.finish(job, { text: await prepareOutput(text, prefs?.regexRules), speech: spoken, thinkingText });
        if (spoken) this.speech?.wake();
      } catch {
        this.store.finish(job, { error: this.stopping ? 'run_interrupted' : 'generation_failed' });
      } finally {
        clearTimeout(timer);
        clearTimeout(progressTimer);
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
