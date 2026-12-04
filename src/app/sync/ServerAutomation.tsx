import { AutomationRulesPanel } from '../../ui/shell/menu/AutomationRulesPanel';
import type { Conversation, Persona, PolarisTriggerRule } from '../../types/domain';
import { useServerChat } from './session';

export function ServerAutomation({
  persona,
  conversations,
}: {
  persona: Persona;
  conversations: Conversation[];
}) {
  const service = useServerChat();
  const profile = service?.profile;
  if (!service || !profile) return null;
  const rules = profile.config?.rules ?? [];
  const display: PolarisTriggerRule[] = rules.map((rule) => ({
    ...rule,
    action: { prompt: rule.prompt },
    source: 'schedule',
    webhookSecret: '',
    target: {
      collaboratorId: persona.id,
      conversationId: rule.conversationId,
      conversationMode: rule.conversationId ? 'fixed' : 'follow-latest',
    },
    updatedAt: rule.createdAt,
    lastRunAt: null,
    nextRunAt: null,
    lastError: null,
  }));
  return (
    <AutomationRulesPanel
      personas={[persona]}
      conversations={conversations}
      lockedCollaboratorId={persona.id}
      triggerRules={display}
      showRunTimes={false}
      rulesNote="已启用的规则由服务端按创建时的时区执行。"
      onCreateTriggerRule={(seed) => {
        const id = crypto.randomUUID();
        profile.edit({
          rules: [
            ...rules,
            {
              id,
              name: seed.name?.trim() || '主动消息',
              enabled: true,
              schedule: seed.schedule,
              timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
              conversationId: seed.conversationId ?? null,
              prompt: seed.prompt,
              createdAt: Date.now(),
            },
          ],
        });
        return id;
      }}
      onUpdateTriggerRule={(id, patch) =>
        profile.edit({
          rules: rules.map((r) =>
            r.id !== id
              ? r
              : {
                  ...r,
                  name: patch.name ?? r.name,
                  enabled: patch.enabled ?? r.enabled,
                  schedule: patch.schedule ?? r.schedule,
                  conversationId: patch.target ? patch.target.conversationId : r.conversationId,
                  prompt: patch.action?.prompt ?? r.prompt,
                },
          ),
        })
      }
      onDeleteTriggerRule={(id) => {
        if (confirm('删除这条服务端规则？')) profile.edit({ rules: rules.filter((r) => r.id !== id) });
      }}
      onTestTriggerRule={(id) => {
        void (async () => {
          await service.refresh();
          if (profile.pending) throw Error('请先完成规则同步');
          await service.connection.request('/v1/collaborator/rules/' + encodeURIComponent(id) + '/test', {
            method: 'POST',
          });
        })().catch((e) => alert(String(e)));
      }}
    />
  );
}
