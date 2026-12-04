import { openBackupImportArchive } from '../../infrastructure/backupImportArchive';
import {
  mapAppearanceAssets,
  runtimeKeys,
  spaceKeys,
  type SettingsValues,
} from '../../../shared/protocol/workspace';
import { upload } from './files';
import type { SyncController } from './controller';

export async function readBackupSettings(file: File, service: SyncController): Promise<SettingsValues> {
  const zip = await openBackupImportArchive(file);
  try {
    function entry(name: string) {
      const item = zip.file(name);
      if (!item) throw Error('备份缺少文件 ' + name);
      return item;
    }
    const read = async (name: string) => JSON.parse(await entry(name).async('string'));
    const manifest = await read('manifest.json');
    if (manifest.format !== 'polaris-export' || manifest.version !== 1)
      throw Error('请选择北极星客户端完整备份 ZIP。');
    const values: SettingsValues = {};
    const assets = new Map<string, string>();
    const runtime = await read(manifest.stores.runtime);
    for (const key of runtimeKeys) if (runtime[key] !== undefined) values[key] = runtime[key];
    if (manifest.stores.space) {
      const space = await read(manifest.stores.space);
      for (const key of spaceKeys)
        if (space[key] !== undefined) {
          values[key] = mapAppearanceAssets(space[key], (id) => {
            assets.set(id, '');
            return id;
          });
        }
      if (assets.size) {
        const index: { id: string; filePath: string; name: string; mimeType: string }[] = await read(
          manifest.assets.index,
        );
        for (const id of assets.keys()) {
          const row = index.find((item) => item.id === id);
          if (!row) throw Error('备份缺少设置引用的背景图或字体。');
          const bytes = await entry(row.filePath).async('arraybuffer');
          const ref = await upload(
            service.connection,
            new File([bytes], row.name, { type: row.mimeType }),
            crypto.randomUUID(),
            () => {},
          );
          assets.set(id, 'server-asset:' + ref);
        }
        for (const key of spaceKeys)
          if (values[key] !== undefined)
            values[key] = mapAppearanceAssets(values[key], (id) => assets.get(id)!);
      }
    }
    return values;
  } finally {
    await zip.close();
  }
}
