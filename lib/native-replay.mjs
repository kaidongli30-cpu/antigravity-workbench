import { createHash } from 'node:crypto';

// ACP streams the entire saved conversation on load. Capture a stable boundary
// before giving it to the terminal, so returning never duplicates old messages.
export function captureReplay() {
  const items=[], tools=new Map();
  let current;
  return {
    items,
    update(u) {
      const type={user_message_chunk:'user',agent_message_chunk:'text',agent_thought_chunk:'thought'}[u.sessionUpdate];
      if(type && u.content?.type==='text') {
        if(current?.type!==type) {current={type,text:''};items.push(current);}
        current.text+=u.content.text;
      } else if(type==='user' && u.content?.type==='image') {
        if(current?.type!=='user') {current={type,text:''};items.push(current);}
        current.imageCount=(current.imageCount||0)+1;
      } else if(['tool_call','tool_call_update'].includes(u.sessionUpdate)) {
        current=null;
        let tool=tools.get(u.toolCallId);
        if(!tool){tool={type:'tool',text:''};tools.set(u.toolCallId,tool);items.push(tool);}
        if(u.title||u.name)tool.title=u.title||u.name;
        if(u.status)tool.status=u.status;
        if(u.rawInput!==undefined)tool.input=u.rawInput;
        if(u.rawOutput!==undefined||u.content?.length)tool.output=u.rawOutput??u.content;
      }
    },
  };
}
export function replayKey(item) {
  return createHash('sha256').update(JSON.stringify(item)).digest('base64url');
}
