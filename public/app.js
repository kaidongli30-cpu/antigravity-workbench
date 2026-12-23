import { cliCommands, nativeFeatures } from '/cli-tools.js';
import { openConnectorHub, connectorCommands } from '/connectors.js';
import { createTerminalDock } from '/terminal-dock.js';
import { openCustomizationsHub, customizationCommands } from '/customizations.js';
import { openSpawnChildDialog, openCrossSendDialog, meshCommands, shortModelTag } from '/thread-mesh.js';
import { openRemoteControlModal, remoteCommands, remoteSummaryText, notifyRemoteModal } from '/remote-control.js';
import { openMemoryHub, memoryCommands, notifyMemoryModal } from '/memory.js';
import { showQuery, clearQueries, watchSidebarUsage } from '/query-results.js';
import { showCommandPanel } from '/command-panel.js';
import { showAccountSwitch } from '/account-switch.js';
import { childCommands } from '/child-sessions.js';
import { attentionCommands, confirmVersionedPlan } from '/attention.js';
import { scheduleCommands } from '/schedules.js';
import { threadCommands } from '/thread-library.js';
import { projectCommands, commentProjectLine } from '/project-tools.js';
import { palette, sessionCommands, desktopNotice } from '/workbench.js';
import { marked } from '/vendor/marked.js';
import DOMPurify from '/vendor/purify.js';

const $ = id => document.getElementById(id);
const action = name => document.querySelector('[data-action="' + name + '"]');
const icons = {
  brand: 'M3 4h18v14H3zM8 21h8m-4-3v3M6 8l3 3-3 3m6-1h5',
  folder: 'M3 7V5h6l2 2h10v12H3z', 'folder-plus': 'M3 7V5h6l2 2h10v12H3zM9 13h6m-3-3v6',
  plus: 'M12 5v14M5 12h14', close: 'm6 6 12 12M18 6 6 18',
  mic: 'M9 6a3 3 0 0 1 6 0v6a3 3 0 0 1-6 0zM5 11v1a7 7 0 0 0 14 0v-1m-7 8v3m-3 0h6',
  account: 'M20 21v-2a8 6 0 0 0-16 0v2m12-14a4 4 0 1 1-8 0 4 4 0 0 1 8 0',
  search: 'M16 16l5 5M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0',
  chat: 'M4 4h16v12H9l-5 4z', file: 'M5 3h9l5 5v13H5zM14 3v6h5',
  more: 'M5 12h.1m6.9 0h.1m6.9 0h.1', chevron: 'm9 5 7 7-7 7',
  plug: 'M8 3v5m8-5v5M6 8h12v2a6 6 0 0 1-12 0zm6 8v5',
  terminal: 'M3 4h18v16H3zM7 9l3 3-3 3m6 0h4', external: 'M9 5h10v10M19 5 6 18',
  history: 'M3 10a9 9 0 1 1 2 8M3 4v6h6m3-3v6l4 2', branch: 'M7 5v14m0-7c7 0 10-3 10-6M5 5a2 2 0 1 0 4 0 2 2 0 0 0-4 0m0 14a2 2 0 1 0 4 0 2 2 0 0 0-4 0m10-15a2 2 0 1 0 4 0 2 2 0 0 0-4 0',
  diff: 'M4 4h16v16H4zM8 9h6m-3-3v6m-3 4h6', refresh: 'M20 10a8 8 0 1 0 0 6m0-12v6h-6',
  commit: 'M2 12h6m8 0h6m-14 0a4 4 0 1 0 8 0 4 4 0 0 0-8 0',
  upload: 'M12 16V3m-5 5 5-5 5 5M4 16v5h16v-5', up: 'M12 20V4m-7 7 7-7 7 7',
  moon: 'M20 14A9 9 0 0 1 10 3a9 9 0 1 0 10 11z', sun: 'M8 12a4 4 0 1 0 8 0 4 4 0 0 0-8 0m4-10v2m0 16v2M2 12h2m16 0h2M5 5l2 2m10 10 2 2M5 19l2-2M17 7l2-2',
  'panel-left': 'M3 4h18v16H3zM9 4v16', 'panel-right': 'M3 4h18v16H3zM15 4v16',
  stop: 'M6 6h12v12H6z', disk: 'm3 13 3-8h12l3 8v6H3zM3 13h18m-5 3h2',
  phone: 'M7 2h10a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2m4 17h2',
  brain: 'M9.5 4a3.5 3.5 0 0 0-3.4 2.7A3.2 3.2 0 0 0 4 9.7a3.2 3.2 0 0 0 1.2 2.5A3.3 3.3 0 0 0 4.5 14a3.5 3.5 0 0 0 3.5 3.5h.5V19a2 2 0 0 0 2 2h3a2 2 0 0 0 2-2v-1.5h.5a3.5 3.5 0 0 0 3.5-3.5 3.3 3.3 0 0 0-.7-1.8A3.2 3.2 0 0 0 20 9.7a3.2 3.2 0 0 0-2.1-3A3.5 3.5 0 0 0 14.5 4 3 3 0 0 0 12 5.3 3 3 0 0 0 9.5 4M12 5.3V19',
};
function glyph(name) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  const path = document.createElementNS(ns, 'path');
  for (const [k,v] of Object.entries({viewBox:'0 0 24 24',class:'glyph',fill:'none',stroke:'currentColor','stroke-width':name === 'more' ? 3.5 : 1.65,'stroke-linecap':'round','stroke-linejoin':'round','aria-hidden':'true'})) svg.setAttribute(k, v);
  path.setAttribute('d', icons[name]);
  svg.append(path);
  return svg;
}
function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = text;
  return node;
}
function btn(label, cls, fn, icon) {
  const node = el('button', cls);
  node.type = 'button';
  node.title = node.ariaLabel = label;
  if (icon) node.append(glyph(icon));
  if (cls !== 'icon') node.append(el('span', '', label));
  node.addEventListener('click', () => run(fn));
  return node;
}
function run(fn) { Promise.resolve().then(fn).catch(e => toast(e.message)); }
let toastTimer;
function toast(message) {
  $('toast-text').textContent = message;
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, 8500);
}
async function api(route, payload) {
  const response = await fetch('/api/' + route, payload === undefined ? {cache:'no-store'} :
    {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});
  const data = await response.json().catch(() => { throw Error('工作台返回了无法读取的响应（' + response.status + '）'); });
  if (response.status === 401 && data?.authRequired) {
    location.replace('/login');
    throw Error(data.error || '需要配对登录');
  }
  if (!response.ok || data.error) throw Error(data.error || '请求失败（' + response.status + '）');
  return data;
}
const saved = key => { try { return localStorage.getItem('agy.ui.' + key); } catch { return null; } };
function save(key, value) { try { localStorage.setItem('agy.ui.' + key, value); } catch {} }
const systemScheme = matchMedia('(prefers-color-scheme: dark)');
const appearances = {default:'跟随系统',light:'浅色',dark:'深色','rinne-light':'凛祢·午后','rinne-dark':'凛祢·夜晚'};
let terminalDock = null;
function theme(choice) {
  document.documentElement.dataset.appearance = choice;
  const name = choice === 'default' ? (systemScheme.matches ? 'dark' : 'light') : choice.replace(/^rinne-/, '');
  document.documentElement.dataset.theme = name;
  const button = $('theme-button');
  button.replaceChildren(glyph(name === 'dark' ? 'moon' : 'sun'));
  button.ariaLabel = button.title = '选择外观 · '+appearances[choice];
  terminalDock?.syncTheme?.();
}
document.querySelectorAll('[data-icon]').forEach(node => node.append(glyph(node.dataset.icon)));
theme(Object.hasOwn(appearances,saved('theme')) ? saved('theme') : 'default');
systemScheme.addEventListener('change',() => { if (document.documentElement.dataset.appearance === 'default') theme('default'); });

let state = {repos:[],threads:[],models:[],mcp:[]};
let repoId = null, threadId = '', thread = null, threadError = '', initialized = false;
let status = null, statusError = '', diffPath = '', patch = null, diffTicket = 0, diffError = '', diffSideBySide = false;
let epochs = {selection:0, state:0, thread:0, git:0};
const drafts = new Map(), gitDrafts = new Map(), folded = new Set(), locks = new Set();
try {
  for(const [key,items] of JSON.parse(sessionStorage.getItem('agy.ui.drafts') || '[]')) {
    drafts.set(key,items.map(d=>({...d,images:d.images||[],attachments:d.attachments||[],annotations:d.annotations||[],reading:0})));
  }
} catch {}
function persistDrafts() {
  const pending=[...drafts].map(([key,items])=>[key,items.filter(hasDraft)]).filter(([,items])=>items.length);
  try {sessionStorage.setItem('agy.ui.drafts',JSON.stringify(pending));}
  catch {try{sessionStorage.setItem('agy.ui.drafts',JSON.stringify(pending.map(([k,items])=>[k,items.map(d=>({...d,images:[],attachments:[]}))])));}catch{}}
}
window.addEventListener('pagehide',persistDrafts);
document.addEventListener('visibilitychange',()=>{if(document.hidden)persistDrafts();});
const mcpChecks = new Map();
const repo = () => state.repos.find(r => r.id === repoId);
const threadsOf = id => state.threads.filter(t => t.repoId === id && !t.archived).sort((a,b)=>Number(!!b.pinned)-Number(!!a.pinned));
const draftKey = (repo = repoId, id = threadId) => id || 'draft:' + (repo || '');
function draft(key = draftKey()) {
  if (!drafts.has(key)) drafts.set(key,[{text:'',files:[],images:[],attachments:[],annotations:[],settings:{},reading:0}]);
  return drafts.get(key)[0];
}
function hasDraft(d) {
  return !!(d.text || d.files.length || d.images.length || d.attachments?.length || d.annotations.length || d.reading || Object.keys(d.settings).length);
}
function moveDraft(from, to, d) {
  if (from === to) return;
  const rest = (drafts.get(from) || []).filter(item => item !== d);
  if (rest.length) drafts.set(from,rest); else drafts.delete(from);
  // A project may already have an unsent draft. Its next new chat can resume it.
  drafts.set(to,[d,...(drafts.get(to) || [])]);
}
function savedSelection() {
  try { return JSON.parse(sessionStorage.getItem('agy.ui.selected') || saved('selected')) || {}; }
  catch { return {}; }
}
function rememberSelection() {
  const value = JSON.stringify({repoId,threadId});
  try { sessionStorage.setItem('agy.ui.selected',value); } catch {}
  save('selected',value);
}
let restoreOnLoad = savedSelection();
function gitDraft(id = repoId) {
  if (!gitDrafts.has(id)) gitDrafts.set(id, {message:'',choices:new Map()});
  return gitDrafts.get(id);
}
async function locked(key, fn) {
  if (locks.has(key)) return;
  locks.add(key);
  updateControls();
  try { return await fn(); }
  finally { locks.delete(key); updateControls(); }
}
function changed(node, data) {
  const signature = JSON.stringify(data);
  if (node.signature === signature) return false;
  node.signature = signature;
  return true;
}
function showDrawer(name = '') {
  document.body.dataset.drawer = name;
  $('drawer-shade').hidden = !name;
}
function togglePane(side) {
  const left = side === 'projects';
  if (matchMedia(left ? '(max-width:680px)' : '(max-width:940px)').matches) {
    showDrawer(document.body.dataset.drawer === side ? '' : side);
    return;
  }
  const key = left ? 'leftCollapsed' : 'rightCollapsed';
  document.body.dataset[key] = String(document.body.dataset[key] !== 'true');
  action(side).setAttribute('aria-expanded', String(document.body.dataset[key] !== 'true'));
}
function select(repoKey, threadKey = '', close = true) {
  restoreOnLoad = null;
  if (close) showDrawer();
  if (repoKey === repoId && threadKey === threadId) { rememberSelection(); return; }
  resetDictation();
  clearQueries();
  epochs.selection++;
  const repoChanged = repoId !== repoKey;
  const threadChanged = threadId !== threadKey;
  repoId = repoKey; threadId = threadKey;
  if (threadChanged) { thread = null; threadError = ''; }
  folded.delete(repoKey);
  rememberSelection();
  if (repoChanged) {
    status = null; statusError = ''; clearDiff();
    $('commit-message').value = gitDraft().message;
  }
  if (threadChanged) { hideAnnotationButton(); $('messages').replaceChildren(); }
  hideSuggestions();
  if ((threadChanged || !threadKey) && $('prompt').value !== draft().text) $('prompt').value = draft().text;
  fitPrompt(); renderChips(); renderNavigation(); renderConversation(); renderGit(); updateMemoryBadge();
  if (repoChanged && repoId) run(loadGit);
  if (threadId) run(loadThread);
}
function updateMemoryBadge() {
  const memCount = $('memory-count');
  if (!memCount) return;
  const globalTotal = state.memory?.total ?? 0;
  const projInfo = repoId ? state.memory?.projects?.[repoId] : null;
  memCount.textContent = projInfo ? `${globalTotal} · 项目 ${projInfo.total}` : String(globalTotal);
}
function renderRemoteControl() {
  const isLocal = state.isLocal !== false;
  const sec = $('remote-section');
  const clientBar = $('remote-client-bar');
  if (sec) sec.hidden = !isLocal;
  if (clientBar) clientBar.hidden = isLocal;
  if (!isLocal || !sec) return;
  const r = state.remote || {};
  const toggle = $('remote-toggle');
  if (toggle) {
    toggle.classList.toggle('on', !!r.enabled);
    toggle.setAttribute('aria-checked', String(!!r.enabled));
    toggle.disabled = locks.has('remote-toggle');
  }
  const statusEl = $('remote-status');
  if (statusEl) statusEl.textContent = remoteSummaryText(r);
}
function renderServices() {
  const list = $('service-list');
  const connected = state.mcp.filter(s => s.enabled !== false && /连接成功/.test(mcpChecks.get(s.name)?.text ?? s.check ?? '')).length;
  $('service-count').textContent = connected ? connected + '/' + state.mcp.length + ' 已连接' : state.mcp.length + ' 已配置';
  if (!changed(list,[state.mcp,[...mcpChecks]])) return;
  const rows = state.mcp.map(service => {
    const {name,status} = service;
    const enabled = service.enabled ?? (!service.disabled && !/已停用|已禁用|disabled/i.test(status || ''));
    const check = mcpChecks.get(name);
    const tools = check?.tools || service.tools || [];
    const item = el('li','mcp-service'), head = el('div','mcp-head');
    head.append(el('strong','',name));
    const headOps = el('span','mcp-ops');
    if (enabled) {
      const button = btn(check?.busy ? '检测中…' : '检测','text-button',() => checkMcp(name));
      button.disabled = !!check?.busy;
      button.title = '独立连接服务并读取工具列表';
      button.ariaLabel = (check?.busy ? '正在检测 ' : '检测 ') + name;
      headOps.append(button);
    }
    headOps.append(btn(enabled ? '停用' : '启用','text-button',async () => {
      await api('connectors',{op:'toggle',name,enabled:!enabled});
      toast((enabled ? '已停用 ' : '已启用 ') + name);
      await loadState();
    }));
    head.append(headOps);
    item.append(head);
    item.append(el('span','','agy · ' + (status || '尚未观察到调用')));
    if (enabled || check || service.check) {
      const label = el('span',check?.error ? 'del' : '','主动检测 · ' + (check?.text || service.check || '尚未检测'));
      label.setAttribute('role','status'); item.append(label);
    }
    if (tools.length) {
      const det = el('details','mcp-tools');
      det.append(el('summary','','工具清单（' + tools.length + '）'));
      const ul = el('ul');
      for (const t of tools) {
        const li = el('li'); li.append(el('code','',t.name));
        if (t.description) li.title = t.description;
        ul.append(li);
      }
      det.append(ul);
      item.append(det);
    }
    return item;
  });
  list.replaceChildren(...(rows.length ? rows : [el('li','','未配置 MCP 服务')]));
}
$('services').addEventListener('toggle', () => {
  if (!$('services').open) return;
  for (const service of state.mcp) {
    if (!service.check && !mcpChecks.has(service.name) && service.enabled !== false &&
        !/已停用|已禁用|disabled/i.test(service.status || '')) run(() => checkMcp(service.name));
  }
});
async function checkMcp(name) {
  if (mcpChecks.get(name)?.busy) return;
  mcpChecks.set(name,{busy:true,text:'正在握手并读取工具列表…'}); renderServices();
  try {
    const {status,tools} = await api('checkMcp',{name});
    mcpChecks.set(name,{text:status,tools:tools||[]}); renderServices();
  } catch (e) {
    mcpChecks.set(name,{error:true,text:'检测失败 · ' + e.message}); renderServices(); return;
  }
  await loadState();
}
async function loadState() {
  const ticket = ++epochs.state, before = epochs.selection;
  const result = await api('state');
  if (ticket !== epochs.state) return;
  state = result;
  for (const service of state.mcp) {
    const local = mcpChecks.get(service.name);
    if (service.check && local && !local.busy && !local.error) mcpChecks.delete(service.name);
  }
  $('version').textContent = state.version || '';
  $('attention-count').textContent=state.pendingApprovals?' · '+state.pendingApprovals:'';
  updateMemoryBadge();
  renderRemoteControl();
  renderServices();
  if (!initialized) {
    if (restoreOnLoad && !composing) {
      const t = state.threads.find(t => t.id === restoreOnLoad.threadId && !t.archived);
      const r = state.repos.find(r => r.id === restoreOnLoad.repoId);
      select(t ? t.repoId : r?.id || null,t?.id || '',false);
    } else rememberSelection();
    restoreOnLoad = null;
  } else if (threadId && before === epochs.selection && !locks.has('open-project')) {
    const t = state.threads.find(t => t.id === threadId);
    if (t && t.repoId !== repoId) select(t.repoId,t.id,false);
  }
  initialized = true;
  renderNavigation(); renderConversation(); renderGit();
}
async function loadThread() {
  const id = threadId, ticket = ++epochs.thread;
  if (!id) return;
  try {
    const result = await api('thread?id=' + encodeURIComponent(id));
    if (id !== threadId || ticket !== epochs.thread) return;
    thread = result; threadError = '';
  } catch (e) {
    if (id !== threadId || ticket !== epochs.thread) return;
    threadError = e.message;
  }
  renderConversation();
}
async function loadGit() {
  const id = repoId, ticket = ++epochs.git;
  if (!id) return;
  try {
    const result = await api('status', {repoId:id});
    if (id !== repoId || ticket !== epochs.git) return;
    status = result; statusError = '';
    const current = new Set((result.files || []).map(f => f.path));
    for (const path of gitDraft().choices.keys()) if (!current.has(path)) gitDraft().choices.delete(path);
    if (diffPath && !current.has(diffPath)) clearDiff();
  } catch (e) {
    if (id !== repoId || ticket !== epochs.git) return;
    status = null; statusError = e.message; clearDiff();
  }
  renderGit();
  if (diffPath) await loadDiff(diffPath);
}
function parentThreadOf(id = threadId) {
  if (!id) return null;
  const fromState = state.threads.find(t => t.id === id)?.parentThreadId;
  const pid = thread?.id === id ? (thread?.mesh?.parentThreadId || fromState) : fromState;
  if (pid) {
    const parent = state.threads.find(t => t.id === pid);
    if (parent) return { threadId: parent.id, repoId: parent.repoId, title: parent.title };
  }
  try { return JSON.parse(sessionStorage.getItem('agy.ui.parent.' + id) || 'null'); } catch { return null; }
}
function renderThreadTree(items) {
  const byId = new Map(items.map(t => [t.id, t]));
  const childrenMap = new Map();
  const roots = [];
  for (const t of items) {
    if (t.parentThreadId && byId.has(t.parentThreadId)) {
      if (!childrenMap.has(t.parentThreadId)) childrenMap.set(t.parentThreadId, []);
      childrenMap.get(t.parentThreadId).push(t);
    } else {
      roots.push(t);
    }
  }
  const nodes = [];
  const walk = (t, depth) => {
    const kids = childrenMap.get(t.id) || [];
    nodes.push(threadRow(t, depth, kids.length));
    if (kids.length && !folded.has('thread:' + t.id)) {
      const box = el('div', 'nested-children');
      for (const child of kids) {
        const sub = [];
        const addSub = (node, d) => {
          const grand = childrenMap.get(node.id) || [];
          sub.push(threadRow(node, d, grand.length));
          if (grand.length && !folded.has('thread:' + node.id)) {
            const inner = el('div', 'nested-children');
            for (const g of grand) {
              const gnodes = [];
              const collect = (x, dd) => {
                gnodes.push(threadRow(x, dd, (childrenMap.get(x.id) || []).length));
                if (!folded.has('thread:' + x.id)) for (const c of (childrenMap.get(x.id) || [])) collect(c, dd + 1);
              };
              collect(g, d + 1);
              inner.append(...gnodes);
            }
            sub.push(inner);
          }
        };
        addSub(child, depth + 1);
        box.append(...sub);
      }
      nodes.push(box);
    }
  };
  for (const root of roots) walk(root, 0);
  return nodes;
}
function renderNavigation() {
  $('repo-count').textContent = state.repos.length;
  $('crumb-repo').textContent = repo()?.name || (repoId ? '项目' : '普通聊天');
  const parentLink = parentThreadOf(threadId);
  $('parent-thread').hidden = !parentLink;
  if (parentLink) $('parent-thread').textContent = '← ' + (parentLink.title ? parentLink.title.slice(0, 14) : '返回原对话');
  $('crumb-repo').title = repo()?.path || '';
  $('env-project').textContent = repo()?.name || '选择项目';
  $('env-project').parentElement.title = repo()?.path || '打开本地文件夹';
  $('crumb-thread').textContent = state.threads.find(t => t.id === threadId)?.title || '新对话';
  action('history').disabled = false;
  action('new-thread').disabled = !repoId;
  const tree = $('repo-tree');
  if (!changed(tree, [state.repos,state.threads,repoId,threadId,[...folded]])) return;
  const ordinary = threadsOf(null);
  $('chat-history').hidden = !ordinary.length;
  $('chat-list').replaceChildren(...renderThreadTree(ordinary));
  const groups = state.repos.map(r => {
    const group = el('section','repo-group'), row = el('div','repo-row' + (r.id === repoId ? ' selected' : ''));
    const expanded = !folded.has(r.id);
    const toggle = btn(expanded ? '折叠项目' : '展开项目','icon',() => {
      if (folded.has(r.id)) folded.delete(r.id); else folded.add(r.id);
      renderNavigation();
    },'chevron');
    toggle.classList.add('tree-toggle'); toggle.ariaExpanded = String(expanded);
    const pick = btn(r.name,'repo-select',() => {
      if (!repoId && (threadId || hasDraft(draft()))) return openProject(r.path);
      select(r.id,r.id === repoId ? threadId : threadsOf(r.id)[0]?.id || '');
    },'folder');
    pick.title = (!repoId ? '打开项目并带入当前对话或草稿 · ' : '') + r.path;
    const more = btn('项目菜单','icon',() => repoMenu(r,more),'more'); more.classList.add('menu-trigger');
    row.append(toggle,pick,more); group.append(row);
    row.oncontextmenu = e => { e.preventDefault(); repoMenu(r,[e.clientX,e.clientY]); };
    if (!expanded) return group;
    const list = el('div','thread-list');
    list.append(...renderThreadTree(threadsOf(r.id)));
    if (!list.childElementCount) list.append(btn('新建会话','tree-hint',() => newThread(r.id),'plus'));
    group.append(list); return group;
  });
  if (!groups.length) groups.push(el('p','empty-info','还没有打开的项目'));
  tree.replaceChildren(...groups);
}
let lastPick = {id:'',time:0};
function threadRow(t, depth = 0, childCount = 0) {
  const item = el('div','thread-row' + (t.id === threadId ? ' active' : '') + (depth ? ' nested' : ''));
  if (childCount) {
    const key = 'thread:' + t.id;
    const expanded = !folded.has(key);
    const toggle = btn(expanded ? '收起子会话' : '展开子会话', 'icon', () => {
      if (folded.has(key)) folded.delete(key); else folded.add(key);
      renderNavigation();
    }, 'chevron');
    toggle.classList.add('tree-toggle');
    toggle.ariaExpanded = String(expanded);
    item.append(toggle);
  }
  const pick = btn(t.title || '新对话','thread-select',() => select(t.repoId,t.id),'chat');
  if (t.id === threadId) pick.setAttribute('aria-current','page');
  if (t.pinned) pick.prepend(el('span','pin-mark','★ '));
  if (t.busy) pick.append(el('span','thread-busy-dot',''));
  if (depth) {
    const tagText = t.role || shortModelTag(t.model, state.models);
    if (tagText) pick.append(el('small','thread-role-tag',tagText));
  }
  pick.title = [t.title || '新对话', t.role, t.model, t.busy ? '运行中' : ''].filter(Boolean).join(' · ');
  pick.onclick = () => {
    const now = performance.now();
    if (lastPick.id === t.id && now - lastPick.time < 400 && !dialog.open) rename(t);
    lastPick = {id:t.id,time:now};
  };
  const menu = btn('会话菜单','icon',() => threadMenu(t,menu),'more'); menu.classList.add('menu-trigger');
  item.append(pick,menu);
  item.oncontextmenu = e => { e.preventDefault(); threadMenu(t,[e.clientX,e.clientY]); };
  return item;
}
function repoMenu(r, anchor) {
  menuAt(anchor,[['新建会话',() => newThread(r.id)],['导入 agy 原有会话',() => historyDialog(r.id)],...projectCommands(commandContext).map(c=>[c.label,()=>{
    if(repoId!==r.id)select(r.id,threadsOf(r.id)[0]?.id||'');
    return c.run();
  }])]);
}
function threadMenu(t,anchor) {
  const commands=threadCommands(commandContext,{threadId:t.id});
  menuAt(anchor,[
    ['新建嵌套子会话',()=>openSpawnChildDialog(commandContext,t.id)],
    ['发消息给其他对话',()=>openCrossSendDialog(commandContext,t.id)],
    ['重命名会话',()=>rename(t)],
    ...commands.filter(c=>['thread.pin','thread.unpin','thread.archive','thread.restore','thread.fork','thread.exportMarkdown'].includes(c.id)&&c.enabled()).map(c=>[c.label,c.run])
  ]);
}
function newThread(id) {
  select(id); $('prompt').focus();
}

const effortLabels = {minimal:'最低',low:'低',medium:'中',high:'高',xhigh:'极高',max:'最高'};
function modelGroups() {
  const groups = new Map();
  for (const m of state.models) {
    if (!groups.has(m.base)) groups.set(m.base,{base:m.base,name:m.family,variants:[]});
    groups.get(m.base).variants.push(m);
  }
  const order = Object.keys(effortLabels);
  for (const g of groups.values()) g.variants.sort((a,b) => order.indexOf(a.effort)-order.indexOf(b.effort));
  return [...groups.values()];
}
function requestedModel() {
  return draft().settings.model ?? (threadId ? thread?.model : state.defaultModel) ?? '';
}
function effectiveModel() {
  return state.models.find(m => m.available && m.id === requestedModel())?.id || '';
}
function chooseFamily(group, current) {
  const options = group?.variants.filter(v => v.available) || [];
  return options.find(v => v.effort === current?.effort) || options[0];
}
function fillSelect(node, options, value) {
  if (changed(node,options)) node.replaceChildren(...options.map(o => {
    const opt = new Option(o.label,o.value); opt.disabled = !!o.disabled; return opt;
  }));
  if (node.value !== value) node.value = value;
}
function execModeOf(source) {
  const mode = source?.mode || 'build';
  const auto = source?.auto ?? (mode === 'build');
  if (mode === 'plan') return 'plan';
  if (mode === 'accept-edits') return 'accept-edits';
  return auto ? 'full' : 'ask';
}
function execModeSettings(value) {
  if (value === 'plan') return { mode: 'plan', auto: false };
  if (value === 'accept-edits') return { mode: 'accept-edits', auto: false };
  if (value === 'ask') return { mode: 'build', auto: false };
  return { mode: 'build', auto: true };
}
function updateControls() {
  const d = draft(), running = !!thread?.busy, sending = locks.has(d);
  const confirming = locks.has('plan:' + threadId);
  const configuring = locks.has('config:' + threadId) || confirming;
  const groups = modelGroups(), model = effectiveModel();
  const group = groups.find(g => g.variants.some(m => m.id === model));
  const wanted = requestedModel();
  const unavailable = !!wanted && !model;
  const choices = groups.map(g => ({value:g.base,label:g.name,disabled:!g.variants.some(m => m.available)}));
  if (unavailable) choices.unshift({value:'',label:wanted+'（不可用，请更换）',disabled:true});
  if (!choices.length) choices.push({value:'',label:initialized ? '无可用模型' : '正在加载模型…'});
  fillSelect($('model'),choices,group?.base || '');
  const variants = group?.variants.filter(m => m.available) || [];
  const fixed = group?.variants.length === 1;
  fillSelect($('effort'),variants.length ? variants.map(m => ({
    value:m.id,label:fixed ? (m.effort ? '固定 · '+(effortLabels[m.effort] || m.effort) : '固定') : effortLabels[m.effort] || m.effort
  })) : [{value:'',label:'—'}],model);
  $('native-cli').href = '/native.html?'+new URLSearchParams({kind:'agy',...(repoId&&{repoId}),...(threadId?{threadId}:wanted&&{model:wanted})});
  const waiting = thread?.native || !initialized || (!!threadId && !thread) || locks.has('open-project');
  const settingsLocked = waiting || running || thread?.childrenRunning || thread?.settingsBusy || sending || configuring;
  $('plan-actions').hidden = !repoId || thread?.mode !== 'plan' || running || !thread?.messages?.some(m => m.type === 'text' && m.text?.trim());
  action('confirm-plan').disabled = settingsLocked || !model;
  $('model').disabled = settingsLocked || !state.models.some(m => m.available);
  $('effort').disabled = settingsLocked || variants.length < 2;
  const modeSource = Object.hasOwn(d.settings, 'mode') || Object.hasOwn(d.settings, 'auto') ? { ...thread, ...d.settings } : thread;
  $('exec-mode').value = execModeOf(modeSource);
  $('exec-mode').disabled = settingsLocked;
  $('prompt').placeholder = running
    ? '我还在干活，你随时可以发消息聊天、提醒或引导（Enter 直接引导，Ctrl+Enter 排队）'
    : repoId ? '描述任务，@ 引用文件，/ 选择命令，! 跑本地命令' : '直接输入消息，支持全局阅读和修改文件…';
  $('stop').hidden = !running && !thread?.childrenRunning; $('stop').disabled = locks.has('stop:' + threadId);
  $('send').title = $('send').ariaLabel = !initialized ? '等待模型列表加载' : running ? '温柔引导：不打断当前步骤，把消息送入进行中的会话（Enter）' : '发送消息';
  $('send').classList.toggle('steering', running);
  const hasPayload = !!(d.text.trim() || d.files.length || d.images.length || d.attachments?.length || d.annotations.length);
  $('send').disabled = waiting || sending || configuring || !!d.reading || (!running && !model) || !hasPayload;
  const localCommand = !d.annotations.length && pageCommand(d.text);
  const inlineShell = !d.annotations.length && !d.files.length && !d.images.length && !(d.attachments?.length) && /^!\s*\S/.test(d.text.trim());
  if (localCommand) { $('send').disabled = false; $('send').title = $('send').ariaLabel = '打开工作台指令'; }
  else if (inlineShell) { $('send').disabled = waiting || sending; $('send').title = $('send').ariaLabel = '原地运行本地 PowerShell 命令（Enter）'; }
  $('queue-send').hidden=!running || !!localCommand || !!inlineShell; $('queue-send').disabled=$('send').disabled;
  renderLiveStrip();
  renderQueueTray();
  renderAsideCard();
  $('send-hint').textContent=localCommand?'Enter 打开指令':inlineShell?'Enter 原地运行本地命令':running?'Enter 温柔引导（不打断） · Ctrl + Enter 排队等本轮完':'Enter 发送 · Shift + Enter 换行';
  $('activity').textContent = (thread?.native?'当前对话已交给 agy，关闭命令面板或原生终端后可继续聊天。':'') || threadError || (running ? (thread?.steering ? '正在处理 · 已送出你的引导…' : '正在处理 · 随时可发消息引导…') : thread?.childrenRunning ? '子会话正在工作…' : sending ? '正在发送…' :
    !initialized ? (hasDraft(d) ? '正在加载模型，草稿已保留…' : '正在加载模型…') :
    (state.diagnostics || [])[0] || (unavailable ? '原型号当前不可用，请手动选择模型后继续。' : !model ? '当前没有可用模型' : ''));
  gitControls();
}
function renderLiveStrip() {
  const strip = $('live-strip');
  const plan = thread?.details?.plan || [];
  const childrenRunning = !!thread?.childrenRunning;
  const meshKids = thread?.mesh?.children || [];
  const show = Boolean(thread && (plan.length || childrenRunning || meshKids.length));
  strip.hidden = !show;
  if (!show) { strip.replaceChildren(); strip.signature = ''; return; }
  if (!changed(strip, [threadId, plan, childrenRunning, meshKids])) return;
  const nodes = [];
  if (plan.length) {
    const doneCount = plan.filter(x => x.status === 'completed').length;
    const det = el('details', 'live-plan');
    det.append(el('summary', '', `计划进度 ${doneCount}/${plan.length}`));
    const ol = el('ol');
    for (const item of plan) {
      const icon = item.status === 'completed' ? '✓ ' : item.status === 'in_progress' ? '▶ ' : '· ';
      ol.append(el('li', item.status === 'completed' ? 'done' : '', icon + item.content));
    }
    det.append(ol);
    nodes.push(det);
  }
  for (const kid of meshKids) {
    const tag = kid.role || shortModelTag(kid.model, state.models);
    const pill = btn(`↳ ${kid.title}${tag ? ' · ' + tag : ''}${kid.busy ? '（运行中）' : ''}`, 'live-pill' + (kid.busy ? ' accent' : ''), () => select(kid.repoId, kid.id));
    if (kid.busy) pill.prepend(el('span', 'thread-busy-dot'));
    nodes.push(pill);
  }
  if (childrenRunning) {
    nodes.push(btn('ACP 子代理运行中 · 查看', 'live-pill accent', () => runCommand('session.children')));
  }
  strip.replaceChildren(...nodes);
}
function renderQueueTray() {
  const tray = $('queue-tray');
  const items = thread?.queued || [];
  tray.hidden = !items.length;
  if (!items.length) { tray.replaceChildren(); tray.signature = ''; return; }
  if (!changed(tray, [threadId, !!thread?.busy, items])) return;
  const head = el('div', 'queue-tray-head');
  head.append(el('strong', '', '排队中 · ' + items.length + ' 条'));
  if (!thread?.busy) {
    head.append(btn('按顺序发送', 'text-button', async () => {
      await api('queue', { id: threadId, op: 'resume' });
      await loadThread();
    }));
  }
  const list = el('div', 'queue-tray-list');
  for (const q of items) {
    const row = el('div', 'queue-item');
    const summary = q.text || ('附件 · ' + ((q.imageCount || 0) + (q.fileCount || 0)));
    const label = el('span', 'ellip', summary);
    label.title = summary;
    const ops = el('span', 'queue-item-ops');
    ops.append(
      btn(thread?.busy ? '立刻引导' : '立即发', 'text-button', async () => {
        await api('queue', { id: threadId, op: 'sendNow', key: q.id });
        await loadThread();
      }),
      btn('编辑', 'text-button', () => {
        formDialog({
          title: '编辑排队消息', label: '消息内容', value: q.text || '', confirm: '保存',
          submit: async text => { await api('queue', { id: threadId, op: 'edit', key: q.id, text }); await loadThread(); }
        });
      }),
      btn('移除', 'text-button', async () => {
        await api('queue', { id: threadId, op: 'remove', key: q.id });
        await loadThread();
      })
    );
    row.append(label, ops);
    list.append(row);
  }
  tray.replaceChildren(head, list);
}
function renderAsideCard() {
  const host = $('btw-card');
  const aside = thread?.aside;
  host.hidden = !aside;
  if (!aside) { host.replaceChildren(); host.signature = ''; return; }
  if (!changed(host, [threadId, aside])) return;
  const head = el('header', 'btw-head');
  const title = el('strong', 'ellip', '旁问 · ' + aside.question);
  title.title = aside.question;
  const stateTag = el('small', 'btw-status', aside.status === 'running' ? '回答中…' : aside.status === 'error' ? '出错' : '已答复（不占主对话）');
  const ops = el('div', 'btw-ops');
  if (aside.text) {
    ops.append(btn('复制', 'text-button', async () => { await navigator.clipboard.writeText(aside.text); toast('已复制旁问回答'); }));
  }
  ops.append(btn('关闭', 'text-button', async () => {
    await api('threadLibrary', { operation: 'closeAside', id: threadId });
    await loadThread();
  }));
  head.append(title, stateTag, ops);
  const body = el('div', 'btw-body markdown');
  if (aside.status === 'error') body.append(el('p', 'dialog-error', aside.error || '旁问失败'));
  else if (aside.text) renderMarkdown(body, aside.text);
  else body.append(el('p', 'empty-info', '正在只读查询，不会打断当前主任务…'));
  host.replaceChildren(head, body);
}
async function configure(changes) {
  const id = threadId;
  if ('model' in changes && !state.models.some(m => m.id === changes.model && m.available)) throw Error('这个型号当前不可用，请重新选择。');
  if (!id) { Object.assign(draft().settings,changes); updateControls(); return; }
  await locked('config:' + id, async () => {
    try {
      await api('configure',{id,...changes});
      for (const key of Object.keys(changes)) delete draft(id).settings[key];
    }
    finally { if (id === threadId) await loadThread(); }
  });
}
$('model').onchange = () => {
  const groups = modelGroups(), group = groups.find(g => g.base === $('model').value);
  const next = chooseFamily(group,state.models.find(m => m.id === effectiveModel()));
  if (next) run(() => configure({model:next.id}));
};
$('effort').onchange = () => { const model = $('effort').value; run(() => configure({model})); };
$('exec-mode').onchange = () => {
  run(() => configure(execModeSettings($('exec-mode').value)));
};

function sessionArtifactHref(href) {
  if (!thread?.sessionId || !/^file:\/\/\//i.test(href)) return;
  try {
    const url = new URL(href);
    if (url.hostname || /%2f|%5c/i.test(url.pathname)) return;
    const path = decodeURIComponent(url.pathname);
    const match = /^\/[a-z]:\/(?:[^/]+\/)*\.gemini\/antigravity-cli\/brain\/([a-f\d-]{36})\/([\p{L}\p{N} _.-]+\.md)$/iu.exec(path);
    if (match && match[1].toLowerCase() === thread.sessionId.toLowerCase()) {
      return '/api/artifact?' + new URLSearchParams({id:thread.id,file:match[2]});
    }
  } catch { /* Invalid file URL. */ }
}
// Raw HTML plan links still pass through the existing artifact handler.
DOMPurify.addHook('beforeSanitizeAttributes',node => {
  if (node.nodeName !== 'A') return;
  const artifact = sessionArtifactHref(node.getAttribute('href') || '');
  if (artifact) node.setAttribute('href',artifact);
});
function renderMarkdown(target, source, messageId) {
  const html = marked.parse(String(source || ''), {async:false,gfm:true,breaks:true,walkTokens(token) {
    if (token.type !== 'link' || !messageId || !thread?.id) return;
    const href = token.href;
    const absolute = /^file:\/\/\/[^/]|^\/?[a-z]:[\\/]/i.test(href);
    const relative = href && !/^(?:[a-z][\w.+-]*:|[\\/#?])/i.test(href);
    if (absolute || relative) {
      token.href = sessionArtifactHref(href) || '/api/messageFile?' + new URLSearchParams({id:thread.id,message:messageId,href});
    }
  }});
  const fragment = DOMPurify.sanitize(html, {
    RETURN_DOM_FRAGMENT:true, ALLOW_DATA_ATTR:false,
    ALLOWED_TAGS:['p','br','strong','em','del','pre','code','a','img','ul','ol','li','blockquote','h1','h2','h3','h4','h5','h6','hr','table','thead','tbody','th','td','tr','b','i','kbd','s','sup','sub'],
    ALLOWED_ATTR:['href','src','alt','title','class','start','align'],
  });
  for (const a of fragment.querySelectorAll('a[href]')) { a.target = '_blank'; a.rel = 'noopener noreferrer'; }
  for (const code of fragment.querySelectorAll('pre>code')) {
    const pre = code.parentElement, wrap = el('div','code-wrap'), bar = el('div','code-bar');
    const copy = btn('复制','',async () => {
      await navigator.clipboard.writeText(code.textContent);
      copy.textContent = '已复制'; setTimeout(() => { copy.textContent = '复制'; },1600);
    });
    bar.append(el('span','',code.className.replace(/^language-/, '') || '代码'),copy);
    pre.replaceWith(wrap); wrap.append(bar,pre);
  }
  // Keep completed Markdown blocks (including their focused copy buttons) in place.
  const blocks = [...fragment.childNodes];
  blocks.forEach((block,index) => {
    const old = target.childNodes[index];
    if (!old) target.append(block);
    else if (!old.isEqualNode(block)) {
      const focusedCopy = old.contains(document.activeElement) && document.activeElement.matches('.code-bar button');
      old.replaceWith(block);
      if (focusedCopy) block.querySelector?.('.code-bar button')?.focus({preventScroll:true});
    }
  });
  while (target.childNodes.length > blocks.length) target.lastChild.remove();
}
function imageSource(item) {
  if (!item || typeof item !== 'object') return '';
  const {mimeType,data} = item;
  if (/^image\/(png|jpeg|webp|gif|avif|bmp)$/i.test(mimeType) && typeof data === 'string' && /^[A-Za-z0-9+/=\s]+$/.test(data)) return 'data:' + mimeType + ';base64,' + data;
  return '';
}
function preview(src) {
  const img = el('img','preview-image'); img.src = src; img.alt = '会话截图'; img.loading = 'lazy'; return img;
}
function renderValue(target, value) {
  const images = [];
  const text = typeof value === 'string' ? value : JSON.stringify(value,(_k,v) => {
    const src = imageSource(v);
    if (src) { images.push(src); return '〔截图 ' + images.length + '〕'; }
    return v;
  },2);
  target.replaceChildren(el('pre','',text || '暂无内容'),...images.map(preview));
}
function makeCard(m,index) {
  const card = el('article','message');
  card.dataset.role = m.type;
  if (m.type === 'shell') {
    const box = el('section', 'shell-card');
    const head = el('header', 'shell-head');
    head.append(el('code', 'shell-cmd'), el('span', 'shell-meta'));
    const ops = el('div', 'shell-ops');
    const message = () => m.id == null ? thread?.messages[index] : thread?.messages.find(x => x.id === m.id);
    ops.append(
      btn('复制输出', 'text-button', async () => {
        const cur = message();
        await navigator.clipboard.writeText(cur?.text || '');
        toast('已复制命令输出');
      }),
      btn('发给 AI', 'text-button', () => {
        const cur = message();
        if (!cur) return;
        const snippet = '我在本地执行了命令 `' + cur.command + '`（退出码 ' + cur.exitCode + '），输出如下：\n```\n' + [cur.stdout?.trimEnd(), cur.stderr?.trimEnd()].filter(Boolean).join('\n') + '\n```\n';
        commandContext.insert(snippet);
      })
    );
    head.append(ops);
    const out = el('pre', 'shell-out');
    box.append(head, out);
    card.append(box);
    return card;
  }
  if (m.type === 'tool' || m.type === 'thought') {
    const details = el('details','trace'), summary = el('summary'), body = el('div','trace-body');
    summary.append(el('strong'),el('span','trace-meta'));
    details.append(summary,body); card.append(details);
    if (m.type === 'tool') {
      for (const label of ['参数','结果']) {
        const d = el('details'); d.append(el('summary','',label),el('div')); body.append(d);
      }
    } else body.classList.add('markdown');
  } else if (m.type === 'notice') card.append(el('div','notice'));
  else {
    const user = m.type === 'user', speaker = el('div','speaker');
    speaker.append(glyph(user ? 'chat' : 'brand'),el('span','',user ? '你' : 'Antigravity'));
    const tools=el('div','message-tools');
    const message=()=>m.id==null?thread?.messages[index]:thread?.messages.find(x=>x.id===m.id);
    tools.append(btn('复制','text-button',async()=>{const text=message()?.text||'';await navigator.clipboard.writeText(text);toast('已复制');}),
      btn('引用','text-button',()=>{const text=message()?.text||'';commandContext.insert(text.split('\n').map(l=>'> '+l).join('\n')+'\n');}));
    const messageCommand=id=>threadCommands(commandContext,{threadId,messageId:m.id,messageIndex:m.id==null?index:undefined,messageType:m.type}).find(c=>c.id===id).run();
    tools.append(btn('从这里分叉','text-button',()=>messageCommand('thread.fork')),btn(user?'改写后重发':'重新回答','text-button',()=>messageCommand(user?'thread.editResend':'thread.regenerate')));
    if (user && m.id) tools.append(btn('回退到此处','text-button',()=>openRewindDialog(m.id)));
    card.append(speaker,el('div',user ? 'user-bubble' : 'markdown'),el('div','message-media'),tools);
  }
  return card;
}
const statusLabels = {pending:'等待中',in_progress:'进行中',running:'进行中',completed:'已完成',done:'已完成',failed:'失败',cancelled:'已取消'};
function classifyTool(m) {
  const name = String(m.name || '').toLowerCase();
  const kind = String(m.kind || '').toLowerCase();
  const title = String(m.title || '').toLowerCase();
  if (name === 'run_command' || kind === 'execute' || /^(?:run_command|bash|shell)\b/.test(title)) return 'command';
  if (/(?:read_file|view_file|list_dir|find_by_name|read_resource)/.test(name) || kind === 'read') return 'read';
  if (/(?:grep|search|find)/.test(name) || kind === 'search') return 'search';
  if (/(?:edit_file|write_file|replace_file|multi_replace)/.test(name) || kind === 'edit') return 'edit';
  return 'other';
}
function shortToolLabel(m) {
  const raw = String(m.title || m.name || '工具调用').replace(/\s+/g, ' ').trim();
  return raw.length > 56 ? raw.slice(0, 56) + '…' : raw;
}
function summarizeTraceGroup(items, activeGroup) {
  const counts = { read: 0, search: 0, edit: 0, command: 0, other: 0, thought: 0 };
  let runningItem = null;
  let totalMs = 0;
  for (const { m } of items) {
    if (m.type === 'thought') {
      counts.thought++;
      continue;
    }
    counts[classifyTool(m)]++;
    if (typeof m.elapsed === 'number' && Number.isFinite(m.elapsed)) totalMs += m.elapsed;
    if (['pending', 'in_progress', 'running'].includes(m.status)) runningItem = m;
  }
  const parts = [];
  if (counts.command) parts.push(`运行了 ${counts.command} 条命令`);
  if (counts.read) parts.push(`读取了 ${counts.read} 个文件`);
  if (counts.search) parts.push(`搜索了 ${counts.search} 次`);
  if (counts.edit) parts.push(`修改了 ${counts.edit} 个文件`);
  if (counts.other) parts.push(`调用了 ${counts.other} 个工具`);
  const summaryText = parts.length ? parts.join('，') : '思考过程';
  if (runningItem) {
    return {
      running: true,
      label: '正在处理 · ' + shortToolLabel(runningItem),
      meta: parts.length ? parts.join(' · ') : '执行中…',
    };
  }
  if (activeGroup) {
    return {
      running: true,
      label: parts.length ? summaryText + ' · 思考中…' : '正在思考…',
      meta: totalMs > 0 ? (totalMs / 1000).toFixed(1) + ' 秒' : '',
    };
  }
  return {
    running: false,
    label: summaryText,
    meta: totalMs > 0 ? (totalMs / 1000).toFixed(1) + ' 秒' : (counts.thought > 1 && !parts.length ? `${counts.thought} 段` : ''),
  };
}
function makeTraceGroupCard() {
  const card = el('article', 'message trace-group-card');
  card.dataset.role = 'trace-group';
  const details = el('details', 'trace trace-group');
  const summary = el('summary');
  summary.append(el('span', 'trace-pulse'), el('strong', 'trace-label'), el('span', 'trace-meta'));
  const body = el('div', 'trace-body trace-group-body');
  details.append(summary, body);
  card.append(details);
  return card;
}
function updateTraceGroupCard(card, items, activeGroup) {
  const details = card.firstElementChild;
  const [summary, body] = details.children;
  const info = summarizeTraceGroup(items, activeGroup);
  details.classList.toggle('is-running', info.running);
  summary.children[0].hidden = !info.running;
  summary.children[1].textContent = info.label;
  summary.children[1].title = info.label;
  summary.children[2].textContent = info.meta;
  const existing = new Map([...body.children].map(c => [c.dataset.key, c]));
  items.forEach(({ m, index }, pos) => {
    const key = m.type + ':' + (m.id ?? index);
    const child = existing.get(key) || makeCard(m, index);
    if (m.id != null) child.dataset.messageId = m.id;
    child.dataset.key = key;
    existing.delete(key);
    updateCard(child, m);
    if (body.children[pos] !== child) body.insertBefore(child, body.children[pos] || null);
  });
  for (const child of existing.values()) child.remove();
}
function updateCard(card,m) {
  if (!changed(card,[m,thread?.sessionId])) return;
  if (m.type === 'shell') {
    const box = card.firstElementChild;
    const head = box.firstElementChild;
    head.children[0].textContent = '$ ' + (m.command || '');
    const sec = m.elapsed != null ? (m.elapsed / 1000).toFixed(2) + 's' : '';
    const codeLabel = m.timedOut ? '超时' : '退出 ' + (m.exitCode ?? 0);
    head.children[1].textContent = [codeLabel, sec].filter(Boolean).join(' · ');
    head.children[1].className = 'shell-meta ' + (m.exitCode === 0 ? 'add' : 'del');
    const combined = [m.stdout?.trimEnd(), m.stderr?.trimEnd()].filter(Boolean).join('\n') || '（无输出）';
    box.lastElementChild.textContent = combined + (m.truncated ? '\n…（输出已截断）' : '');
    return;
  }
  if (m.type === 'thought' || m.type === 'tool') {
    const details = card.firstElementChild, [summary,body] = details.children;
    const fullTitle = m.type === 'thought' ? '思考过程' : m.title || '工具调用';
    summary.firstElementChild.textContent = fullTitle;
    summary.firstElementChild.title = fullTitle;
    const elapsed = m.elapsed == null ? '' : typeof m.elapsed === 'number' ? (m.elapsed / 1000).toFixed(1) + ' 秒' : m.elapsed;
    summary.lastElementChild.textContent = [statusLabels[m.status] || m.status,elapsed].filter(Boolean).join(' · ');
    if (m.type === 'thought') renderMarkdown(body,m.text,m.id);
    else [m.input,m.output].forEach((value,i) => {
      const part = body.children[i].lastElementChild;
      if (changed(part,value ?? null)) renderValue(part,value);
    });
    return;
  }
  if (m.type === 'notice') { card.firstElementChild.textContent = m.text; return; }
  const [,body,media] = card.children;
  if (changed(body,[m.text,m.steered,m.fromThread,thread?.sessionId])) {
    if (m.type === 'user') {
      body.textContent = m.text || '';
      if (m.steered) body.prepend(el('span','steer-badge','引导'));
      if (m.fromThread?.id) {
        const rel = { parent: '来自父对话', child: '来自子会话', peer: '来自对话' }[m.fromThread.relation] || '来自对话';
        const link = btn(`${rel} · ${m.fromThread.title || m.fromThread.id}`, 'cross-thread-badge', () => {
          const target = state.threads.find(t => t.id === m.fromThread.id);
          if (target) select(target.repoId, target.id);
          else toast('找不到来源对话');
        });
        body.prepend(link);
      }
    }
    else renderMarkdown(body,m.text,m.id);
  }
  if (changed(media,[m.files,m.images,m.imageCount,m.attachmentNames])) {
    media.replaceChildren(...(m.files || []).map(p => el('span','chip',p)),...(m.attachmentNames || []).map(n => el('span','chip','附件 · '+n)),...(m.images || []).map(imageSource).filter(Boolean).map(preview));
    if (m.imageCount && !m.images?.length) media.append(el('span','chip','已附 ' + m.imageCount + ' 张截图'));
  }
}
function isSilentProgressTool(m) {
  if (m.type !== 'tool' || m.status === 'failed') return false;
  const hay = `${m.name || ''} ${m.title || ''} ${m.input?.toolName || ''}`.toLowerCase();
  return hay.includes('workbench_post_update');
}
function renderMessages(messages) {
  const list = $('messages'), scroll = $('conversation');
  const wasAtEnd = !list.childElementCount || scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop < 65;
  const existing = new Map([...list.children].map(c => [c.dataset.key,c]));
  const entries = [];
  for (let index = 0; index < messages.length; index++) {
    const m = messages[index];
    if (isSilentProgressTool(m)) continue;
    if (m.type === 'thought' || m.type === 'tool') {
      const prev = entries.at(-1);
      if (prev?.kind === 'group') prev.items.push({ m, index });
      else entries.push({ kind: 'group', key: 'group:' + (m.id ?? index), items: [{ m, index }] });
    } else {
      entries.push({ kind: 'single', key: m.type + ':' + (m.id ?? index), m, index });
    }
  }
  entries.forEach((entry, pos) => {
    const isLast = pos === entries.length - 1;
    let card;
    if (entry.kind === 'group') {
      card = existing.get(entry.key) || makeTraceGroupCard();
      card.dataset.key = entry.key;
      existing.delete(entry.key);
      updateTraceGroupCard(card, entry.items, Boolean(thread?.busy && isLast));
    } else {
      const { m, index } = entry;
      card = existing.get(entry.key) || makeCard(m, index);
      if (m.id != null) card.dataset.messageId = m.id;
      card.dataset.key = entry.key;
      existing.delete(entry.key);
      updateCard(card, m);
    }
    if (list.children[pos] !== card) list.insertBefore(card, list.children[pos] || null);
  });
  for (const card of existing.values()) card.remove();
  if (wasAtEnd) scroll.scrollTop = scroll.scrollHeight;
}
function renderConversation() {
  const messages = thread?.messages || [];
  const context = thread?.details?.context;
  const hasCtx = context?.size > 0 && Number.isFinite(context.used);
  const pct = hasCtx ? Math.min(100, Math.round(100 * context.used / context.size)) : null;
  $('context-status').textContent = hasCtx ? pct + '%' : '未报告';
  const meter = $('context-meter');
  meter.hidden = !hasCtx;
  if (hasCtx) {
    meter.className = 'context-meter' + (pct >= 85 ? ' danger' : pct >= 70 ? ' warn' : '');
    $('context-bar-fill').style.width = pct + '%';
    $('context-tokens').textContent = `${context.used.toLocaleString()} / ${context.size.toLocaleString()} 词元`;
  }
  const canCompact = Boolean(thread && thread.sessionId && (thread.commands || []).some(c => c.name === 'compact'));
  const compactBtn = $('compact-context');
  compactBtn.hidden = !canCompact;
  compactBtn.disabled = !canCompact || !!thread?.busy || !!thread?.native || !!thread?.settingsBusy;
  action('show-context').disabled = !thread;
  $('welcome').hidden = messages.length > 0;
  $('welcome-title').textContent = threadError ? '会话读取失败' : threadId && !thread ? '正在打开会话…' : repoId ? '想从哪里开始？' : '想聊点什么？';
  $('welcome-sub').textContent = threadError || (repoId ? repo()?.path || '' : '直接输入消息，或打开项目一起处理文件。');
  $('welcome-action').hidden = !threadError;
  renderMessages(messages);
  const box = $('permissions'), requests = thread?.permissions || [];
  if (changed(box,[threadId,requests])) box.replaceChildren(...requests.map(p => {
    const id = threadId, row = el('section','approval'), buttons = el('div');
    row.append(el('strong','','需要审批 · ' + p.title));
    if (p.input != null) {
      const details = el('details'), value = el('section');
      renderValue(value,p.input); details.append(el('summary','','查看请求参数'),value); row.append(details);
    }
    row.append(buttons);
    for (const opt of p.options) buttons.append(btn(opt.name,'secondary',async () => {
      for (const b of buttons.children) b.disabled = true;
      try { await api('permission',{id,requestId:p.id,optionId:opt.optionId}); if (id === threadId) await loadThread(); }
      finally { for (const b of buttons.children) b.disabled = false; }
    }));
    return row;
  }));
  updateControls();
}

function clearDiff() { diffPath = ''; patch = null; diffError = ''; diffTicket++; }
async function loadDiff(path) {
  const id = repoId, ticket = ++diffTicket;
  if (path !== diffPath) patch = null;
  diffPath = path; diffError = ''; renderGit();
  try {
    const result = await api('diff',{repoId:id,path});
    if (ticket !== diffTicket || id !== repoId) return;
    patch = result;
  } catch (e) {
    if (ticket !== diffTicket || id !== repoId) return;
    patch = null; diffError = e.message;
  }
  renderGit();
}
function selectedFile(f) { return gitDraft().choices.get(f.path) ?? !!f.accepted; }
function selectedPaths() { return (status?.files || []).filter(selectedFile).map(f => f.path); }
function gitControls() {
  const gitBusy = locks.has('git:' + repoId), canGit = !!status && !!repoId && status.isRepo !== false, paths = selectedPaths();
  $('commit-label').textContent = '提交' + (paths.length ? ' · ' + paths.length : '');
  action('commit').disabled = !canGit || gitBusy || !paths.length || !$('commit-message').value.trim();
  action('push').disabled = !canGit || gitBusy;
  action('suggest').disabled = !canGit || !status.files?.length || gitBusy;
  action('refresh-git').disabled = !repoId;
  $('commit-message').disabled = !canGit;
  const file = status?.files?.find(f => f.path === diffPath);
  const reason = patch && !patch.reviewable ? (patch.reason || file?.reason || (file?.accepted ? '已接受的更改无法回退。' : '没有证据能确认这次更改来自工作台，无法回退。')) : '';
  $('review-reason').textContent = reason; $('review-reason').hidden = !reason;
  $('review-actions').hidden = !file;
  action('accept').disabled = gitBusy || !patch?.diff || !patch.token || !!file?.accepted;
  action('accept').textContent = file?.accepted ? '已接受' : '接受';
  action('reject').disabled = gitBusy || !patch?.diff || !patch.token || patch.reviewable !== true;
  action('reject').title = reason || '回退这项更改';
}
function renderGit() {
  const files = status?.files || [];
  $('branch').textContent = !repoId ? '未选择项目' : status?.isRepo === false ? '普通文件夹' : status?.branch || (statusError ? 'Git 状态不可用' : status ? '工作区' : '正在读取…');
  $('change-count').textContent = files.length;
  const box = $('changes');
  if (changed(box,[repoId,status,statusError,diffPath,[...gitDraft().choices]])) {
    const rows = files.map(f => {
      const row = el('div','change-row' + (f.path === diffPath ? ' active' : ''));
      const check = el('input'); check.type = 'checkbox'; check.checked = selectedFile(f);
      check.ariaLabel = check.title = '提交时包含 ' + f.path;
      check.onchange = () => { gitDraft().choices.set(f.path,check.checked); gitControls(); };
      const open = el('button','change-open'); open.title = '查看差异 · ' + f.path; open.ariaLabel = open.title;
      const name = el('span','ellip'); name.append(el('bdi','',f.path));
      open.append(el('span','',f.accepted ? '✓' : f.status || ''),name,el('span','add','+' + (f.added ?? 0)),el('span','del','−' + (f.deleted ?? 0)));
      open.onclick = () => run(() => loadDiff(f.path));
      row.append(check,open); return row;
    });
    box.replaceChildren(...rows);
    if (status?.isRepo === false) {
      box.append(el('p','empty-info','此文件夹尚未初始化 Git，可以直接聊天和处理文件。'),btn('打开项目以初始化 Git','secondary',() => browseDialog('repo',repo()?.path)));
    } else if (!rows.length) box.append(el('p','empty-info',statusError || (!repoId ? '打开项目后查看文件更改。' : status ? '工作区干净，没有待提交的更改。' : '正在读取更改…')));
  }
  $('diff-section').hidden = !diffPath;
  $('diff-title').textContent = diffPath;
  $('diff-mode-toggle').textContent = diffSideBySide ? '单栏' : '并排';
  if (diffPath && changed($('diff-body'),[diffPath,patch?.diff,diffError,diffSideBySide])) {
    const body = $('diff-body');
    if (!patch?.diff) body.replaceChildren(el('p','empty-info',diffError || (patch ? '没有可显示的文本差异。' : '正在读取差异…')));
    else if (diffSideBySide) {
      const table = el('div', 'diff-split');
      let oldNo = null, newNo = null;
      const lines = String(patch.diff).split(/\r?\n/);
      let i = 0;
      while (i < lines.length) {
        const line = lines[i];
        const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
        if (hunk) {
          oldNo = Number(hunk[1]); newNo = Number(hunk[2]);
          table.append(el('div', 'diff-line hunk diff-split-span', line));
          i++; continue;
        }
        if (line.startsWith('---') || line.startsWith('+++') || line.startsWith('diff ') || line.startsWith('index ')) { i++; continue; }
        if (line.startsWith('-') && oldNo !== null) {
          const dels = [], adds = [];
          while (i < lines.length && lines[i].startsWith('-')) dels.push({ no: oldNo++, text: lines[i++].slice(1) });
          while (i < lines.length && lines[i].startsWith('+')) adds.push({ no: newNo++, text: lines[i++].slice(1) });
          const max = Math.max(dels.length, adds.length);
          for (let k = 0; k < max; k++) {
            const left = dels[k], right = adds[k];
            const row = el('div', 'diff-split-row');
            const lcell = el('div', 'diff-cell ' + (left ? 'del' : 'empty'), left ? `${left.no}  ${left.text}` : ' ');
            const rcell = el('div', 'diff-cell ' + (right ? 'add' : 'empty'), right ? `${right.no}  ${right.text}` : ' ');
            row.append(lcell, rcell);
            table.append(row);
          }
          continue;
        }
        if (line.startsWith('+') && newNo !== null) {
          const row = el('div', 'diff-split-row');
          row.append(el('div', 'diff-cell empty', ' '), el('div', 'diff-cell add', `${newNo++}  ${line.slice(1)}`));
          table.append(row);
          i++; continue;
        }
        if (oldNo !== null && newNo !== null) {
          const text = line.startsWith(' ') ? line.slice(1) : line;
          const row = el('div', 'diff-split-row');
          row.append(el('div', 'diff-cell', `${oldNo++}  ${text}`), el('div', 'diff-cell', `${newNo++}  ${text}`));
          table.append(row);
        }
        i++;
      }
      body.replaceChildren(table);
    } else {
      const fragment = document.createDocumentFragment();
      let nextLine=null;
      const file=diffPath;
      for (const line of String(patch.diff).split(/\r?\n/)) {
        const type = line.startsWith('@@') ? 'hunk' : line.startsWith('+') ? 'add' : line.startsWith('-') ? 'del' : '';
        const hunk=/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
        if(hunk)nextLine=Number(hunk[1]);
        const row=el('div','diff-line '+type,line || ' ');
        if(!hunk&&nextLine!==null&&['+',' '].includes(line[0])) {
          const number=nextLine++;
          const comment=btn('评论第 '+number+' 行','line-comment',()=>commentProjectLine(commandContext,file,number));
          comment.textContent=String(number);row.prepend(comment);
        }
        fragment.append(row);
      }
      body.replaceChildren(fragment);
    }
  }
  gitControls();
}
async function gitAction(name, extra = {}) {
  const id = repoId, message = $('commit-message').value, d = gitDraft();
  await locked('git:' + id, async () => {
    try {
      const result = await api(name,{repoId:id,...extra});
      if (name === 'suggest') {
        if (d.message === message) { d.message = result.message; if (id === repoId) $('commit-message').value = d.message; }
      } else if (name === 'commit') {
        if (d.message === message) { d.message = ''; if (id === repoId) $('commit-message').value = ''; }
        toast('已提交所选文件');
      } else if (name === 'accept') { d.choices.set(extra.path,true); toast('已接受 ' + extra.path); }
      else if (name === 'reject') { d.choices.delete(extra.path); toast('已拒绝 ' + extra.path); }
      else if (name === 'push') toast('已推送到远端');
    } finally { if (repoId === id && name !== 'suggest') await loadGit(); }
  });
}
$('commit-message').oninput = () => { gitDraft().message = $('commit-message').value; gitControls(); };

function fitPrompt() {
  const area = $('prompt'); area.style.height = 'auto'; area.style.height = Math.max(24,area.scrollHeight) + 'px';
}
function addFile(path, d = draft()) {
  if (!path) return;
  const files = d.files;
  if (!files.includes(path)) files.push(path);
  if (d === draft()) { renderChips(); updateControls(); }
}
async function addImages(files, d = draft()) {
  d.reading++; updateControls();
  try {
    const images = await Promise.all([...files].filter(f => f.type.startsWith('image/')).map(file => new Promise((resolve,reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve({mimeType:file.type,data:reader.result.split(',')[1],name:file.name || '截图'});
      reader.onerror = () => reject(Error('图片读取失败 · ' + file.name));
      reader.readAsDataURL(file);
    })));
    d.images.push(...images);
  } finally {
    d.reading--;
    if (d === draft()) { renderChips(); updateControls(); }
  }
}
const annotationButton = $('annotate-selection');
let selectedPassage = null;
function hideAnnotationButton() {
  annotationButton.hidden = true;
  selectedPassage = null;
}
function findPassage() {
  const selection = window.getSelection();
  if (!selection.rangeCount || selection.isCollapsed || dialog.open) return hideAnnotationButton();
  const range = selection.getRangeAt(0);
  const node = range.commonAncestorContainer;
  const body = (node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement)?.closest('#messages .message > .user-bubble, #messages .message[data-role="text"] > .markdown');
  if (!body || (node.parentElement?.closest('.code-bar'))) return hideAnnotationButton();
  let quote = selection.toString();
  if ([...body.querySelectorAll('.code-bar')].some(bar => range.intersectsNode(bar))) {
    // Preserve rendered paragraph breaks and code indentation while omitting toolbar labels.
    const excerpt = el('div','annotation-excerpt');
    excerpt.append(range.cloneContents());
    excerpt.querySelectorAll('.code-bar').forEach(bar => bar.remove());
    document.body.append(excerpt);
    quote = excerpt.innerText;
    excerpt.remove();
  }
  if (!quote.trim()) return hideAnnotationButton();
  const rect = range.getBoundingClientRect();
  const bounds = $('conversation').getBoundingClientRect();
  if (rect.bottom < bounds.top || rect.top > bounds.bottom) return hideAnnotationButton();
  selectedPassage = {quote, speaker:body.classList.contains('user-bubble') ? '你' : 'Antigravity', owner:draft()};
  annotationButton.hidden = false;
  annotationButton.style.left = Math.max(6, Math.min(rect.left, innerWidth - annotationButton.offsetWidth - 6)) + 'px';
  annotationButton.style.top = (rect.top > annotationButton.offsetHeight + 8 ? rect.top - annotationButton.offsetHeight - 4 : rect.bottom + 4) + 'px';
}
document.addEventListener('selectionchange',findPassage);
$('conversation').addEventListener('scroll',hideAnnotationButton);
window.addEventListener('resize',hideAnnotationButton);
annotationButton.onmousedown = e => e.preventDefault();
annotationButton.onclick = () => {
  if (selectedPassage?.owner === draft()) editAnnotation(draft(),selectedPassage);
};
function editAnnotation(owner, passage, existing) {
  const {quote,speaker} = passage;
  hideAnnotationButton();
  const current = showDialog(existing ? '编辑批注' : '加批注');
  const form = el('form'), field = el('textarea','field'), label = el('label','field-label','你的批注');
  field.id = label.htmlFor = 'annotation-note';
  field.value = existing?.note || '';
  field.required = true;
  field.rows = 3;
  const actions = el('div','dialog-actions');
  actions.append(btn('取消','secondary',() => dialog.close()),el('button','primary','保存批注'));
  form.append(el('blockquote','annotation-quote',quote),label,field,actions);
  dialogBody.append(form);
  form.onsubmit = e => {
    e.preventDefault();
    const note = field.value.trim();
    if (!current() || owner !== draft() || !note) return;
    if (existing) existing.note = note;
    else owner.annotations.push({quote,speaker,note});
    dialog.close(); renderChips(); updateControls();
  };
  field.focus();
}
function renderAnnotations(d) {
  const list = $('annotations');
  list.hidden = !d.annotations.length;
  list.replaceChildren(...d.annotations.map((a,index) => {
    const row = el('div','annotation-row');
    const content = el('div','annotation-preview');
    content.append(el('small','ellip',a.speaker+' · '+a.quote),el('span','ellip',a.note));
    content.title = a.quote+'\n'+a.note;
    row.append(content,btn('编辑','text-button',() => editAnnotation(d,a,a)),btn('移除','text-button',() => {
      d.annotations.splice(index,1); renderChips(); updateControls();
    }));
    return row;
  }));
}
function annotatedText(message) {
  if (!message.annotations.length) return message.text;
  const entries = message.annotations.map((a,i) => {
    const quote = a.quote.split('\n').map(line => '> '+line).join('\n');
    return '批注 '+(i+1)+'（'+a.speaker+'的原文）\n'+quote+'\n我的批注：'+a.note;
  });
  return [...entries,message.text].filter(Boolean).join('\n\n');
}
async function addAttachments(files, d = draft()) {
  const list = [...files];
  const imgs = list.filter(f => f.type.startsWith('image/'));
  const others = list.filter(f => !f.type.startsWith('image/'));
  if (imgs.length) await addImages(imgs, d);
  if (!others.length) return;
  d.reading++; updateControls();
  const textExt = /\.(txt|md|markdown|json|js|mjs|cjs|ts|tsx|jsx|py|css|scss|html|htm|xml|svg|yml|yaml|toml|ini|env|csv|tsv|log|sql|sh|bash|zsh|ps1|cmd|bat|c|h|cpp|hpp|rs|go|java|kt|rb|php)$/i;
  try {
    const parsed = [];
    for (const file of others) {
      const mime = (file.type || '').toLowerCase();
      if (mime === 'application/pdf' || /\.pdf$/i.test(file.name)) {
        if (file.size > 14 * 1024 * 1024) { toast('PDF 过大（最大 14MB）：' + file.name); continue; }
        const data = await new Promise((resolve, reject) => {
          const r = new FileReader();
          r.onload = () => resolve(String(r.result).split(',')[1]);
          r.onerror = () => reject(Error('读取 PDF 失败 · ' + file.name));
          r.readAsDataURL(file);
        });
        parsed.push({ kind: 'pdf', name: file.name, mimeType: 'application/pdf', data });
      } else if (mime.startsWith('audio/') || /\.(wav|mp3|ogg|webm|m4a|flac|aac)$/i.test(file.name)) {
        if (file.size > 12 * 1024 * 1024) { toast('音频过大（最大 12MB）：' + file.name); continue; }
        const data = await new Promise((resolve, reject) => {
          const r = new FileReader();
          r.onload = () => resolve(String(r.result).split(',')[1]);
          r.onerror = () => reject(Error('读取音频失败 · ' + file.name));
          r.readAsDataURL(file);
        });
        parsed.push({ kind: 'audio', name: file.name, mimeType: mime || 'audio/mpeg', data });
      } else if (mime.startsWith('text/') || textExt.test(file.name)) {
        if (file.size > 512 * 1024) { toast('文本文件过大（超过 512KB，请用「添加文件」引用路径）：' + file.name); continue; }
        const text = await file.text();
        parsed.push({ kind: 'text', name: file.name, mimeType: mime || 'text/plain', text });
      } else {
        toast('暂不支持直接拖入「' + file.name + '」，请用「添加文件」按路径引用。');
      }
    }
    d.attachments ||= [];
    d.attachments.push(...parsed);
  } finally {
    d.reading--;
    if (d === draft()) { renderChips(); updateControls(); }
  }
}
function renderChips() {
  const d = draft(), chips = [];
  renderAnnotations(d);
  for (const [key,items] of [['files',d.files],['images',d.images],['attachments',d.attachments||[]]]) {
    items.forEach((value,index) => {
      const chip = el('span','chip');
      if (key === 'images') chip.append(preview('data:' + value.mimeType + ';base64,' + value.data));
      const name = typeof value === 'string' ? value : (key === 'attachments' ? ({pdf:'PDF',audio:'音频',text:'文本'}[value.kind] || '附件') + ' · ' + value.name : value.name);
      const label = el('span','ellip',name); label.title = typeof value === 'string' ? value : value.name;
      const remove = btn('移除 ' + name,'icon',() => { items.splice(index,1); renderChips(); updateControls(); },'close');
      chip.append(label,remove); chips.push(chip);
    });
  }
  $('attachments').replaceChildren(...chips); $('attachments').hidden = !chips.length;
}
let suggTicket = 0, suggTimer, suggestions = [], activeSuggestion = 0, suggestRange = null;
function hideSuggestions() {
  suggTicket++; clearTimeout(suggTimer); suggestions = []; suggestRange = null;
  $('suggestions').hidden = true; $('suggestions').replaceChildren();
}
function inputToken() {
  const area = $('prompt');
  if (area.selectionStart !== area.selectionEnd) return null;
  const left = area.value.slice(0,area.selectionStart);
  const match = /(?:^|\s)(@[^\s@]*)$/.exec(left) || /^(\s*\/[\w:-]*)$/.exec(left);
  if (!match) return null;
  const token = match[1].trimStart();
  return {start:left.length - token.length,end:left.length,token};
}
function commands() {
  const available = new Map();
  for (const c of thread?.commands || []) {
    const name = c.name?.replace(/^\//,'');
    if (name) available.set(name,c.description || '');
  }
  if(threadId)available.set('btw','原地浮层旁问 · 不新建对话、不打断主任务（若想直接引导，工作时直接发消息即可）');
  if (!available.has('review')) available.set('review','审查当前更改');
  if (!available.has('pr')) available.set('pr','准备拉取请求');
  if (!available.has('compact')) available.set('compact','压缩当前会话');
  for(const f of nativeFeatures)if(!available.has(f.name))available.set(f.name,'原生 CLI · '+f.label);
  available.set('quota','查看账号配额');
  available.set('account','切换 Google 账号');
  return [...available].map(([name,description]) => ({label:'/' + name,description}));
}
function suggestInput() {
  hideSuggestions();
  if (composing) return;
  const range = inputToken();
  if (!range) return;
  const ticket = suggTicket, query = range.token.slice(1), isFile = range.token.startsWith('@');
  if (isFile && !repoId) {
    $('suggestions').replaceChildren(btn('打开项目以引用文件','suggest-item',() => browseDialog(),'folder'));
    $('suggestions').hidden = false;
    return;
  }
  suggTimer = setTimeout(async () => {
    try {
      const items = isFile ? (await api('complete',{repoId,query})).paths.map(p =>
        typeof p === 'string' ? {label:p} : {label:p.path,directory:p.type === 'directory'}) :
        commands().filter(c => c.label.toLowerCase().startsWith('/' + query.toLowerCase()));
      if (ticket !== suggTicket || document.activeElement !== $('prompt')) return;
      suggestions = items; suggestRange = range; activeSuggestion = 0;
      const box = $('suggestions');
      box.replaceChildren(...items.map((item,i) => {
        const b = el('button','suggest-item' + (i === 0 ? ' active' : ''));
        b.append(glyph(isFile ? (item.directory ? 'folder' : 'file') : 'terminal'),el('span','',item.label));
        if (item.description) b.append(el('small','',item.description));
        b.onmousedown = e => e.preventDefault();
        b.onclick = () => chooseSuggestion(i);
        return b;
      }));
      if (!items.length) box.append(el('p','empty-info',isFile ? '没有匹配的文件' : '没有匹配的命令'));
      box.hidden = false;
    } catch (e) { if (ticket === suggTicket) toast(e.message); }
  },isFile ? 100 : 0);
}
function chooseSuggestion(index, activate = true) {
  const item = suggestions[index], range = suggestRange, area = $('prompt');
  if (!item || !range) return;
  const isFile = range.token.startsWith('@');
  if (isFile) addFile(item.label);
  area.setRangeText(isFile ? '' : item.label + ' ',range.start,range.end,'end');
  draft().text = area.value; hideSuggestions(); fitPrompt(); updateControls(); area.focus();
  if (activate && !draft().annotations.length && area.value.trim() === item.label && pageCommand(item.label) && !nativeFeatures.find(f=>f.name===item.label.slice(1))?.argument) run(() => sendMessage());
}
function shortcut(prefix) {
  const area = $('prompt');
  area.focus();
  if (prefix === '/') {
    area.setRangeText('/',0,area.value.startsWith('/') ? 1 : 0,'end');
  } else {
    const start = area.selectionStart;
    area.setRangeText(start && !/\s/.test(area.value[start-1]) ? ' @' : '@',start,area.selectionEnd,'end');
  }
  draft().text = area.value; fitPrompt(); updateControls(); suggestInput();
}
// A recognizer belongs to one editing session. Chrome may deliver results after abort().
function bindDictation() {
  const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  const field = $('prompt'), mic = $('dictation'), status = $('dictation-status'), consent = $('dictation-consent');
  let current = null, informed = false, listening = false, stopping = false;
  function show(message, active = false) {
    status.textContent = message;
    mic.setAttribute('aria-pressed', String(active));
    mic.title = mic.ariaLabel = active ? '停止听写' : '开始中文听写';
  }
  function reset(message = '') {
    const previous = current;
    current = null;
    stopping = false;
    consent.hidden = true;
    show(message);
    if (previous) { try { previous.abort(); } catch { /* Already ended. */ } }
  }
  function start() {
    consent.hidden = true;
    if (current) return;
    if (locks.has(draft()) || locks.has('command:' + draftKey())) { show('草稿正在提交，请稍后开始听写。'); return; }
    const owner = draft();
    let recognition;
    try {
      recognition = new Recognition();
      current = recognition;
      recognition.lang = 'zh-CN';
      recognition.continuous = true;
      recognition.interimResults = false;
      listening = false;
      stopping = false;
      let nextFinal = 0, heard = false;
      const valid = () => current === recognition && draft() === owner;
      recognition.onstart = () => {
        if (!valid() || stopping) return;
        listening = true;
        show('正在听写中文，点麦克风停止。', true);
      };
      recognition.onresult = event => {
        if (!valid()) return;
        let text = '';
        for (let i = Math.max(nextFinal, event.resultIndex); i < event.results.length; i++) {
          const result = event.results[i];
          if (!result.isFinal) break;
          nextFinal = i + 1;
          text += result[0].transcript;
        }
        if (!text) return;
        heard = true;
        field.setRangeText(text, field.selectionStart, field.selectionEnd, 'end');
        field.dispatchEvent(new Event('input', { bubbles: true }));
      };
      recognition.onerror = event => {
        if (!valid()) return;
        current = null;
        const messages = {
          'not-allowed':'麦克风权限未获准。请在浏览器地址栏的站点设置中允许麦克风，再重试。',
          'service-not-allowed':'浏览器不允许使用语音识别服务，请检查浏览器设置。',
          'audio-capture':'未能使用麦克风，请检查输入设备和系统麦克风权限。',
          'network':'无法连接浏览器的语音识别服务。请检查网络后重试。',
          'no-speech':'没有听清语音，点麦克风可以重试。',
          'aborted':'听写已取消。',
          'language-not-supported':'浏览器的语音服务不支持中文听写。'
        };
        show(messages[event.error] || '听写失败，请重新开始或使用键盘输入。');
      };
      recognition.onend = () => {
        if (!valid()) return;
        current = null;
        show(heard ? '听写已停止，文字可继续编辑。' : '听写已停止，未收到转写文字。');
      };
      show('正在启动听写，请按浏览器提示允许麦克风。', true);
      field.focus();
      recognition.start();
    } catch (e) {
      current = null;
      show(e.name === 'NotAllowedError' ? '麦克风权限未获准，请检查浏览器站点设置。' : '无法启动听写，请检查麦克风和浏览器权限。');
    }
  }
  function toggle() {
    if (current) {
      if (!listening) { reset('已取消启动听写。'); return; }
      if (stopping) { reset('听写已停止。'); return; }
      stopping = true;
      show('正在接收最后一句，再点麦克风可取消等待。', true);
      try { current.stop(); } catch { reset('听写已停止。'); }
      return;
    }
    if (!window.isSecureContext) { show('请通过 localhost 或 HTTPS 打开工作台后使用麦克风。'); return; }
    if (!Recognition) { show('此浏览器不支持语音听写，可以使用 Chrome 或继续键盘输入。'); return; }
    if (!consent.hidden) { reset(); return; }
    if (informed) { start(); return; }
    show('浏览器可能将麦克风音频发送给其语音识别服务。转写文字会填入当前草稿。');
    consent.hidden = false;
  }
  mic.onclick = toggle;
  $('dictation-start').onclick = () => { informed = true; start(); };
  $('dictation-dismiss').onclick = () => { reset(); field.focus(); };
  window.addEventListener('pagehide', () => reset());
  return reset;
}
const resetDictation = bindDictation();
$('prompt').oninput = () => { restoreOnLoad = null; draft().text = $('prompt').value; fitPrompt(); updateControls(); suggestInput(); };
$('prompt').onclick = suggestInput;
let composing = false;
$('prompt').addEventListener('compositionstart',() => { resetDictation(); composing = true; hideSuggestions(); });
$('prompt').addEventListener('compositionend',() => { composing = false; suggestInput(); });
$('prompt').onkeydown = e => {
  if (composing || e.isComposing || e.keyCode === 229 || e.repeat && e.key === 'Enter') return;
  if (!$('suggestions').hidden) {
    if (e.key === 'Escape') { e.preventDefault(); hideSuggestions(); return; }
    if (suggestions.length && ['ArrowDown','ArrowUp'].includes(e.key)) {
      e.preventDefault();
      activeSuggestion = (activeSuggestion + (e.key === 'ArrowUp' ? -1 : 1) + suggestions.length) % suggestions.length;
      [...$('suggestions').children].forEach((b,i) => b.classList.toggle('active',i === activeSuggestion));
      $('suggestions').children[activeSuggestion].scrollIntoView({block:'nearest'}); return;
    }
    if (suggestions.length && !e.shiftKey && ['Tab','Enter'].includes(e.key)) { e.preventDefault(); chooseSuggestion(activeSuggestion, e.key === 'Enter'); return; }
  }
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault(); if (!$('send').disabled) run(()=>sendMessage((e.ctrlKey||e.metaKey)&&thread?.busy?'queue':'steer'));
  }
};
$('prompt').onpaste = e => {
  const files = [...e.clipboardData.items].filter(i => i.kind === 'file' && i.type.startsWith('image/')).map(i => i.getAsFile()).filter(Boolean);
  if (files.length) { e.preventDefault(); run(() => addImages(files)); }
};
let imageTarget;
$('image-input').onchange = () => { const files = [...$('image-input').files]; $('image-input').value = ''; run(() => addImages(files,imageTarget)); };
$('attachment-input').onchange = () => { const files = [...$('attachment-input').files]; $('attachment-input').value = ''; run(() => addAttachments(files,imageTarget)); };
$('composer').ondragover = e => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); $('composer').classList.add('dragging'); } };
$('composer').ondragleave = e => { if (!$('composer').contains(e.relatedTarget)) $('composer').classList.remove('dragging'); };
$('composer').ondrop = e => {
  e.preventDefault(); $('composer').classList.remove('dragging');
  if (e.dataTransfer.files.length) run(() => addAttachments(e.dataTransfer.files));
};
async function sendMessage(delivery='steer') {
  resetDictation();
  const owner = repoId, key = draftKey(), d = draft(), model = effectiveModel();
  let id = threadId;
  const command = !d.annotations.length && pageCommand(d.text);
  if (!composing && command) {
    const original = d.text;
    hideSuggestions();
    const commandLock = 'command:' + key;
    if (locks.has(commandLock)) return;
    const accepted = await locked(commandLock, () => openFeature(command.name, command.args));
    if (accepted !== false && d.text === original) {
      d.text = '';
      if (draft() === d) { $('prompt').value = ''; fitPrompt(); updateControls(); }
    }
    return;
  }
  if ($('send').disabled || composing || (!thread?.busy && !model && !/^!\s*\S/.test(d.text.trim()))) return;
  if (!d.annotations.length && !d.files.length && !d.images.length && /^!\s*\S/.test(d.text.trim())) {
    const cmdText = d.text.trim().slice(1).trim();
    const original = d.text;
    await locked(d, async () => {
      d.text = ''; hideSuggestions(); $('prompt').value = ''; fitPrompt(); updateControls();
      try {
        if (!id) {
          const modeChoice = execModeSettings(execModeOf(d.settings));
          ({id} = await api('newThread',{repoId:owner,model:model||state.defaultModel,...modeChoice}));
          const active = draft() === d;
          moveDraft(key,id,d);
          if (active) select(owner,id,false);
          stateChanged();
        }
        await api('runShell', { id, command: cmdText });
      } catch (e) {
        d.text = original;
        if (d === draft()) { $('prompt').value = d.text; fitPrompt(); }
        throw e;
      } finally { if (id && id === threadId) await loadThread(); if (owner) loadGit(); }
    });
    return;
  }
  const slash=/^\/([\w-]+)(?:\s+([\s\S]*))?$/.exec(d.text.trim());
  if(!d.annotations.length && slash?.[1]==='btw' && id) {
    if(!slash[2]?.trim()||d.images.length||d.files.length)throw Error('请在 /btw 后写下要旁问的文字。');
    const original=d.text;
    await locked(d,async()=>{
      await api('threadLibrary',{operation:'asideInline',id,text:slash[2]});
      if(d.text===original){ d.text=''; if(draft()===d){ $('prompt').value=''; fitPrompt(); updateControls(); } }
      await loadThread();
    });
    return;
  }
  if (!d.annotations.length && !owner && /^\s*\/(review|pr)(?:\s|$)/i.test(d.text)) { browseDialog('files'); return; }
  const settings = {...d.settings};
  if (id && !thread?.busy && model && model !== thread?.model) settings.model = model;
  const original = {text:d.text,files:d.files,images:d.images,attachments:d.attachments||[],annotations:d.annotations};
  await locked(d, async () => {
    d.text = ''; d.files = []; d.images = []; d.attachments = []; d.annotations = [];
    hideSuggestions(); $('prompt').value = ''; fitPrompt(); renderChips(); updateControls();
    try {
      if (!id) {
        const modeChoice = execModeSettings(execModeOf(settings));
        ({id} = await api('newThread',{repoId:owner,model,...modeChoice}));
        delete settings.model; delete settings.mode; delete settings.auto;
        const active = draft() === d;
        moveDraft(key,id,d);
        if (active) select(owner,id,false);
        stateChanged();
      }
      if (!thread?.busy && Object.keys(settings).length) {
        await api('configure',{id,...settings});
        d.settings = {};
      }
      await api('send',{id,delivery,text:annotatedText(original),files:original.files,images:original.images.map(({mimeType,data}) => ({mimeType,data})),attachments:original.attachments});
    } catch (e) {
      d.text = [original.text,d.text].filter(Boolean).join('\n');
      d.files = [...new Set([...original.files,...d.files])]; d.images.unshift(...original.images);
      d.attachments.unshift(...original.attachments);
      d.annotations.unshift(...original.annotations);
      if (d === draft()) { $('prompt').value = d.text; fitPrompt(); renderChips(); }
      throw e;
    } finally { if (id && id === threadId) await loadThread(); }
  });
}
async function stop() {
  const id = threadId;
  await locked('stop:' + id, async () => { await api('stop',{id}); if (id === threadId) await loadThread(); });
}
async function confirmPlan() {
  if ($('plan-actions').hidden || action('confirm-plan').disabled) return;
  return confirmVersionedPlan(commandContext);
}

const dialog = $('dialog'), dialogBody = $('dialog-body');
let dialogEpoch = 0;
function showDialog(title) {
  const ticket = ++dialogEpoch;
  $('dialog-title').textContent = title; dialogBody.replaceChildren();
  if (!dialog.open) dialog.showModal();
  return () => dialog.open && ticket === dialogEpoch;
}
dialog.addEventListener('close',() => { if (!dialog.open) dialogEpoch++; });
function dialogError(text) {
  let p = dialogBody.querySelector('.dialog-error');
  if (!p) { p = el('p','dialog-error'); p.setAttribute('role','alert'); dialogBody.append(p); }
  p.textContent = text;
}
function formDialog({title,label,value = '',confirm,submit}) {
  const current = showDialog(title), form = el('form'), field = el('input','field');
  field.type = 'text'; field.value = value; field.required = true; field.id = 'dialog-field';
  const caption = el('label','field-label',label); caption.htmlFor = field.id;
  const actions = el('div','dialog-actions'), ok = el('button','primary',confirm);
  actions.append(btn('取消','secondary',() => dialog.close()),ok); form.append(caption,field,actions);
  form.onsubmit = async e => {
    e.preventDefault(); if (!field.value.trim() || ok.disabled) return;
    ok.disabled = true;
    try { await submit(field.value.trim()); if (current()) dialog.close(); }
    catch (err) { if (current()) dialogError(err.message); else toast(err.message); }
    finally { ok.disabled = false; }
  };
  dialogBody.append(form); field.focus(); field.select();
}
async function openRewindDialog(messageId) {
  if (!threadId || !messageId) return;
  const id = threadId;
  const current = showDialog('回退到此处（检查点）');
  dialogBody.append(el('p', 'empty-info', '正在比对检查点与工作区改动…'));
  try {
    const info = await api('checkpointPreview', { id, messageId });
    if (!current()) return;
    dialogBody.replaceChildren();
    dialogBody.append(el('p', '', `将回退这条消息及之后的 ${info.dropCount} 条对话记录，并把你的原话放回输入框方便改写重发。`));
    if (info.changedFiles?.length) {
      dialogBody.append(el('h3', 'command-group', `自检查点以来变动的文件（${info.changedFiles.length} 个）`));
      const ul = el('ul', 'rewind-files');
      for (const f of info.changedFiles) {
        ul.append(el('li', 'mono', (f.action === 'delete' ? '删除新建 · ' : '还原修改 · ') + f.path));
      }
      dialogBody.append(ul);
    } else if (info.fileReason) {
      dialogBody.append(el('p', 'empty-info', info.fileReason));
    } else if (info.hasFileSnapshot) {
      dialogBody.append(el('p', 'empty-info', '工作区文件自该检查点以来没有变化。'));
    }
    const acts = el('div', 'dialog-actions');
    const doRewind = async restoreFiles => {
      for (const b of acts.querySelectorAll('button')) b.disabled = true;
      try {
        const res = await api('checkpointRewind', { id, messageId, restoreFiles });
        if (current()) dialog.close();
        if (id === threadId && res.promptText) {
          draft().text = res.promptText;
          $('prompt').value = res.promptText;
          fitPrompt(); updateControls(); $('prompt').focus();
        }
        toast(restoreFiles ? `已回退 ${res.droppedMessages} 条记录并还原 ${res.restoredFiles} 个文件` : `已回退 ${res.droppedMessages} 条对话记录`);
        await commandContext.reload();
      } catch (e) {
        if (current()) dialogError(e.message); else toast(e.message);
      } finally {
        for (const b of acts.querySelectorAll('button')) b.disabled = false;
      }
    };
    acts.append(btn('取消', 'secondary', () => dialog.close()), btn('仅回退对话', 'secondary', () => doRewind(false)));
    if (info.canRestoreFiles && info.changedFiles.length) {
      acts.append(btn('回退对话 + 还原文件', 'primary', () => doRewind(true)));
    }
    dialogBody.append(acts);
  } catch (e) {
    if (current()) { dialogBody.replaceChildren(); dialogError(e.message); }
  }
}
function rename(t) {
  formDialog({title:'重命名会话',label:'会话名称',value:t.title,confirm:'保存',
    submit:async title => { await api('rename',{id:t.id,title}); await loadState(); }});
}
function confirmReject() {
  const id = repoId, path = diffPath, token = patch?.token;
  if (!token) return;
  const current = showDialog('拒绝文件更改'), buttons = el('div','dialog-actions');
  dialogBody.append(el('p','','将撤销「' + path + '」的这次更改。'),buttons);
  buttons.append(btn('取消','secondary',() => dialog.close()),btn('拒绝更改','primary',async () => {
    if (id !== repoId) { dialog.close(); return; }
    try { await gitAction('reject',{path,token}); if (current()) dialog.close(); }
    catch (e) { if (current()) dialogError(e.message); else toast(e.message); }
  }));
}
async function historyDialog(id) {
  const current = showDialog('导入 agy 原有会话');
  dialogBody.append(el('p','empty-info','正在读取本地历史会话…'));
  try {
    const {sessions} = await api('history',{repoId:id});
    if (!current()) return;
    const list = el('div','entries');
    for (const s of sessions) {
      const sessionId = s.id || s.sessionId;
      if (!sessionId) continue;
      list.append(btn(s.title || sessionId,'path-entry',async () => {
        for (const b of list.children) b.disabled = true;
        try {
          const result = await api('importThread',{repoId:id,sessionId});
          if (current()) { dialog.close(); select(id,result.id); }
          await loadState();
        } catch (e) { if (current()) dialogError(e.message); else toast(e.message); }
        finally { for (const b of list.children) b.disabled = false; }
      },'history'));
    }
    dialogBody.replaceChildren(list.childElementCount ? list : el('p','empty-info',id?'这个项目没有可导入的会话。':'还没有在普通聊天目录里保存的原生对话。'));
  } catch (e) { if (current()) { dialogBody.replaceChildren(); dialogError(e.message); } }
}
async function openProject(path, init = false, purpose = 'repo') {
  const oldRepo = repoId, oldThread = threadId, source = draftKey(), d = draft(), selection = epochs.selection;
  if (locks.has(d) || locks.has('plan:' + threadId) || locks.has('config:' + threadId)) {
    throw Error('正在处理当前消息，请稍后再打开项目。');
  }
  await locked('open-project',async () => {
    const joining = !oldRepo && !!oldThread;
    const body = {path,init};
    if (joining) body.threadId = oldThread;
    const result = await api('openRepo',body);
    if (epochs.selection !== selection) { stateChanged(); return; }
    const same = oldRepo === result.repoId;
    const carryDraft = !oldRepo && !oldThread && (hasDraft(d) || purpose !== 'repo' || !!result.file);
    const target = joining || same ? oldThread : carryDraft ? '' : threadsOf(result.repoId)[0]?.id || '';
    if (carryDraft) moveDraft(source,draftKey(result.repoId,target),d);
    select(result.repoId,target);
    if (result.file) addFile(result.file);
    if (purpose === 'build') await configure({mode:'build'});
    if (same && init) await loadGit();
    await loadState();
  });
}
function browseDialog(purpose = 'repo', start, target = draft()) {
  restoreOnLoad = null;
  const attaching = purpose === 'attach';
  const title = {attach:'添加文件',build:'选择项目以进入构建',files:'选择项目以使用项目文件'};
  const current = showDialog(title[purpose] || '打开项目');
  let folder, parent, navTicket = 0, writing = false;
  const line = el('form','path-line'), input = el('input','field');
  input.type = 'text'; input.placeholder = '输入文件夹路径'; input.ariaLabel = '文件夹路径';
  const up = btn('上一级','icon',() => navigate(parent),'up');
  const go = el('button','secondary','前往'); line.append(up,input,go);
  line.onsubmit = e => { e.preventDefault(); run(() => navigate(input.value.trim())); };
  const entries = el('div','entries'), buttons = el('div','dialog-actions');
  const initLabel = el('label','field-label'), init = el('input'); init.type = 'checkbox';
  initLabel.append(init,document.createTextNode(' 在此目录初始化 Git 仓库'));
  const mkdir = btn('新建文件夹','secondary',() => {
    formDialog({title:'新建文件夹',label:'文件夹名称',confirm:'创建',submit:async name => {
      const created = await api('mkdir',{path:folder,name});
      browseDialog(purpose,created.path,target);
    }});
  });
  const open = btn('打开此目录','primary',() => choose(folder,false));
  buttons.append(mkdir); if (!attaching) buttons.append(open);
  if (!attaching && !repoId && threadId) dialogBody.append(el('p','empty-info','当前聊天会接入所选项目，消息记录会保留。'));
  if (!attaching && !repoId && state.repos.length) {
    const known = el('details'), list = el('div','entries');
    known.append(el('summary','field-label','已打开的项目'),list);
    for (const r of state.repos) list.append(btn(r.name,'path-entry',() => choose(r.path,false),'folder'));
    dialogBody.append(known);
  }
  dialogBody.append(line,entries); if (!attaching) dialogBody.append(initLabel); dialogBody.append(buttons);
  async function choose(path,isFile) {
    if (!path || writing || !current()) return;
    if (attaching) { addFile(path,target); dialog.close(); $('prompt').focus(); return; }
    writing = true; open.disabled = true;
    try {
      await openProject(path,!isFile && path === folder && init.checked,purpose);
      if (current()) { dialog.close(); $('prompt').focus(); }
    } catch (e) { if (current()) dialogError(e.message); else toast(e.message); }
    finally { writing = false; open.disabled = !folder; }
  }
  async function navigate(path) {
    const ticket = ++navTicket;
    up.disabled = open.disabled = mkdir.disabled = true; init.checked = false;
    entries.replaceChildren(el('p','empty-info','正在读取…')); dialogError('');
    try {
      const info = await api('browse',path ? {path} : {});
      if (!current() || ticket !== navTicket) return;
      folder = info.path; parent = info.parent; input.value = folder || '';
      up.disabled = !folder; mkdir.disabled = open.disabled = !folder;
      init.disabled = !folder;
      entries.replaceChildren(...info.entries.map(e => btn(e.name,'path-entry',
        () => e.kind === 'file' ? choose(e.path,true) : navigate(e.path),
        e.kind === 'drive' ? 'disk' : e.kind === 'file' ? 'file' : 'folder')));
      if (!entries.childElementCount) entries.append(el('p','empty-info','文件夹为空'));
    } catch (e) {
      if (current() && ticket === navTicket) {
        entries.replaceChildren(); folder = ''; up.disabled = false; parent = '';
        dialogError(e.message);
      }
    }
  }
  run(() => navigate(start));
}
function menuAt(anchor, items) {
  const menu = $('menu');
  const point = Array.isArray(anchor) ? anchor : [anchor.getBoundingClientRect().left,anchor.getBoundingClientRect().bottom + 3];
  menu.replaceChildren(...items.map(([name,fn,checked]) => {
    const item = btn(name,'menu-item',() => { menu.hidden = true; if (!Array.isArray(anchor)) anchor.focus({preventScroll:true}); return fn(); });
    item.setAttribute('role',checked == null ? 'menuitem' : 'menuitemradio');
    if (checked != null) item.setAttribute('aria-checked',String(checked));
    return item;
  }));
  menu.hidden = false;
  menu.style.left = Math.max(4,Math.min(point[0],innerWidth - menu.offsetWidth - 5)) + 'px';
  menu.style.top = Math.max(4,Math.min(point[1],innerHeight - menu.offsetHeight - 5)) + 'px';
  menu.firstElementChild?.focus();
}
document.addEventListener('pointerdown',e => {
  if (!e.target.closest('#menu')) $('menu').hidden = true;
  if (!e.target.closest('#suggestions,#prompt')) hideSuggestions();
});
document.addEventListener('keydown',e => {
  if (e.key === 'Escape') {
    $('menu').hidden=true;hideSuggestions();
    if(dialog.open){e.preventDefault();dialog.close();}
    else if(thread?.aside && threadId){e.preventDefault();run(async()=>{await api('threadLibrary',{operation:'closeAside',id:threadId});await loadThread();});}
    else showDrawer();
  }
});
const aliases = new Map(Object.entries({
  quota:'usage',login:'account','switch-account':'account',settings:'config',switch:'resume',conversation:'resume',
  branch:'fork',undo:'rewind',quit:'exit',new:'clear',cs:'codesearch',search:'codesearch',
}));
function pageCommand(text) {
  const match = /^\/([\w:-]+)(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (!match) return null;
  const typed = match[1].toLowerCase(), name = aliases.get(typed) || typed;
  // ACP commands belong to this conversation and stream through its existing message channel.
  const conversational = ['plan','compact','btw','review','pr','goal','grill-me','learn','run-workflow','agy-customizations','antigravity-guide'];
  if (['review','pr'].includes(name) || (name === 'btw' && threadId && match[2]) ||
      ((!nativeFeatures.some(f => f.name === name) || conversational.includes(name)) &&
        (thread?.commands || []).some(c => c.name.replace(/^\//,'') === typed))) return null;
  return {name,args:match[2]?.trim() || ''};
}
async function openFeature(typed, args = '') {
  const name = aliases.get(typed) || typed;
  if (['logout','account'].includes(name)) return showAccountSwitch(commandContext);
  const feature = nativeFeatures.find(f => f.name === name) || {name,label:'/' + name};
  if (name === 'clear' && !args) { newThread(repoId); return; }
  if (name === 'rename' && threadId) {
    const selected = state.threads.find(t => t.id === threadId);
    if (!args) return rename(selected);
    await api('rename',{id:threadId,title:args});
    await loadState(); return;
  }
  if (name === 'resume' && !args) return historyDialog(repoId);
  if (['help','context','usage'].includes(name)) return showQuery(commandContext,feature,args);
  if (name === 'mcp' && !args) {
    return openConnectorHub(commandContext, 'installed');
  }
  if (['model','effort'].includes(name)) {
    if ($('model').disabled) throw Error('当前无法更改模型，请等工作台就绪或当前任务完成。');
    const model = effectiveModel();
    if (args) {
      const value = args.trim().toLowerCase();
      const group = modelGroups().find(g => name === 'effort'
        ? g.variants.some(v => v.id === model)
        : g.base.toLowerCase() === value || g.name.toLowerCase() === value || g.variants.some(v => v.id === value));
      let variant;
      if (name === 'effort') {
        if (group?.variants.length === 1) throw Error('这个型号的思考强度固定。');
        variant = group?.variants.find(v => v.available && v.effort === value);
      } else {
        const exact = state.models.find(v => v.id.toLowerCase() === value || v.name.toLowerCase() === value);
        variant = exact ? (exact.available && exact) : chooseFamily(group,state.models.find(v => v.id === model));
      }
      if (!variant) throw Error('这项设置不可用。输入 /' + name + ' 查看本机可选项。');
      await configure({model:variant.id});
      toast('已选择 ' + variant.name);
      return;
    }
    if (name === 'effort' && !model) throw Error('请先选择可用的模型。');
    const d = commandContext.dialog(name === 'model' ? '选择模型' : '选择思考强度');
    const selection = epochs.selection;
    for (const group of modelGroups()) {
      if (name === 'effort' && !group.variants.some(v => v.id === model)) continue;
      d.body.append(el('h3','',group.name));
      for (const v of group.variants) {
        const option = btn((v.id === model ? '✓ ' : '') + (effortLabels[v.effort] || v.effort || v.name) + (group.variants.length === 1 ? '（固定）' : '') + (v.available ? '' : '（不可用）'),'path-entry',async () => {
          if (selection !== epochs.selection) { d.close(); return; }
          await configure({model:v.id}); d.close();
        });
        option.disabled = !v.available || (name === 'effort' && group.variants.length === 1);
        d.body.append(option);
      }
    }
    return;
  }
  return showCommandPanel(commandContext,feature,args);
}
const commandContext={
  features:nativeFeatures,openFeature,
  api, get:()=>({state,thread,repo:repo(),repoId,threadId,model:requestedModel()}),select,
  reload:async()=>{await loadState();await Promise.all([threadId&&loadThread(),repoId&&loadGit()]);},
  dialog:title=>{const current=showDialog(title);return {body:dialogBody,current,close:()=>{if(current())dialog.close();}};},
  async restorePrompt(payload,{send=false}={}) {
    const id=threadId;await loadThread();
    if(!id||threadId!==id||thread?.id!==id)throw Error('已切换会话，请在新分支里继续');
    resetDictation();
    const d=draft();d.text=payload.text||'';d.files=[...(payload.files||[])];d.images=[...(payload.images||[])];
    $('prompt').value=d.text;renderChips();fitPrompt();updateControls();$('prompt').focus();
    if(send){if($('send').disabled)throw Error('草稿已保留，请检查会话状态后发送');await sendMessage();}
  },
  toast,insert:text=>{
    const input=$('prompt');input.setRangeText(text,input.selectionStart,input.selectionEnd,'end');input.dispatchEvent(new Event('input'));input.focus();
  },
};
terminalDock = createTerminalDock(commandContext);
function allCommands() {
  return [
    {id:'new-chat',label:'新聊天',group:'工作台',run:()=>newThread(null)},
    {id:'toggle-terminal',label:'展开/收起内置终端',group:'工作台',shortcut:'Ctrl+`',run:()=>terminalDock.toggle()},
    {id:'open-project',label:'打开项目或选择文件',group:'工作台',run:()=>browseDialog('repo',repo()?.path)},
    {id:'import-chat',label:'导入原生对话历史',group:'对话',run:()=>historyDialog(repoId)},
    ...memoryCommands(commandContext),...remoteCommands(commandContext),...meshCommands(commandContext),...connectorCommands(commandContext),...customizationCommands(commandContext),...cliCommands(commandContext),...childCommands(commandContext),...attentionCommands(commandContext),...scheduleCommands(commandContext),...sessionCommands(commandContext),...threadCommands(commandContext),...projectCommands(commandContext),
  ];
}
function openPalette() {palette(commandContext,allCommands());}
function runCommand(id) {
  const command=allCommands().find(c=>c.id===id);
  if(command && (typeof command.enabled!=='function'||command.enabled()))return command.run();
}
document.addEventListener('keydown',e=>{
  if(e.isComposing||e.altKey||!(e.ctrlKey||e.metaKey))return;
  if(e.key.toLowerCase()==='k'){e.preventDefault();openPalette();}
  if(e.key==='`' || e.code==='Backquote'){e.preventDefault();run(()=>terminalDock.toggle());}
  if(e.shiftKey&&e.key.toLowerCase()==='f'){e.preventDefault();run(()=>runCommand('thread.search'));}
  if(e.key==='ArrowUp'&&document.activeElement===$('prompt')&&thread){e.preventDefault();run(()=>runCommand('input-history'));}
});
const actions = {
  'memory-hub':()=>openMemoryHub(commandContext),
  'remote-modal':()=>openRemoteControlModal(commandContext),
  'remote-toggle':()=>locked('remote-toggle',async()=>{
    const enable = !state.remote?.enabled;
    await api('remote', enable ? { op: 'enable', tunnel: true } : { op: 'disable' });
    await loadState();
    if (enable) { toast('已开启远程控制，正在准备扫码链接…'); await openRemoteControlModal(commandContext); }
    else toast('已关闭远程控制并断开所有远程手机');
  }),
  'remote-logout':async()=>{
    await api('remote/logout',{});
    location.replace('/login');
  },
  'switch-account':()=>openFeature('account'),
  'parent-thread':()=>{const p=parentThreadOf(threadId);if(p)select(p.repoId,p.threadId);},
  'spawn-child':()=>openSpawnChildDialog(commandContext),
  'cross-send':()=>openCrossSendDialog(commandContext),
  palette:openPalette,'queue-list':()=>runCommand('session-queue'),'queue-send':()=>sendMessage('queue'),
  'browse-repo':() => browseDialog('repo',repo()?.path), history:() => historyDialog(repoId),
  'toggle-terminal':()=>terminalDock.toggle(),
  'customizations':()=>openCustomizationsHub(commandContext,'rules'),
  'connector-hub':()=>openConnectorHub(commandContext,'market'),
  'toggle-diff-mode':()=>{ diffSideBySide = !diffSideBySide; renderGit(); },
  'ask-diff-ai':()=>{
    if (!diffPath || !patch?.diff) return;
    commandContext.insert(`请帮我审查文件 \`${diffPath}\` 的以下改动，指出潜在问题并给出改进建议：\n\`\`\`diff\n${String(patch.diff).slice(0, 12000)}\n\`\`\`\n`);
  },
  'mcp-options':()=>openConnectorHub(commandContext,'installed'),
  'manage-cli':()=>runCommand('cli-tools'),'attention':()=>runCommand('attention-inbox'),'search-chats':()=>runCommand('thread.search'),'new-chat':() => newThread(null),'new-thread':() => newThread(repoId),'confirm-plan':confirmPlan,
  'show-context':() => runCommand('session-activity'),
  'compact-context':async () => {
    if (!threadId || thread?.busy) return;
    await api('send', { id: threadId, text: '/compact' });
    toast('已发送压缩上下文指令（/compact）');
    await loadThread();
  },
  projects:() => togglePane('projects'), inspector:() => togglePane('inspector'), 'close-drawer':() => showDrawer(),
  theme:() => menuAt($('theme-button'),Object.entries(appearances).map(([key,label]) =>
    [label,() => { theme(key); save('theme',key); },document.documentElement.dataset.appearance === key])),
  welcome:loadThread,
  attach:() => menuAt(action('attach'),[
    ['添加本地文件路径',() => browseDialog(repoId ? 'attach' : 'files',repo()?.path)],
    ['添加截图',() => { imageTarget = draft(); $('image-input').click(); }],
    ['添加 PDF / 音频 / 文本文件',() => { imageTarget = draft(); $('attachment-input').click(); }],
    ['新建嵌套子会话（可指定模型）',() => openSpawnChildDialog(commandContext)],
    ['发消息给其他对话',() => openCrossSendDialog(commandContext)],
    ['插入提示词模板',() => openCustomizationsHub(commandContext,'snippets')],
    ['@ 引用项目文件',() => repoId ? shortcut('@') : browseDialog('files')],['/ 选择命令',() => shortcut('/')],
  ]),
  send:() => sendMessage('steer'), stop,
  'refresh-git':loadGit,'close-diff':() => { clearDiff(); renderGit(); },
  accept:() => gitAction('accept',{path:diffPath,token:patch?.token}),reject:confirmReject,
  suggest:() => { const paths = selectedPaths(); return gitAction('suggest',paths.length ? {paths} : {}); },
  commit:() => gitAction('commit',{message:$('commit-message').value.trim(),paths:selectedPaths()}),
  push:() => gitAction('push'),dismiss:() => dialog.close(),'clear-toast':() => { $('toast').hidden = true; },
};
document.addEventListener('click',e => {
  const name = e.target.closest('[data-action]')?.dataset.action;
  if (actions[name]) run(actions[name]);
});

// A burst of invalidations shares one read. A notification during a read schedules a follow-up.
function invalidator(read) {
  let pending = false, scheduled = false;
  function invalidate() {
    pending = true;
    if (scheduled) return;
    scheduled = true;
    setTimeout(async () => {
      pending = false;
      try { await read(); } catch (e) { toast(e.message); }
      finally { scheduled = false; if (pending) invalidate(); }
    },90);
  }
  return invalidate;
}
const stateChanged = invalidator(loadState), gitChanged = invalidator(loadGit), threadChanged = invalidator(loadThread);
function synchronize() { stateChanged(); if (repoId) gitChanged(); if (threadId) threadChanged(); }
const refreshUsageAfterTurn = watchSidebarUsage(api);
let events = null, eventsReconnectTimer = null;
function connectEvents() {
  clearTimeout(eventsReconnectTimer);
  if (events) { try { events.close(); } catch {} }
  const source = new EventSource('/api/events');
  events = source;
  source.onopen = () => {
    $('live-dot').classList.add('live'); $('live-label').textContent = '实时连接'; synchronize();
  };
  source.onerror = () => {
    $('live-dot').classList.remove('live'); $('live-label').textContent = '等待重新连接';
    if (source.readyState === EventSource.CLOSED) {
      clearTimeout(eventsReconnectTimer);
      eventsReconnectTimer = setTimeout(() => { if (events === source) connectEvents(); }, 2000);
    }
  };
  source.onmessage = e => {
    let notice;
    try { notice = JSON.parse(e.data); } catch { return; }
    desktopNotice(notice,id=>{const t=state.threads.find(t=>t.id===id);if(t)select(t.repoId,t.id);});
    if (notice.kind === 'finished') refreshUsageAfterTurn();
    if (notice.kind === 'remote') { stateChanged(); notifyRemoteModal(); }
    if (notice.kind === 'memory') { stateChanged(); notifyMemoryModal(); }
    if (['state','approval','permissionChanged','finished'].includes(notice.kind)) stateChanged();
    if (notice.kind === 'thread' && (!notice.threadId || notice.threadId === threadId)) threadChanged();
    if (notice.kind === 'repo' && (!notice.repoId || notice.repoId === repoId)) gitChanged();
  };
}
connectEvents();
function resumeLiveConnection() {
  if (!events || events.readyState !== EventSource.OPEN) connectEvents();
  synchronize();
}
window.addEventListener('focus',synchronize);
window.addEventListener('online',resumeLiveConnection);
document.addEventListener('visibilitychange',()=>{ if (!document.hidden) resumeLiveConnection(); });
$('prompt').value=draft().text;
renderChips(); renderConversation(); renderGit(); run(loadState);
