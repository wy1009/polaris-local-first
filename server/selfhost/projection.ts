import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolve } from 'node:path';
import type { Store } from './store.js';
const exec = promisify(execFile);
export class Projection {
  private active?: Promise<boolean>;
  constructor(
    private store: Store,
    private root: string,
    private config: string,
    private python: string,
  ) {}
  clean() {
    return !this.store.db.prepare('SELECT 1 FROM memory_dirty LIMIT 1').get();
  }
  async flush(): Promise<boolean> {
    if (this.clean()) return true;
    if (!this.active)
      this.active = exec(
        this.python,
        [resolve('server/selfhost/ops/memory_sync.py'), this.root, this.config],
        {
          timeout: 180000,
          maxBuffer: 65536,
          env: {
            PATH: process.env.PATH,
            POLARIS_SEREIN_DATABASE: process.env.POLARIS_SEREIN_DATABASE,
            PYTHONPATH: process.env.POLARIS_SEREIN_MODULES,
            PYTHONDONTWRITEBYTECODE: '1',
          },
        },
      )
        .then(
          () => this.clean(),
          () => false,
        )
        .finally(() => {
          this.active = undefined;
        });
    return this.active;
  }
}
