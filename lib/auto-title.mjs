import { mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Agent } from './acp.mjs';
import { applyModel, requireModel } from './model-catalog.mjs';

const ignoredIssuePrefixes = new Set([
  'UTF', 'HTTP', 'HTTPS', 'SHA', 'AES', 'TLS', 'SSL', 'ISO', 'RFC', 'GPT', 'IPV',
  'WIN', 'IOS', 'USB', 'RTX', 'GTX', 'CPU', 'GPU', 'RAM', 'SSD', 'PDF', 'PNG',
  'JPG', 'WAV', 'MP', 'BGE', 'API', 'SDK', 'CLI', 'MCP', 'LLM', 'DPO', 'ASR', 'TTS',
]);

const readOnlyLinearTools = /^(RetrieveEntities|SearchEntities|ListIssues|ListProjects|ListTeams|ListCycles|ListDocuments|QueryIssueActivity|QueryProjectActivity)$/i;

export function extractLinearIssueIds(text = '') {
  const seen = new Set();
  const out = [];
  const re = /\b([A-Z]{2,8}-\d{1,6})\b/g;
  let m;
  while ((m = re.exec(String(text || '')))) {
    const id = m[1];
    const prefix = id.split('-')[0];
    if (ignoredIssuePrefixes.has(prefix) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= 4) break;
  }
  return out;
}

export function pickHeliumModel(models = []) {
  const avail = (models || []).filter(m => m?.available);
  return avail.find(m => /^gemini-.*helium-low$/i.test(m.id))
    || avail.find(m => /helium/i.test(m.id) && m.effort === 'low')
    || avail.find(m => /helium/i.test(m.id) && m.effort === 'medium')
    || avail.find(m => /helium/i.test(m.id) || /helium/i.test(m.name || ''))
    || null;
}

export function isAllowedTitleToolPermission(params, { allowLinear = false } = {}) {
  if (!allowLinear) return false;
  const call = params?.toolCall || {};
  const raw = call.rawInput || {};
  const serverName = String(raw.ServerName || raw.serverName || '').toLowerCase();
  const toolName = String(raw.ToolName || raw.toolName || '');
  if (call.name === 'call_mcp_tool' && serverName === 'linear' && readOnlyLinearTools.test(toolName)) {
    return true;
  }
  if (/^MCP Tool (RetrieveEntities|SearchEntities|ListIssues|ListProjects)$/i.test(String(call.title || '')) && (!serverName || serverName === 'linear')) {
    return true;
  }
  return false;
}

export function sanitizeGeneratedTitle(raw = '') {
  const lines = String(raw || '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean);
  if (!lines.length) return '';
  let candidate = lines.at(-1);
  candidate = candidate
    .replace(/^#+\s*/, '')
    .replace(/^(?:对话标题|任务标题|标题|Title)\s*[:：]\s*/i, '')
    .replace(/^\*{1,2}(.+?)\*{1,2}$/, '$1')
    .replace(/^[「『"“'‘《【]+/, '')
    .replace(/[。！!？?；;，,」』"”'’》】]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!candidate || candidate.length < 2) return '';
  if (/^(?:好的|收到|当然|抱歉|无法|对不起)/.test(candidate)) return '';
  return candidate.slice(0, 42).trim();
}

export function buildTitlePrompt({ text, issueIds = [], projectName = '' }) {
  const snippet = String(text || '').trim().slice(0, 1800);
  const rules = [
    '你是对话标题生成器。根据下面用户发来的第一条消息，提炼一个简短清晰的中文对话标题（6 到 22 个字）。',
    '规则：',
  ];
  if (issueIds.length) {
    rules.push(`1. 消息里提到了 Linear 工单号 ${issueIds.join('、')}，请先调用只读 Linear 工具 RetrieveEntities（ServerName="linear", ToolName="RetrieveEntities"）查出工单真实标题，再把工单号与核心主题合成为标题（例如：${issueIds[0]} · 凛祢个人背景）。`);
  } else {
    rules.push('1. 不要调用任何工具，直接概括这条消息的核心意图或任务主题。');
  }
  rules.push('2. 只输出最终标题这一行纯文本：不要引号、不要前缀、不要解释、不要末尾句号。');
  if (projectName) rules.push(`3. 当前所在项目：${projectName}（仅作背景参考，标题不必硬塞项目名）。`);
  rules.push('', '用户第一条消息：', snippet);
  return rules.join('\n');
}

export class AutoTitler {
  #inFlight = new Set();
  #activeAgents = new Set();
  #closed = false;

  constructor({
    store,
    chats,
    notify = () => {},
    models,
    withAccess = work => work(),
    AgentType = Agent,
    timeoutMs = 30_000,
    workDir = path.join(os.tmpdir(), 'antigravity-workbench-titler'),
  } = {}) {
    this.store = store;
    this.chats = chats;
    this.notify = notify;
    this.models = models;
    this.withAccess = withAccess;
    this.AgentType = AgentType;
    this.timeoutMs = timeoutMs;
    this.workDir = workDir;
  }

  schedule({ threadId, text, initialTitle, projectName = '' }) {
    if (this.#closed || !threadId || !text || this.#inFlight.has(threadId)) return null;
    this.#inFlight.add(threadId);
    const task = Promise.resolve()
      .then(() => this.withAccess(() => this.#run({ threadId, text, initialTitle, projectName })))
      .catch(() => {})
      .finally(() => { this.#inFlight.delete(threadId); });
    return task;
  }

  async #run({ threadId, text, initialTitle, projectName }) {
    if (this.#closed) return null;
    const allModels = await this.models();
    const helium = pickHeliumModel(allModels);
    if (!helium) return null;

    mkdirSync(this.workDir, { recursive: true });
    const issueIds = extractLinearIssueIds(text);
    const allowLinear = issueIds.length > 0;
    const promptText = buildTitlePrompt({ text, issueIds, projectName });

    let reply = '';
    const agent = new this.AgentType({
      cwd: this.workDir,
      args: ['acp'],
      promptTimeoutMs: this.timeoutMs,
      onUpdate: u => {
        if (u.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text') {
          reply += u.content.text;
        }
      },
      onPermission: async params => {
        if (isAllowedTitleToolPermission(params, { allowLinear })) {
          const allow = (params.options || []).find(o => o.kind?.startsWith('allow'));
          if (allow) return { outcome: 'selected', optionId: allow.optionId };
        }
        return { outcome: 'cancelled' };
      },
      onExit: () => {},
    });

    this.#activeAgents.add(agent);
    try {
      const info = await agent.open();
      if (this.#closed) return null;
      await applyModel(agent, info, requireModel(allModels, helium.id));
      if (this.#closed) return null;
      await agent.prompt([{ type: 'text', text: promptText }]);
    } finally {
      this.#activeAgents.delete(agent);
      try { await agent.close(); } catch {}
    }

    if (this.#closed) return null;
    const nextTitle = sanitizeGeneratedTitle(reply);
    if (!nextTitle) return null;

    // Only apply if thread still exists and user has not manually renamed it meanwhile
    let current;
    try { current = this.store.thread(threadId); } catch { return null; }
    if (!current || (initialTitle && current.title !== initialTitle)) return null;
    if (current.title === nextTitle) return nextTitle;

    this.store.set(threadId, { title: nextTitle });
    this.notify({ kind: 'state', threadId });
    this.chats?.change?.(threadId);
    return nextTitle;
  }

  close() {
    this.#closed = true;
    for (const agent of this.#activeAgents) {
      try { agent.close(); } catch {}
    }
    this.#activeAgents.clear();
  }
}
