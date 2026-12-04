// File pickers, paste and drop can finish after the same composer's send gesture.
const pending = new Set<Promise<boolean>>();

export async function prepareComposerFiles(prepare: () => Promise<boolean>) {
  const work = prepare();
  pending.add(work);
  try {
    await work;
  } finally {
    pending.delete(work);
  }
}

export async function waitForComposerFiles() {
  return (await Promise.all(pending)).every(Boolean);
}
