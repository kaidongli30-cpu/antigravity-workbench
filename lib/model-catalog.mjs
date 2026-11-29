// agy models prints one selectable native display name per exact ID.
export const flashLow = 'gemini-3.8-flash-low';

export function parseModels(output, allowlist) {
  const allowed = allowlist === undefined ? null : new Set(allowlist.split(',').map(id => id.trim()).filter(Boolean));
  const rows = new Map();
  for (const line of output.split(/\r?\n/)) {
    const match = /^([^\s]+)\t+([^\t\x00-\x1f]+)$/.exec(line.trim());
    if (!match) continue;
    const [, id, name] = match;
    // The label and ID must agree. In particular "(Thinking)" is a model name.
    const tier = / \(([\w-]+)\)$/.exec(name);
    const suffix = tier?.[1].toLowerCase();
    const effort = suffix && id.endsWith('-' + suffix) && suffix !== 'thinking' ? suffix : '';
    const base = effort ? id.slice(0, -effort.length - 1) : id;
    if (rows.has(id) && rows.get(id).name !== name) throw Error('agy 返回了重复的型号 ID：' + id);
    rows.set(id, {id, name, base, family:effort ? name.slice(0, tier.index) : name, effort,
      available:allowed === null || allowed.has(id) || allowed.has(base)});
  }
  return [...rows.values()];
}

export function defaultModel(rows) {
  return (rows.find(m => m.available && m.id === flashLow) || rows.find(m => m.available))?.id ?? '';
}

export class ModelSelectionError extends Error {}

export function requireModel(rows, id) {
  const model = rows.find(m => m.id === id && m.available);
  if (!model) throw new ModelSelectionError(id ? '所选型号当前不可用，请手动更换模型：' + id : '当前没有可用型号，请刷新模型列表。');
  return model;
}

export const optionValues = option => (option?.options || []).flatMap(group => group.options || [group]);
const option = (info, id) => info.configOptions?.find(o => o.id === id || o.category === id);
export function reportedSelection(options = []) {
  const info = {configOptions:options};
  const selected = id => {
    const control = option(info, id);
    if (typeof control?.currentValue !== 'string') return null;
    const value = control.currentValue;
    return {value, name:optionValues(control).find(o => o.value === value)?.name || value};
  };
  return {model:selected('model'), effort:selected('thought_level')};
}

export function confirmModel(info, id) {
  const {model, effort} = reportedSelection(info.configOptions);
  const actual = model ? (effort ? model.value + '-' + effort.value : model.value) : info.models?.currentModelId;
  if (actual !== id) throw new ModelSelectionError('agy 未确认所选型号或思考强度：' + id);
}

export async function applyModel(agent, info, selection) {
  const {id, base, effort} = selection;
  const models = info.models?.availableModels;
  if (models && !models.some(m => m.modelId === id)) throw new ModelSelectionError('当前 ACP 会话没有提供型号 ' + id + '，请手动更换模型。');
  const control = option(info, 'model');
  const has = (opt, value) => optionValues(opt).some(o => o.value === value);
  async function set(key, value) {
    const opt = option(info, key);
    if (!has(opt, value)) throw new ModelSelectionError('当前 ACP 会话没有提供所选型号或思考强度：' + id);
    if (opt.currentValue !== value) await agent.configure(opt.id, value);
    if (option(info, key)?.currentValue !== value) throw new ModelSelectionError('agy 未确认所选型号或思考强度：' + id);
  }
  // A fixed variant (e.g. GPT-OSS Medium) is itself the ACP model option.
  if (has(control, id)) {
    await set('model', id);
  } else if (effort && has(control, base)) {
    await set('model', base);
    // Changing the family replaces the effort control and its allowed values.
    await set('thought_level', effort);
    if (option(info, 'model')?.currentValue !== base) throw new ModelSelectionError('agy 在切换强度时改变了型号：' + id);
  } else if (!control && models?.some(m => m.modelId === id)) {
    if (info.models.currentModelId !== id) await agent.setModel(id);
    if (info.models.currentModelId !== id) throw new ModelSelectionError('agy 未确认所选型号：' + id);
  } else throw new ModelSelectionError('当前 ACP 会话没有提供所选型号：' + id);
}
