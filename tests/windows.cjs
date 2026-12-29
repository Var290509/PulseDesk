const {spawn,execFileSync}=require('node:child_process');
const {chromium}=require('playwright-core');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const adb=(...args)=>execFileSync(path.resolve('_toolchain/android/sdk/platform-tools/adb.exe'),['-s','emulator-5580',...args],{maxBuffer:10e6});
const screen=name=>fs.writeFileSync('tests/'+name+'.png',adb('exec-out','screencap','-p'));
const tap=(x,y)=>adb('shell','input','tap',String(x),String(y));
async function until(check,timeout=7500) {
  const start=Date.now();
  do {
    if(await check())return;
    await wait(100);
  }while(Date.now()-start < timeout);
  throw Error('Timed out: '+check);
}
const smart=data=>'pd1:'+Buffer.from(JSON.stringify({v:1,name:'Test desktop',os:'windows',...data})).toString('base64url');
async function test(mode) {
  let relay,host,browser,log='';
  try {
    const port=48772;
    const relayUrl='ws://127.0.0.1:'+port+'/relay';
    const health=async()=>await (await fetch('http://127.0.0.1:'+port+'/health')).json();
    const startRelay=async()=>{
      relay=spawn(process.execPath,['server/relay-server.js'],{env:{...process.env,HOST:'127.0.0.1',PORT:String(port)}});
      relay.stderr.pipe(process.stderr);
      await new Promise((res,rej)=>{relay.stdout.once('data',res);relay.once('exit',rej)});
    }
    if(mode==='relay')await startRelay();
    const reject=mode==='id-reject';
    const byId=mode==='id-phone'||mode==='id-host'||reject;
    if (byId) {
      assert.match(process.argv[3]||'',/^[1-9]\d{8}$/);
      assert.equal(adb('emu','avd','name').toString().split('\n')[0].trim(),'PulseDesk_API34');
    }
    host=spawn('tests/work/Host.exe',[mode==='link'?'touch':reject?'id-phone':mode,byId?process.argv[3]:relayUrl],{windowsHide:true});
    host.stdout.on('data',d=>log+=d.toString());
    host.stderr.pipe(process.stderr);
    await until(()=>log.includes('READY'));
    const [,p,id,tok,pin]=log.split(/\s+/);
    const direct='ws://127.0.0.1:'+p+'/ws';
    if(byId) await until(()=>log.includes('ONLINE'),19000);
    if(mode==='phone'||mode==='id-phone'||reject){
      assert.equal(adb('emu','avd','name').toString().split('\n')[0].trim(),'PulseDesk_API34');
      await until(()=>log.includes('PENDING'),23000);
      await wait(800);
      if(byId){
        adb('shell','uiautomator','dump','/sdcard/request.xml');
        const xml=adb('shell','cat','/sdcard/request.xml').toString();
        assert(xml.includes(id.match(/.{3}/g).join(' ')) && xml.includes('Internet ID'), 'Unexpected caller');
        const label=reject?'Reject':'Accept Session';
        const button=xml.split('<node ').find(x=>x.includes('text="'+label+'"'));
        assert(button,'Approval control missing');
        const [x,y,r,b]=button.match(/bounds="([^"]+)"/)[1].match(/\d+/g).map(Number);
        tap((x+r)>>1,(y+b)>>1);
        if(reject) {
          await until(()=>log.includes('Access Denied'),6000);
          assert(!log.includes('WEBRTC')&&!log.includes('INPUT_SENT'));
          console.log('PASS Android rejected the Windows ID request before streaming');
          return;
        }
      }else tap(755,1446);
      await until(()=>log.includes('INPUT_SENT'),13000);
      await wait(1500);
      if(byId) assert(log.includes('WEBRTC'));
      screen(byId?'id-windows-to-android':'windows-to-android');
      console.log('PASS EXE decoded Android screen and sent click and text, inspect '+(byId?'id-':'')+'windows-to-android.png');
      return;
    }
    if(mode==='native'){
      await until(()=>log.includes('BRIDGE'),18000);
      assert(!log.includes('FAILED'));
      await wait(1200);
      console.log('PASS Native Windows WebView2 loaded, Desk ID matches host');
      return;
    }
    if(mode==='touch'||mode==='link'||mode==='id-host'){
      assert.equal(adb('emu','avd','name').toString().split('\n')[0].trim(),'PulseDesk_API34');
      adb('shell','am','force-stop','com.pulsedesk.app');
      adb('shell','am','start','-n','com.pulsedesk.app/.MainActivity');
      await wait(2800);
      tap(325,490);
      await wait(850);
      if (mode==='link') {
        const link=smart({id,tok,routes:['ws://10.0.2.2:'+p+'/ws']});
        for(const piece of link.match(/.{1,18}/g)) {
          adb('shell','input','text',piece);
          await wait(180);
        }
      } else adb('shell','input','text',byId?id:'10.0.2.2:'+p);
      await wait(450);
      adb('shell','input','keyevent','4');
      await wait(600);
      tap(865,500);
      await wait(1800);
      if(mode==='touch') {
        adb('shell','input','text',pin);
        await wait(500);
        adb('shell','input','keyevent','66');
      }
      try { await until(()=>log.includes('CLIENT'),byId?21000:7500); }
      catch(e) {
        screen('connect-error');
        console.log(adb('shell','logcat','-d','-t','180','chromium:I','*:S').toString().slice(-700));
        throw e;
      }
      if(byId) assert(log.includes('ACCEPTED'),'Approval missing');
      if (mode==='link') console.log('PASS Smart Link from APK to EXE');
      await wait(2000);
      host.stdin.write('focus\n');
      await until(()=>log.includes('TARGET'),1500);
      tap(540,1138);
      await until(()=>log.includes('CLICK'),2200);
      console.log('PASS Android APK touch reached Windows textbox');
      log='';
      host.stdin.write('focus\n');
      await until(()=>log.includes('FOCUS'),1500);
      tap(225,2048);
      await wait(950);
      adb('shell','input','text','Pulse42');
      await until(()=>log.includes('TYPED'),2500);
      console.log('PASS Android APK typed Pulse42 in Windows textbox');
      if(byId) {
        await wait(1000);
        screen('id-android-to-windows');
      }
      return;
    }
    await until(async()=> (await health()).onlineHosts===1);
    browser=await chromium.launch({channel:'chrome',headless:true});
    const page=await browser.newPage({viewport:{width:1180,height:740}});
    const errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    await page.goto('http://127.0.0.1:'+p+'/');
    const connect=async(routes,relays=[])=>{
      await page.fill('#remoteTargetInput',smart({id,tok,routes,relays}));
      await page.click('#btnConnect');
      await page.waitForSelector('#sessionOverlay',{state:'hidden',timeout:12000});
      assert.equal(await page.innerText('#sbViewOnlyBtn'),'View Only');
      assert(await page.isDisabled('#sbViewOnlyBtn'));
      assert(await page.isDisabled('#sbFilesBtn'));
      assert(await page.locator('canvas#remoteCanvas').evaluate(c=>c.width>320&&c.height>200));
      await page.waitForFunction(()=>/\d+ms/.test(document.getElementById('sbRtt').textContent));
      console.log('PASS decoded Windows screen, view-only enforced,',await page.innerText('#sbRouteLabel'),await page.innerText('#sbRtt'));
    };
    await connect([direct]);
    await page.click('#sbDisconnectBtn');
    await connect(['ws://127.0.0.1:1/ws',relayUrl],[relayUrl]);
    assert.equal(await page.innerText('#sbRouteLabel'),'Relay');
    await page.click('#sbStatsBtn');
    await page.click('#stForceReroute');
    await page.waitForSelector('#sessionOverlay',{state:'hidden'});
    await until(async()=>(await health()).activeSessions===1);
    console.log('PASS forced reroute, 1 active relay session');
    await new Promise(resolve=>{relay.once('exit',resolve);relay.kill()});
    await page.waitForSelector('#sessionOverlay.active',{timeout:5000});
    await wait(1300);
    await startRelay();
    await page.waitForSelector('#sessionOverlay',{state:'hidden',timeout:16000});
    await until(async()=>(await health()).activeSessions===1);
    assert.equal(await page.innerText('#sbRouteLabel'),'Relay');
    console.log('PASS automatic recovery from relay termination and restart');
    await page.click('#sbDisconnectBtn');
    await until(async()=>(await health()).activeSessions===0);
    console.log('PASS relay cleanup');
    assert.deepEqual(errors,[]);
  } finally {
    console.log(log.split(/\r?\n/).filter(line=>line&&!line.startsWith('READY')&&line!=='PENDING').slice(-12));
    if(mode==='touch'||mode==='link'||mode==='id-host'){
      adb('shell','am','force-stop','com.pulsedesk.app');
    }
    if(host)host.stdin.end('stop\n');
    if(browser)await browser.close();
    if(relay)relay.kill();
  }
}
test(process.argv[2]||'relay').catch(e=>{console.error(e);process.exitCode=1});
