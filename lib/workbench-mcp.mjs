import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const bridgeUrl = process.env.WORKBENCH_BRIDGE_URL;
const bridgeToken = process.env.WORKBENCH_BRIDGE_TOKEN;
const callerThreadId = process.env.WORKBENCH_THREAD_ID || '';

async function callBridge(op, payload = {}) {
  if (!bridgeUrl || !bridgeToken) throw new Error('Workbench bridge environment is not configured.');
  const res = await fetch(bridgeUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-workbench-bridge-token': bridgeToken,
    },
    body: JSON.stringify({ op, threadId: callerThreadId, payload }),
  });
  const data = await res.json().catch(() => ({ error: 'Invalid JSON response from workbench bridge' }));
  if (!res.ok || data.error) throw new Error(data.error || `Bridge HTTP ${res.status}`);
  return data;
}

const tools = [
  {
    name: 'workbench_post_update',
    description: '在执行多步骤任务途中或收到用户新消息/中途引导时，立即向当前工作台对话实时输出 1~2 句简短大白话进度播报（如确认理解、阶段进展、重要发现或下一步动作），让用户边看你工作边跟进。不要用此工具替代整轮结束时的最终汇报。',
    inputSchema: {
      type: 'object',
      properties: {
        message: { type: 'string', description: '要实时展示给用户的 1~2 句简短大白话进度播报（最多 4000 字）' },
      },
      required: ['message'],
    },
  },
  {
    name: 'workbench_list_models',
    description: '列出当前本地工作台可用的所有精确模型 ID（例如 gemini-4-hydrogen-medium、gemini-4-neon-high 等），在派发子会话前用来挑选精确型号。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'workbench_list_threads',
    description: '列出工作台中的所有对话（包含 ID、标题、模型、父子嵌套关系和是否正在忙碌），用于查看现有子会话或查找要通信的目标对话。',
    inputSchema: {
      type: 'object',
      properties: {
        parentThreadId: { type: 'string', description: '可选：只列出某个父对话下的直接子会话' },
      },
    },
  },
  {
    name: 'workbench_spawn_child',
    description: '在当前对话下创建一个嵌套子会话（Nested Session），可指定精确模型（如 gemini-4-hydrogen-medium 或简称 hydrogen）并立刻派发任务。子会话会显示在工作台侧栏树中，用户可随时点进去看进度或插话；完成后默认会自动汇报给父对话。',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '子会话标题，简短清晰（如：Hydrogen 执行单元测试）' },
        prompt: { type: 'string', description: '要派发给子会话执行的完整任务指令' },
        model: { type: 'string', description: '可选：目标模型 ID 或简称（如 gemini-4-hydrogen-medium、hydrogen、carbon、neon），省略则沿用父对话模型' },
        role: { type: 'string', description: '可选：角色标签（如 执行员、代码审查、研究员）' },
        mode: { type: 'string', enum: ['build', 'accept-edits', 'plan'], description: '可选：执行模式，默认继承父对话' },
        notifyParent: { type: 'boolean', description: '子会话完成后是否自动把结果汇报给父对话（默认 true）' },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'workbench_send_message',
    description: '向工作台里的任意另一条对话（父对话、子会话、同级子会话或另一个独立顶层对话）发送消息。如果对方正在运行，默认以温柔引导（steer）方式送入，不会暴力打断对方。',
    inputSchema: {
      type: 'object',
      properties: {
        targetThreadId: { type: 'string', description: '目标对话的 ID（可从 workbench_list_threads 或 spawn 返回值获取）' },
        message: { type: 'string', description: '要发送的消息内容' },
        delivery: { type: 'string', enum: ['steer', 'queue'], description: '对方忙碌时的投递方式：steer（默认，温柔引导）或 queue（排队等对方本轮结束）' },
      },
      required: ['targetThreadId', 'message'],
    },
  },
  {
    name: 'workbench_read_thread',
    description: '读取指定对话的当前运行状态、子会话列表和最近若干条消息记录，用来跟进进度或查看详细产出。',
    inputSchema: {
      type: 'object',
      properties: {
        threadId: { type: 'string', description: '要读取的对话 ID' },
        limit: { type: 'number', description: '返回最近多少条消息（默认 10，最大 40）' },
      },
      required: ['threadId'],
    },
  },
  {
    name: 'workbench_stop_thread',
    description: '停止指定子会话或目标对话当前正在执行的任务。',
    inputSchema: {
      type: 'object',
      properties: {
        threadId: { type: 'string', description: '要停止的对话 ID' },
      },
      required: ['threadId'],
    },
  },
];

const opMap = {
  workbench_post_update: 'postUpdate',
  workbench_list_models: 'listModels',
  workbench_list_threads: 'listThreads',
  workbench_spawn_child: 'spawnChild',
  workbench_send_message: 'sendMessage',
  workbench_read_thread: 'readThread',
  workbench_stop_thread: 'stopThread',
};

const server = new Server(
  { name: 'antigravity-workbench-mesh', version: '1.0.0' },
  { capabilities: { tools: {} } }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));

server.setRequestHandler(CallToolRequestSchema, async req => {
  const op = opMap[req.params.name];
  if (!op) throw new Error('未知的工作台工具：' + req.params.name);
  try {
    const result = await callBridge(op, req.params.arguments || {});
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
  } catch (err) {
    return {
      isError: true,
      content: [{ type: 'text', text: err?.message || String(err) }],
    };
  }
});

await server.connect(new StdioServerTransport());
