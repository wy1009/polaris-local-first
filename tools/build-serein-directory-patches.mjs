import ts from 'typescript';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const dir = mkdtempSync(join(tmpdir(), 'serein-diff-'));
function git(...args) { return execFileSync('git', args, { encoding: 'utf8' }); }
for (const [name, base, head] of [['scope','f02404c^','f02404c'],['serein','96a0f2b^','6e64a47']]) {
  const paths = git('diff','--name-only',base,head,'--','server/selfhost','shared/protocol').trim().split('\n');
  let output = '';
  for (const src of paths) {
    if (src.endsWith('.test.ts')) continue;
    const js = src.endsWith('.ts');
    const path = js ? 'server-dist/' + src.replace(/\.ts$/, '.js') : src;
    const before = spawnSync('git',['show',base+':'+src],{encoding:'utf8'});
    const exists = before.status === 0;
    const compile = text => js ? ts.transpileModule(text,{fileName:src,compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText : text;
    const newText = compile(git('show',head+':'+src));
    if (js && git('diff',head,'6e64a47','--',src)==='' && readFileSync(path,'utf8')!==newText) throw Error('compiler output mismatch: '+src);
    writeFileSync(join(dir,'base'),exists ? compile(before.stdout) : '');
    writeFileSync(join(dir,'head'),newText);
    const diff = spawnSync('diff',['-U2','--label',exists ? 'a/'+path : '/dev/null','--label','b/'+path,join(dir,'base'),join(dir,'head')],{encoding:'utf8'});
    if (diff.status > 1) throw Error('diff failed');
    output += diff.stdout;
  }
  writeFileSync(name+'.patch',output);
}
