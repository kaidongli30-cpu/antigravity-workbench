import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { marked } from 'marked';
import { Store } from '../lib/store.mjs';
import { serveMessageFile } from '../lib/message-file.mjs';

const navigation = {'sec-fetch-mode':'navigate', 'sec-fetch-dest':'document', 'sec-fetch-user':'?1', 'sec-fetch-site':'same-origin'};

test('open only local files explicitly linked by the selected assistant message', async t=>{
  const root = await mkdtemp(path.join(os.tmpdir(),'message-file-'));
  const project = path.join(root,'project'), other = path.join(root,'other');
  await mkdir(project);
  await mkdir(other);
  const store = new Store(path.join(root,'data'));
  const thread = store.newThread(store.addRepo(project)), second = store.newThread();
  const server = http.createServer((req,res)=>serveMessageFile(req,res,new URL(req.url,'http://localhost').searchParams,store,row=>store.workspace(row)));
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async ()=>{
    await new Promise(resolve=>{ server.close(resolve); server.closeAllConnections(); });
    store.close();
    await rm(root,{recursive:true,force:true});
  });
  const base = 'http://127.0.0.1:'+server.address().port;
  function save(id, text, type='text', threadId=thread) {
    store.saveMessage(threadId,{id,type,text});
  }
  function get(message,href,id=thread,headers=navigation) {
    return new Promise((resolve,reject)=>{
      http.get(base+'/?'+new URLSearchParams({id,message,href}),{headers},res=>{
        const chunks = [];
        res.on('data',chunk=>chunks.push(chunk));
        res.on('end',()=>resolve({status:res.statusCode, headers:new Headers(res.headers), text:()=>Buffer.concat(chunks).toString()}));
        res.on('error',reject);
      }).on('error',reject);
    });
  }
  await t.test('matches the exact front-end Marked link token, then decodes the file path once', async ()=>{
    const filename = '中文 空格+a&b (2) 100% #.txt';
    await writeFile(path.join(project,filename),'hello');
    const encoded = encodeURIComponent(filename);
    const literal = filename.replace('#','%23');
    save('body','> **[下载][ref]**\n\n[ref]: <'+encoded+'> "下载"\n\n[原文](<'+literal+'>)');
    const hrefs = [];
    marked.parse(store.messages(thread)[0].text,{async:false,gfm:true,breaks:true,walkTokens(token){
      if(token.type==='link') hrefs.push(token.href);
    }});
    assert.deepEqual(hrefs,[encoded,literal]);
    for (const href of hrefs) {
      const res = await get('body',href);
      assert.equal(res.status,200);
      assert.equal(await res.text(),'hello');
      assert.match(res.headers.get('content-type'),/^text\/plain/);
      assert.ok(res.headers.get('content-disposition').includes("filename*=UTF-8''"));
    }
    assert.equal((await get('body',filename)).status,404);
    await writeFile(path.join(project,'%20.txt'),'once');
    save('once','[a](%2520.txt#read)');
    assert.equal(await (await get('once','%2520.txt#read')).text(),'once');
  });
  await t.test('cross-workspace PDF from thoughts, absolute drive variants, and relative parent', async ()=>{
    const pdf = path.join(other,'计划 1.pdf');
    await writeFile(pdf,'%PDF-fixture');
    const hrefs = [pathToFileURL(pdf).href, '../other/计划%201.pdf'];
    if(process.platform==='win32') hrefs.push(pdf,'/'+pdf.replaceAll('\\','/'));
    for (const [i,href] of hrefs.entries()) {
      save('pdf'+i,'[报告](<'+href+'>)','thought');
      const res = await get('pdf'+i,href);
      assert.equal(res.status,200);
      assert.equal(res.headers.get('content-type'),'application/pdf');
      assert.match(res.headers.get('content-disposition'),/^inline;/);
      assert.doesNotMatch(res.headers.get('content-security-policy'),/sandbox/);
      assert.equal(await res.text(),'%PDF-fixture');
    }
  });
  await t.test('thread and message ownership, message type, visible link syntax', async ()=>{
    const href = 'allowed.txt';
    await writeFile(path.join(project,href),'linked');
    save('yes','[a]('+href+')');
    assert.equal((await get('yes',href,second)).status,404);
    assert.equal((await get('absent',href)).status,404);
    for (const type of ['tool','user','system']) {
      save(type,'[a]('+href+')',type);
      assert.equal((await get(type,href)).status,404);
    }
    for (const [i,src] of ['![a](allowed.txt)','<a href="allowed.txt">a</a>','~~~md\n[a](allowed.txt)\n~~~',' allowed.txt','[unused]: allowed.txt'].entries()) {
      save('unlinked'+i,src);
      assert.equal((await get('unlinked'+i,href)).status,404);
    }
    save('yes','链接已移除');
    assert.equal((await get('yes',href)).status,404);
  });
  await t.test('requires a user-activated top-level browser navigation', async ()=>{
    save('nav','[a](allowed.txt)');
    for (const replace of [{'sec-fetch-mode':'cors','sec-fetch-dest':'empty'},{'sec-fetch-dest':'image'},{'sec-fetch-dest':'iframe'},{'sec-fetch-dest':'object'},{'sec-fetch-user':''},{'sec-fetch-site':'cross-site'},{'sec-fetch-site':'same-site'}]) {
      assert.equal((await get('nav','allowed.txt',thread,{...navigation,...replace})).status,403);
    }
    assert.equal((await get('nav','allowed.txt',thread,{})).status,403);
    assert.equal((await get('nav','allowed.txt',thread,{...navigation,'sec-fetch-site':'none'})).status,200);
  });
  await t.test('rejects network addresses, device names, alternate data streams and malformed paths', async ()=>{
    const paths = ['file://localhost/C:/report.pdf','file:////server/share','https://example.invalid/file',
      '//server/share','%5C%5Cserver/share','%5C%5C%3F%5CC%3A%5Cdir','C:relative','file:///C:/foo%3Abar',
      'data%3Atext','NUL.txt','dir/COM%C2%B9.txt','CONIN%24','file.txt%3Adata','%00file','file%FF','dir./file'];
    for (const [i,href] of paths.entries()) {
      save('bad'+i,'[a](<'+href+'>)');
      const res = await get('bad'+i,href);
      assert.equal(res.status,400,href);
      assert.match(await res.text(),/本地普通文件/);
    }
    await mkdir(path.join(project,'folder'));
    save('dir','[a](folder)');
    assert.equal((await get('dir','folder')).status,403);
    save('missing','[a](disappeared.txt)');
    assert.equal((await get('missing','disappeared.txt')).status,404);
    const junction = path.join(project,'redirect');
    await symlink(other,junction,process.platform==='win32'?'junction':'dir');
    try {
      save('jump','[a](redirect/计划%201.pdf)');
      assert.equal((await get('jump','redirect/计划%201.pdf')).status,403);
    } finally { await rm(junction,{force:true}); }
  });
  await t.test('renders raster images and sends active or unknown formats as attachments', async ()=>{
    for (const [filename,type,inline] of [['test.png','image/png',true],['test.svg','application/octet-stream',false],['test.html','application/octet-stream',false],['test.bin','application/octet-stream',false]]) {
      await writeFile(path.join(project,filename),'test content');
      save(filename,'[a]('+filename+')');
      const res = await get(filename,filename);
      assert.equal(res.status,200);
      assert.equal(res.headers.get('content-type'),type);
      assert.ok(res.headers.get('content-disposition').startsWith(inline?'inline;':'attachment;'));
      assert.equal(res.headers.get('x-content-type-options'),'nosniff');
      assert.equal(await res.text(),'test content');
    }
  });
});
