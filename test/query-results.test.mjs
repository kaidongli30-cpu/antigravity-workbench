import test from 'node:test';
import assert from 'node:assert/strict';
import {clearQueries, showQuery} from '../public/query-results.js';

// A small, connected DOM tree for exercising selection and request races
// without starting a browser, workbench server, or agy process.
function canvas(t) {
  const old = globalThis.document;
  class Node {
    constructor(tag) {
      this.tag = tag; this.children = []; this.dataset = {}; this.attributes = {};
      this.textContent = ''; this.parentElement = null;
    }
    append(...nodes) { for (const node of nodes) { node.parentElement = this; this.children.push(node); } }
    replaceChildren(...nodes) { for (const node of [...this.children]) node.remove(); this.append(...nodes); }
    remove() {
      if (this.contains(doc.activeElement)) doc.activeElement = doc.body;
      if (this.parentElement) this.parentElement.children.splice(this.parentElement.children.indexOf(this),1);
      this.parentElement = null;
    }
    after(node) {
      node.parentElement = this.parentElement;
      this.parentElement.children.splice(this.parentElement.children.indexOf(this)+1,0,node);
    }
    get childElementCount() { return this.children.length; }
    get isConnected() { return doc.body.contains(this); }
    setAttribute(name,value) { this.attributes[name] = value; }
    contains(node) { return node === this || this.children.some(child => child.contains(node)); }
    find(match) { return match(this) ? this : this.children.map(n => n.find(match)).find(Boolean); }
    text() { return [this.textContent,...this.children.map(n => n.text())].join(' '); }
    focus() { doc.activeElement = this; }
    scrollIntoView() { /* Layout is outside this fixture. */ }
  }
  const doc = {body:new Node('body'), createElement:tag => new Node(tag),
    getElementById:id => doc.body.find(n => n.id === id)};
  globalThis.document = doc;
  t.after(() => { if (old === undefined) delete globalThis.document; else globalThis.document = old; });
  const put = (tag,id,parent) => {
    const n = new Node(tag); n.id = id; parent.append(n); return n;
  };
  const conversation = put('main','conversation',doc.body);
  const messages = put('div','messages',conversation);
  const original = put('article','message-before-query',messages);
  original.textContent = '原来的消息';
  const host = put('div','query-results',conversation);
  const prompt = put('textarea','prompt',doc.body);
  prompt.value = '留在输入框里的草稿';
  prompt.focus();
  const selected = {repoId:'repo',threadId:'thread',thread:{id:'thread',busy:true,native:true,commands:[]}};
  const requests = [], opened = [];
  const ctx = {get:() => selected,features:[],openFeature:name => opened.push(name),api(route,...body) {
    const pending = Promise.withResolvers();
    requests.push({route,body,...pending});
    return pending.promise;
  }};
  const control = (label,card = host.children.at(-1)) => card.find(n => n.tag === 'button' && n.textContent === label);
  return {doc, host, ctx, selected, requests, opened, control, prompt, messages, original};
}
const quota = (account,remaining) => ({account,checkedAt:'2030-03-01T00:00:00Z',notes:[],
  groups:[{name:'GEMINI MODELS',models:'Gemini',limits:[{label:'Weekly Limit Remaining',remaining}]}]});

test('help uses the supplied catalog and current session evidence; opening a feature requires a click', async t => {
  const {ctx,host,selected,opened,requests,messages,original,doc,prompt} = canvas(t);
  ctx.features = [
    {name:'usage',label:'账号用量'}, {name:'listed',label:'当前命令',optional:true},
    {name:'optional',label:'文档命令',optional:true}, {name:'native',label:'原生命令'},
  ];
  selected.thread.commands = [{name:'/listed'}];
  assert.equal(await showQuery(ctx,{name:'unrelated'}),false);
  assert.equal(host.childElementCount,0);
  assert.equal(await showQuery(ctx,{name:'help'}),true);
  assert.deepEqual(opened,[]);
  assert.deepEqual(requests,[]);
  const listOf = name => host.find(n => n.tag === 'button' && n.textContent.startsWith('/'+name)).parentElement;
  const heading = list => list.parentElement.children[list.parentElement.children.indexOf(list)-1].textContent;
  assert.match(heading(listOf('usage')),/只读查询/);
  assert.match(heading(listOf('listed')),/当前对话.*已列出/);
  assert.match(heading(listOf('optional')),/需确认/);
  assert.match(heading(listOf('native')),/当前对话未确认/);
  await listOf('optional').children[0].onclick();
  assert.deepEqual(opened,['optional']);
  await showQuery(ctx,'/help','quota');
  assert.match(host.children[1].text(),/\/quota/);
  assert.doesNotMatch(host.children[1].text(),/\/listed/);
  assert.deepEqual(messages.children,[original]);
  assert.equal(doc.activeElement,prompt);
  assert.equal(prompt.value,'留在输入框里的草稿');
});

test('quota reads accountUsage only, distinguishes zero from absent limits, and refreshes the same card',async t => {
  const {ctx,host,requests,control,doc,selected,messages,original,prompt} = canvas(t);
  Object.assign(selected,{repoId:null,threadId:'',thread:null});
  const first = showQuery(ctx,{name:'/QUOTA'});
  const card = host.children[0], refresh = control('刷新');
  requests[0].resolve(quota('账号甲','0.00%'));
  await first;
  assert.match(card.text(),/0\.00%/);
  assert.match(card.text(),/五小时剩余.*本次未列出/);
  assert.deepEqual(requests.map(r => [r.route,r.body]),[['accountUsage',[{}]]]);
  refresh.focus();
  const slower = refresh.onclick(), newer = refresh.onclick();
  requests[2].resolve(quota('最新配额',undefined));
  await newer;
  requests[1].reject(Error('旧请求失败'));
  await slower;
  assert.equal(host.children[0],card);
  assert.equal(control('刷新'),refresh);
  assert.equal(doc.activeElement,refresh);
  assert.match(card.text(),/最新配额.*未返回百分比/);
  assert.doesNotMatch(card.text(),/账号甲|旧请求失败|0\.00%/);
  const failed = refresh.onclick();
  requests[3].reject(Error('配额接口离线'));
  await failed;
  assert.match(card.text(),/配额接口离线/);
  assert.doesNotMatch(card.text(),/%/);
  control('关闭结果').onclick();
  assert.equal(host.childElementCount,0);
  assert.equal(doc.activeElement,prompt);
  assert.deepEqual(messages.children,[original]);
});

test('context reads only the selected thread snapshot, refreshes it by id and never substitutes last-turn tokens',async t => {
  const {ctx,selected,host,requests,control} = canvas(t);
  selected.thread.details = {context:{used:0,size:4096},usage:{totalTokens:917}};
  await showQuery(ctx,{name:'context'});
  assert.match(host.text(),/已用 0 词元.*容量 4,096 词元.*0%/);
  assert.deepEqual(requests,[]);
  const refresh = control('刷新').onclick();
  assert.equal(requests[0].route,'thread?id=thread');
  assert.deepEqual(requests[0].body,[]);
  requests[0].resolve({id:'thread',details:{context:{used:5},usage:{totalTokens:333}}});
  await refresh;
  assert.match(host.text(),/已用 5 词元.*容量 agy 未报告/);
  assert.doesNotMatch(host.text(),/%|333|917/);
  selected.thread = {id:'old-thread',details:{context:{used:999,size:1000}}};
  const loading = showQuery(ctx,'/context');
  requests[1].resolve({id:'wrong-thread',details:{context:{used:888,size:1000}}});
  await loading;
  assert.match(host.text(),/未取得所选对话/);
  assert.doesNotMatch(host.text(),/888|999/);
  clearQueries();
  selected.thread = {id:'thread',details:{usage:{totalTokens:12}}};
  await showQuery(ctx,'context');
  assert.match(host.text(),/尚未上报/);
  selected.threadId = '';
  await showQuery(ctx,'context');
  assert.match(host.children.at(-1).text(),/新对话/);
  await showQuery(ctx,'usage','unexpected');
  assert.match(host.children.at(-1).text(),/无需参数/);
  assert.equal(requests.length,2);
});

test('late success and failure cannot revive dismissed results or cross a selection change, including A → B → A',async t => {
  const {ctx,selected,host,requests,control,messages,original,doc,prompt} = canvas(t);
  const a = showQuery(ctx,'usage');
  selected.threadId = 'other';
  requests[0].resolve(quota('不属于这里','73%'));
  await a;
  assert.doesNotMatch(host.text(),/不属于这里|73%/);
  clearQueries();
  const b = showQuery(ctx,'quota');
  clearQueries();
  selected.threadId = 'thread';
  await showQuery(ctx,'help');
  clearQueries();
  selected.threadId = 'other';
  await showQuery(ctx,'help');
  requests[1].reject(Error('旧对话中的错误'));
  await b;
  assert.equal(host.childElementCount,1);
  assert.doesNotMatch(host.text(),/旧对话中的错误/);
  const closePending = showQuery(ctx,'usage');
  control('关闭结果').onclick();
  requests[2].resolve(quota('已关闭','50%'));
  await closePending;
  assert.doesNotMatch(host.text(),/已关闭|50%/);
  assert.equal(doc.activeElement,prompt);
  clearQueries();
  assert.deepEqual(messages.children,[original]);
});

test('old project drafts cannot receive late results from another project; missing mount is created next to messages',async t => {
  const {ctx,selected,doc,host,messages,requests} = canvas(t);
  host.remove();
  selected.threadId = ''; selected.thread = null;
  const pending = showQuery(ctx,'/usage');
  const mount = doc.getElementById('query-results');
  assert.deepEqual(messages.parentElement.children,[messages,mount]);
  selected.repoId = 'another-project';
  requests[0].resolve(quota('前一个项目','12%'));
  await pending;
  assert.doesNotMatch(mount.text(),/前一个项目|12%/);
  clearQueries();
  assert.equal(mount.hidden,true);
});
