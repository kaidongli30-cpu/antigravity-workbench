import test from 'node:test';
import assert from 'node:assert/strict';
import {parseModels, defaultModel, requireModel, applyModel, confirmModel} from '../lib/model-catalog.mjs';
import {sampleModels} from '../fixtures/models.mjs';

const rows = sampleModels();
const table = rows.map(m => m.id + '\t' + m.name).join('\r\n');
test('only CLI rows are selectable; a family or exact allowlist narrows the catalog', () => {
  const found = parseModels('Fetching available models...\r\n' + table);
  assert.equal(found.length,10);
  assert.equal(found.filter(m=>m.available).length,10);
  assert.equal(defaultModel(found),'gemini-3.8-flash-low');
  const allowed = parseModels(table,'gemini-4-hydrogen, claude-sonnet-4-6,gemini-3.8-flash-medium');
  assert.equal(allowed.filter(m=>m.available).length,6);
  assert.throws(()=>requireModel(allowed,'gemini-3.8-flash-low'),/不可用/);
  assert.throws(()=>requireModel(allowed,'gemini-4-neon-high'),/不可用/);
  assert.equal(defaultModel(parseModels(table,'')),'');
  assert.equal(defaultModel(found.filter(m=>!m.id.includes('flash'))),'gemini-4-hydrogen-high');
  const future = parseModels('new-ultra\tNew (Ultra)\nnew-standard\tNew (Standard)');
  assert.equal(future[0].effort,'ultra');
  assert.equal(future[1].base,'new');
});

function peer() {
  const info={models:{availableModels:rows.map(r=>({modelId:r.id}))}};
  const calls=[];
  const groups=new Map();
  for(const r of rows) {
    const split=rows.filter(m=>m.base===r.base).length>1;
    const key=split ? r.base : r.id;
    if (!groups.has(key)) groups.set(key,[]);
    if (split) groups.get(key).push(r.effort);
  }
  function report(model, effort) {
    const option=(id,currentValue,values)=>({id,currentValue,options:values.map(value=>({value}))});
    info.configOptions=[option('model',model,[...groups.keys()])];
    const tiers=groups.get(model);
    if(tiers.length) info.configOptions.push(option('thought_level',effort ?? tiers[0],tiers));
  }
  report('gemini-4-hydrogen','high');
  return {info, calls, async configure(id,value) {
    calls.push([id,value]);
    if(id==='model') report(value); else report(info.configOptions[0].currentValue,value);
  }};
}
test('new or restored sessions confirm every exact choice, including fixed GPT Medium and both Claude Thinking models',async () => {
  const agent=peer();
  for(const r of [...rows,...rows.toReversed()]) {
    await applyModel(agent,agent.info,r);
    confirmModel(agent.info,r.id);
  }
  assert.ok(agent.calls.some(([id,v])=>id==='thought_level' && v==='xhigh'));
  assert.ok(agent.calls.some(([id,v])=>id==='model' && v==='gpt-oss-120b-medium'));
});
test('reject a retired ID, a missing tier, an ignored switch or a late model change before dispatch',async () => {
  const agent=peer(), hydrogen=rows.find(r=>r.effort==='xhigh');
  agent.info.models.availableModels=[];
  await assert.rejects(applyModel(agent,agent.info,hydrogen),/没有提供/);
  assert.equal(agent.calls.length,0);
  delete agent.info.models;
  agent.info.configOptions[1].options = [{value:'high'}];
  await assert.rejects(applyModel(agent,agent.info,hydrogen),/没有提供/);
  const unconfirmed=peer();
  await assert.rejects(applyModel({configure:async()=>{}},unconfirmed.info,hydrogen),/未确认/);
  await applyModel(unconfirmed,unconfirmed.info,hydrogen);
  await unconfirmed.configure('thought_level','low');
  assert.throws(()=>confirmModel(unconfirmed.info,hydrogen.id),/未确认/);
});
test('legacy ACP selects only the exact advertised ID, and detects a contradictory acknowledgement',async () => {
  const r=rows.at(-1), info={models:{currentModelId:'old',availableModels:[{modelId:r.id}]}};
  await assert.rejects(applyModel({setModel:async()=>{}},info,r),/未确认/);
  await applyModel({setModel:async id=>{info.models.currentModelId=id;}},info,r);
  confirmModel(info,r.id);
});
