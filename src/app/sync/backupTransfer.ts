import type { Connection } from './transport';

export async function serverBackupFile(
  connection: Connection,
  password = '',
  includeCredentials = false,
  admin = '',
) {
  const job = await (
    await connection.request('/v1/backups', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(includeCredentials && { 'X-Polaris-Admin': admin }),
      },
      body: JSON.stringify({ password: password || undefined, includeCredentials }),
    })
  ).json();
  for (;;) {
    const status = await (await connection.request('/v1/backups/' + job.id)).json();
    if (status.status === 'failed') throw Error(status.error || '备份失败');
    if (status.status === 'ready') break;
    await new Promise((resolve) => setTimeout(resolve, 1200));
  }
  return {
    response: await connection.request('/v1/backups/' + job.id + '/file'),
    fileName: 'polaris-export-server-' + job.id + (password ? '.pbackup' : '.zip'),
  };
}
