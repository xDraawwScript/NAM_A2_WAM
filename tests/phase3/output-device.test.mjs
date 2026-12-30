import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import OutputDeviceManager from '../../examples/wam/OutputDeviceManager.js';

test('recovers interrupted audio by selecting default output before resuming', async () => {
  const calls=[];
  const context={state:'interrupted',async setSinkId(id){calls.push(['sink',id]);},async resume(){calls.push(['resume']);this.state='running';}};
  const manager=new OutputDeviceManager({audioContext:context,mediaDevices:{}});
  manager.selectedDeviceId='unplugged';
  await manager.recover();
  assert.deepEqual(calls,[['sink',''],['resume']]);
  assert.equal(manager.selectedDeviceId,'');
});

test('terminal renderer closure is reported instead of attempting an impossible resume', async () => {
  const manager=new OutputDeviceManager({audioContext:{state:'closed',resume(){assert.fail('Cannot resume closed context');}},mediaDevices:{}});
  await assert.rejects(()=>manager.recover(),/Reload the page/u);
});

test('output changes remain ordered and recover after a rejected selection', async () => {
  const calls=[];
  const manager=new OutputDeviceManager({audioContext:{async setSinkId(id){calls.push(id);if(id==='removed')throw Error('NotFoundError');}},mediaDevices:{}});
  const failed=manager.select('removed');const fallback=manager.select('');
  await assert.rejects(()=>failed,/NotFoundError/u);await fallback;
  assert.deepEqual(calls,['removed','']);assert.equal(manager.selectedDeviceId,'');
});

test('enumerates audio outputs and selects sink IDs including system default', async () => {
  const calls = [];
  const audioContext = {setSinkId: async (id) => calls.push(id)};
  const mediaDevices = {enumerateDevices: async () => [{kind:'audioinput',deviceId:'in'}, {kind:'audiooutput',deviceId:'speakers'}]};
  const manager = new OutputDeviceManager({audioContext,mediaDevices});
  assert.deepEqual((await manager.enumerateOutputs()).map((device) => device.deviceId), ['speakers']);
  await manager.select('speakers');
  await manager.select('');
  assert.deepEqual(calls, ['speakers','']);
});

test('disappearing selected output falls back to system default', async () => {
  const calls = [];
  const manager = new OutputDeviceManager({audioContext:{setSinkId:async(id)=>calls.push(id)},
    mediaDevices:{enumerateDevices:async()=>[{kind:'audiooutput',deviceId:'remaining'}]}});
  manager.selectedDeviceId = 'removed';
  await manager.refresh();
  assert.deepEqual(calls, ['']);
  assert.equal(manager.selectedDeviceId, '');
});

test('unsupported setSinkId keeps system default without breaking audio', async () => {
  const manager = new OutputDeviceManager({audioContext:{},mediaDevices:{enumerateDevices:async()=>[]}});
  assert.equal(manager.supported, false);
  assert.equal(await manager.select('speakers'), false);
  assert.equal(manager.selectedDeviceId, '');
});

test('explicit output authorization selects the returned device', async () => {
  const calls = [];
  const manager = new OutputDeviceManager({audioContext:{setSinkId:async(id)=>calls.push(id)},
    mediaDevices:{selectAudioOutput:async()=>({kind:'audiooutput',deviceId:'authorized'})}});
  await manager.authorize();
  assert.deepEqual(calls, ['authorized']);
});

test('saved output is restored once the browser reveals it after microphone permission', async () => {
  const calls = [];
  let granted = false;
  const manager = new OutputDeviceManager({audioContext:{setSinkId:async(id)=>calls.push(id)},
    mediaDevices:{enumerateDevices:async()=>[{kind:'audiooutput',deviceId:granted?'interface':'',label:granted?'Studio 24c':''}]}});
  manager.setPreferred('interface');
  assert.equal(await manager.restorePreferred(await manager.refresh()), false);
  assert.deepEqual(calls, [], 'nothing to select while outputs are hidden');
  granted = true;
  const outputs = await manager.refresh();
  assert.deepEqual(outputs.map((device) => device.label), ['Studio 24c']);
  assert.equal(await manager.restorePreferred(outputs), true);
  assert.equal(manager.selectedDeviceId, 'interface');
  await manager.select('');
  assert.equal(await manager.restorePreferred(outputs), false, 'a later refresh must not override the user');
  assert.deepEqual(calls, ['interface','']);
});

test('saved output that refuses to open falls back to system default', async () => {
  const calls = [];
  const manager = new OutputDeviceManager({audioContext:{setSinkId:async(id)=>{calls.push(id);if(id)throw Error('NotAllowedError');}},mediaDevices:{}});
  manager.setPreferred('busy');
  assert.equal(await manager.restorePreferred([{deviceId:'busy'}]), false);
  assert.deepEqual(calls, ['busy','']);
  assert.equal(manager.selectedDeviceId, '');
});

/** Context that suspends then restarts around setSinkId(), as Chromium does. */
function switchingContext({restarts = true} = {}) {
  const context = new EventTarget();
  const change = (state) => { context.state = state; context.dispatchEvent(new Event('statechange')); };
  context.state = 'running';
  context.sinks = [];
  context.setSinkId = async (id) => {
    context.sinks.push(id);
    if (context.state !== 'running') return;
    change('suspended');
    if (restarts) setTimeout(() => change('running'), 5);
  };
  context.resume = async () => change('running');
  return context;
}

test('the pause caused by an output change is flagged as a switch, not a failure', async () => {
  const context = switchingContext();
  const manager = new OutputDeviceManager({audioContext:context,mediaDevices:{}});
  const seen = [];
  context.addEventListener('statechange', () => seen.push([context.state, manager.switching]));
  assert.equal(await manager.select('interface'), true);
  assert.deepEqual(seen, [['suspended',true],['running',true]]);
  assert.equal(manager.switching, false);
  assert.equal(manager.selectedDeviceId, 'interface');
  context.state = 'suspended';
  context.dispatchEvent(new Event('statechange'));
  assert.deepEqual(seen.at(-1), ['suspended',false], 'a later interruption is still a failure');
});

test('an output on which audio never restarts is reported and can be recovered', async () => {
  const context = switchingContext({restarts:false});
  const manager = new OutputDeviceManager({audioContext:context,mediaDevices:{}});
  manager.setPreferred('silent');
  assert.equal(await manager.restorePreferred([{deviceId:'silent'}]), false);
  assert.deepEqual(context.sinks, ['silent','']);
  assert.equal(context.state, 'running');
  assert.equal(manager.selectedDeviceId, '');
  assert.equal(manager.switching, false);
});

test('host ignores the suspension of an output change before recovering audio', async () => {
  const main = await readFile(new URL('../../examples/wam/main.js', import.meta.url), 'utf8');
  const handler = main.split("context.addEventListener('statechange'")[1].split('\n  });')[0];
  assert.ok(handler.includes('outputDeviceManager.switching'));
  assert.ok(handler.indexOf('outputDeviceManager.switching') < handler.indexOf('recoverAudio()'));
});

test('host reads outputs again after each microphone activation', async () => {
  const main = await readFile(new URL('../../examples/wam/main.js', import.meta.url), 'utf8');
  for (const name of ['detectSelectedInputChannels', 'activateSelectedLiveInput']) {
    const body = main.split(`async function ${name}()`)[1].split('\n}\n')[0];
    assert.ok(body.indexOf('refreshOutputsAfterPermission()') > body.indexOf('sourceManager.activateLive('), name);
  }
});
