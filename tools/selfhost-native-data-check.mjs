import assert from 'node:assert/strict';

// Exercise the same Zustand actions bound to the native screens. The two browser
// profiles share only the selfhost HTTP service, including after a page reload.
export async function nativeDataCheck(phone, mac) {
  async function stores(page) {
    await page.waitForFunction(() => !!sessionStorage.getItem('polaris.selfhost.device.v1'));
    await page.waitForFunction(
      () =>
        !document.querySelector('.menu-overlay') &&
        document.querySelector('.app-shell, .desktop-shell, .world-track, .chat-composer, .desktop-sidebar'),
      undefined,
      { timeout: 30000 },
    );
    await page.evaluate(async () => {
      const [c, p, h, s] = await Promise.all([
        import('/src/stores/collectionStore.ts'),
        import('/src/stores/personaStore.ts'),
        import('/src/stores/chatStore.ts'),
        import('/src/stores/spaceStore.ts'),
      ]);
      window.appData = {
        collection: c.useCollectionStore,
        persona: p.usePersonaStore,
        chat: h.useChatStore,
        space: s.useSpaceStore,
      };
    });
    await page
      .waitForFunction(
        () => window.appData?.persona.getState().personas.some((p) => p.id === 'test-collaborator'),
        undefined,
        { timeout: 30000 },
      )
      .catch(async (err) => {
        console.error(
          'Fixture persona IDs',
          await page.evaluate(() => window.appData?.persona.getState().personas.map((p) => p.id)),
        );
        throw err;
      });
  }
  await Promise.all([stores(phone), stores(mac)]);
  const ids = await phone.evaluate(() => {
    const { collection, chat, space, persona } = window.appData;
    const c = collection.getState();
    const project = c.createProject({ title: 'sync-project' });
    const card = c.createCard({ title: 'sync-card', code: 'one' });
    const file = c.createProjectFile({ projectId: project, filePath: 'fixture.txt', content: 'file one' });
    const doc = c.createWorkspaceReferenceDoc({
      projectId: project,
      title: 'sync-doc',
      content: 'original body',
    });
    const skin = space.getState().saveCurrentSkin('sync-skin').id;
    const group = chat.getState().createGroupConversation({
      title: 'sync-group',
      memberIds: persona
        .getState()
        .personas.map((p) => p.id)
        .slice(0, 2),
    });
    const body = chat.getState().getConversationWritable(group);
    chat
      .getState()
      .addMessage(body, {
        id: 'fixture-group-message',
        role: 'user',
        content: 'hello group',
        timestamp: Date.now(),
      });
    chat.getState().setConversationDraft(group, 'group draft');
    return { project, card, file, doc, skin, group };
  });
  assert.ok(Object.values(ids).every(Boolean));
  await mac
    .waitForFunction(
      (ids) => {
        const { collection, chat, space } = window.appData;
        const c = collection.getState();
        const group = chat.getState().conversations.find((g) => g.id === ids.group);
        return (
          group?.draft === 'group draft' &&
          group.messages[0]?.content === 'hello group' &&
          c.workspaceReferenceDocs.find((d) => d.id === ids.doc)?.content === 'original body' &&
          c.cards.find((o) => o.id === ids.card)?.code === 'one' &&
          c.roomProjects.some((o) => o.id === ids.project) &&
          c.projectFiles.some((o) => o.id === ids.file) &&
          space.getState().theme.savedSkins.some((s) => s.id === ids.skin)
        );
      },
      ids,
      { timeout: 35000 },
    )
    .catch(async (err) => {
      for (const page of [phone, mac])
        console.error(
          'Fixture projection',
          await page.evaluate((ids) => {
            const { collection, chat, space } = window.appData;
            const c = collection.getState();
            const g = chat.getState().conversations.find((g) => g.id === ids.group);
            return {
              doc: c.workspaceReferenceDocs.some((x) => x.id === ids.doc && x.content === 'original body'),
              card: c.cards.some((x) => x.id === ids.card),
              file: c.projectFiles.some((x) => x.id === ids.file),
              project: c.roomProjects.some((x) => x.id === ids.project),
              skin: space.getState().theme.savedSkins.some((x) => x.id === ids.skin),
              group: g && { count: g.messages.length, draft: g.draft },
            };
          }, ids),
        );
      throw err;
    });
  await mac.evaluate((ids) => {
    const { collection, chat } = window.appData;
    collection.getState().updateWorkspaceReferenceDoc(ids.doc, { content: 'revised body' });
    collection.getState().deleteCard(ids.card);
    chat.getState().renameConversation(ids.group, 'revised group');
  }, ids);
  await phone.waitForFunction((ids) => {
    const c = window.appData.collection.getState();
    return (
      c.workspaceReferenceDocs.find((d) => d.id === ids.doc)?.content === 'revised body' &&
      !c.cards.some((o) => o.id === ids.card) &&
      window.appData.chat.getState().conversations.find((g) => g.id === ids.group)?.title === 'revised group'
    );
  }, ids);
  await phone.reload();
  await stores(phone);
  await phone.waitForFunction(
    (id) => window.appData.chat.getState().conversations.some((g) => g.id === id && g.messages.length === 1),
    ids.group,
  );
  await phone.evaluate((ids) => {
    window.appData.chat.getState().deleteConversation(ids.group);
    window.appData.collection.getState().deleteProject(ids.project);
  }, ids);
  await mac.waitForFunction(
    (ids) =>
      !window.appData.chat.getState().conversations.some((g) => g.id === ids.group) &&
      !window.appData.collection.getState().roomProjects.some((p) => p.id === ids.project),
    ids,
  );
  const asset = await phone.evaluate(async () => {
    const { saveAsset } = await import('/src/infrastructure/assetStore.ts');
    return (
      await saveAsset({
        kind: 'image',
        name: 'library-fixture.png',
        mimeType: 'image/png',
        blob: new Blob(['asset-fixture'], { type: 'image/png' }),
        previewBlob: new Blob(['preview-fixture'], { type: 'image/png' }),
      })
    ).id;
  });
  await mac.waitForFunction(
    async () => {
      const { listAssetMeta, getAssetBlob, getAssetPreviewBlob } =
        await import('/src/infrastructure/assetStore.ts');
      const row = (await listAssetMeta()).find((x) => x.name === 'library-fixture.png');
      return (
        row &&
        (await (await getAssetBlob(row.id))?.text()) === 'asset-fixture' &&
        (await (await getAssetPreviewBlob(row.id))?.text()) === 'preview-fixture'
      );
    },
    undefined,
    { timeout: 30000 },
  );
  await phone.evaluate(async (id) => {
    const { deleteAsset } = await import('/src/infrastructure/assetStore.ts');
    await deleteAsset(id);
  }, asset);
  await mac.waitForFunction(async () => {
    const { listAssetMeta } = await import('/src/infrastructure/assetStore.ts');
    return !(await listAssetMeta()).some((x) => x.name === 'library-fixture.png');
  });
  const direct = await phone.evaluate(() =>
    window.appData.chat.getState().createConversation('test-collaborator'),
  );
  await phone.waitForFunction((id) => !!window.appData.chat.getState().getConversationWritable(id), direct);
  await phone.evaluate((id) => {
    const chat = window.appData.chat.getState();
    chat.addMessage(chat.getConversationWritable(id), {
      id: 'fixture-native-note',
      role: 'system',
      content: 'native note',
      timestamp: Date.now(),
    });
  }, direct);
  await mac.waitForFunction(
    (id) =>
      window.appData.chat
        .getState()
        .conversations.find((g) => g.id === id)
        ?.messages.some((m) => m.role === 'system' && m.content === 'native note'),
    direct,
  );
  await mac.evaluate((id) => {
    const chat = window.appData.chat.getState();
    const msg = chat.conversations.find((g) => g.id === id).messages[0];
    chat.updateMessage(chat.getConversationWritable(id), msg.id, { content: 'revised note' });
  }, direct);
  await phone.waitForFunction(
    (id) =>
      window.appData.chat.getState().conversations.find((g) => g.id === id)?.messages[0]?.content ===
      'revised note',
    direct,
  );
  await phone.evaluate((id) => window.appData.chat.getState().deleteConversation(id), direct);
  await mac.waitForFunction(
    (id) => !window.appData.chat.getState().conversations.some((g) => g.id === id),
    direct,
  );
  console.log(
    'PASS native stores in two isolated clients: project, card, file, document body, saved skin, group message, draft, rename, deletion, reload, original asset and preview, and editable direct notes',
  );
}
