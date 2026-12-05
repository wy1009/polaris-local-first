import { useServerChat } from './session';

export function ProfileSyncStatus() {
  const service = useServerChat();
  const editor = service?.profile;
  if (!service || !editor) return null;
  return (
    <div className="ps-footnote" role="status">
      {editor.problem || (editor.pending ? '正在同步协作者设置…' : '协作者设置已与服务端同步')}
      {editor.migrationProblem && <p>{editor.migrationProblem}</p>}
      {editor.conflict && (
        <>
          <button
            type="button"
            onClick={() => void service.resolveProfile(false).catch((e) => alert(String(e)))}
          >
            使用服务端版本
          </button>
          <button
            type="button"
            onClick={() => void service.resolveProfile(true).catch((e) => alert(String(e)))}
          >
            重新提交本机修改
          </button>
        </>
      )}
    </div>
  );
}
