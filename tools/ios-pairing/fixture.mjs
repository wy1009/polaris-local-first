import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { Store } from '../../server-dist/server/selfhost/store.js';
import { createApi } from '../../server-dist/server/selfhost/http.js';

const store = new Store(':memory:');
const base = { epoch: store.epoch, conversationId: 'fixture' };
const room = store.command({
  ...base,
  opId: 'create',
  type: 'conversation.create',
  payload: { title: 'Mobile fixture room' },
});
store.command({
  ...base,
  opId: 'send',
  branchId: room.branchId,
  expectedHead: null,
  type: 'message.send',
  payload: { text: 'Mobile fixture question', messageId: 'input' },
});
store.finish(store.claim(), { text: 'Confirmed on the server' });
const api = createApi(store, randomBytes(32).toString('hex'), () => {}, {
  origins: ['http://localhost', 'capacitor://localhost'],
});
await api.listen({ host: '127.0.0.1', port: 47891 });
writeFileSync(process.argv[2], 'let fixtureCode = "' + store.pairCode().code + '"\n');
