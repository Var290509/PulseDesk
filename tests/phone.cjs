// Only for the disposable PulseDesk_API34 emulator with the default Pixel 4 display.
const {chromium} = require('playwright-core');
const {execFileSync} = require('node:child_process');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const adb = (...args) => execFileSync(path.resolve('_toolchain/android/sdk/platform-tools/adb.exe'), ['-s','emulator-5580', ...args],{maxBuffer: 10e6});
const phone = name => fs.writeFileSync('tests/'+name+'.png',adb('exec-out','screencap','-p'));
const wait = ms => new Promise(r=>setTimeout(r,ms));
(async()=>{
  assert.equal(adb('emu','avd','name').toString().split(/\r?\n/)[0].trim(),'PulseDesk_API34');
  const browser = await chromium.launch({channel:'chrome',headless:true});
  try {
    const page=await browser.newPage({viewport:{width:1152,height:784}});
    page.on('pageerror',err=>console.error(err.message));
    await page.goto('file:///'+path.resolve('shared-ui/index.html').replaceAll('\\','/'));
    await page.fill('#remoteTargetInput','127.0.0.1:48621');
    await page.click('#btnConnect');
    await page.waitForFunction(()=>document.querySelector('#overlayTitle').textContent.includes('Waiting for Approval'),null,{timeout:6000});
    await wait(650);
    phone('request');
    if (process.argv.length < 4) return;
    adb('shell','input','tap',process.argv[2],process.argv[3]);
    await page.waitForSelector('#sessionOverlay',{state:'hidden',timeout:8000});
    const screen=page.locator('#remoteCanvas');
    const box=await screen.boundingBox();
    console.log('Screen decoded',await screen.evaluate(c=>[c.width,c.height]),'access',await page.innerText('#sbViewOnlyBtn'));
    await wait(600);
    await screen.screenshot({path:'tests/android-stream.png'});
    await page.mouse.click(box.x+box.width*.30,box.y+box.height*.219);
    await wait(900);
    await page.click('#sbKeysBtn');
    await page.fill('#sendTextInput','PulseDesk Test');
    await page.click('#btnSendText');
    await page.click('#drawerCloseBtn');
    await wait(1100);
    await screen.screenshot({path:'tests/android-input.png'});
    phone('phone-result');
    console.log('RTT',await page.innerText('#sbRtt'));
    await page.click('#sbDisconnectBtn');
  } finally {await browser.close()}
})().catch(e=>{console.error(e); process.exitCode=1});
