const assert = require('node:assert/strict');
const ws=new WebSocket('ws://127.0.0.1:48621/ws');
const timer=setTimeout(()=>{ws.close();throw Error('Timed out waiting for Android host')},5000);
ws.onopen=()=>ws.send(JSON.stringify({t:'hello',fromName:'Test device'}));
ws.onmessage=({data})=>{
  assert.equal(typeof data,'string');
  const result=JSON.parse(data);
  assert.equal(result.t,'auth_deny');
  assert.match(result.reason,/screen capture/);
  clearTimeout(timer);
  console.log('PASS Android rejected session with capture off');
  ws.close();
};
