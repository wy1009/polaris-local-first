import { expect, test } from 'vitest';
import { renderLogRequest } from './logRequest.js';

test('headings identify ordered messages and tools, keeping known and extra fields in each block', () => {
  const args = '{ "count": 2, "values": [false, null] }';
  const body = renderLogRequest({
    messages: [
      {role:'user', content:'first line\nsecond line <script>&', extra:'extra-value'},
      {role:'assistant', content:null, tool_calls:[{id:'call-X',type:'function',function:{name:'lookup',arguments:args}}]},
      {role:'tool', tool_call_id:'call-X', content:[{type:'text',text:'result'}]},
    ],
    tools:[{type:'function',function:{name:'lookup',parameters:{properties:{q:{type:'string'}}}}}],
    model:'my-model', extra_config:{limits:[0, '', [], {}]},
  });
  expect(body).toMatch(/消息 1<\/strong>.*?role<\/span> user<\/span><\/summary>/s);
  expect(body.indexOf('消息 2')).toBeLessThan(body.indexOf('消息 3'));
  for (const text of ['first line\nsecond line &lt;script&gt;&amp;', 'extra-value', 'my-model', 'function.name',
    'lookup','call-X','extra_config','parameters','properties','count','values','false','null','result',
    '空数组','空对象','空字符串','0</code>', '{ &quot;count&quot;: 2, &quot;values&quot;: [false, null] }'])
    expect(body).toContain(text);
  expect(body).not.toContain('<script>');
});

test('renders arbitrary root shapes, unknown keys, empty names and unparseable tool arguments', () => {
  expect(renderLogRequest(null)).toContain('null');
  expect(renderLogRequest([])).toContain('空数组');
  expect(renderLogRequest({})).toContain('空对象');
  const html = renderLogRequest(JSON.parse('{"__proto__":[{"":false}],"tools":"custom","messages":[],"arguments":"{bad"}'));
  for (const s of ['__proto__','空键名','false','custom','messages','{bad']) expect(html).toContain(s);
});
