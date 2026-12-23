'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {join,dirname}=require('node:path');
const fs=require('node:fs/promises');
const {tmpdir}=require('node:os');
const {setTimeout:wait}=require('node:timers/promises');
const {HomebridgeAPI}=require(join(dirname(require.resolve('homebridge')),'api.js'));
const init=require('../index');
const ids=['sensor.test_charge','number.test_reserve','sensor.test_car'];
function boot(config,cache=[]) {
  const api=new HomebridgeAPI(), added=[], logs=[];
  const log=x=>logs.push(x);
  let obj;
  api.on('registerPlatform',(name,P)=>{
    assert.equal(name,require('../config.schema.json').pluginAlias);
    obj=new P({info:log,warn:log,error:log},config,api);
  });
  api.on('registerPlatformAccessories',arr=>added.push(...arr));
  init(api);
  cache.forEach(a=>obj.configureAccessory(a));
  api.emit('didFinishLaunching');
  const {Characteristic:C,Service:S}=api.hap;
  const ch=(i,key)=>(added[i]||cache[i]).getService(S.Thermostat).getCharacteristic(C[key]);
  return {api,added,logs,obj,ch,stop:()=>api.emit('shutdown')};
}
test('Homebridge 2 registers three thermostats with advertised 0-100 limits and stable UUIDs',async()=>{
  const b=boot({demo:true});
  assert.equal(b.added.length,3);
  assert.equal(new Set(b.added.map(a=>a.UUID)).size,3);
  for (let i=0;i<3;i++) for(const key of ['TargetTemperature','CurrentTemperature']){
    const ch=b.ch(i,key);
    assert.equal(await ch.handleGetRequest(),i*50);
    // A paired bridge normally assigns instance IDs before serialisation.
    ch.iid = 2 + i * 2 + Number(key === "TargetTemperature");
    const spec=ch.internalHAPRepresentation();
    assert.deepEqual([spec.minValue,spec.maxValue,spec.minStep],[0,100,1]);
  }
  b.stop();
  const api=b.api;
  const cached=b.added.map(a=>api.platformAccessory.deserialize(api.platformAccessory.serialize(a)));
  const again=boot({demo:true},cached);
  assert.equal(again.added.length,0);
  assert.equal(await again.ch(2,'TargetTemperature').handleGetRequest(),100);
  again.stop();
});
test('Only three GETs, isolated sensor failure, recovery, no downstream writes when dials move',async t=>{
  const dir=await fs.mkdtemp(join(tmpdir(),'energy-'));
  const tokenFile=join(dir,'token');
  await fs.writeFile(tokenFile,'fake-test-only',{mode:0o600});
  const requests=[];
  const data=['51.75','50','62'];
  t.mock.method(globalThis,'fetch',async(url,opts)=>{
    requests.push([url,opts]);
    const id=url.split('/').pop();
    return Response.json({entity_id:id,state:data[ids.indexOf(id)],attributes:{unit_of_measurement:'%'}});
  });
  const b=boot({tokenFile,url:'https://example.invalid',battery:ids[0],reserve:ids[1],vehicle:ids[2]});
  t.after(async()=>{b.stop();await fs.rm(dir,{recursive:true,force:true})});
  for(let i=0;i<100&&!b.obj.timer;i++)await wait(10);
  assert.equal(requests.length,3);
  requests.forEach(([url,opts],i)=>{
    assert.equal(url,'https://example.invalid/api/states/'+ids[i]);
    assert.equal(opts.method,'GET');
    assert.equal(opts.redirect,'error');
    assert.equal(opts.headers.Authorization,'Bearer fake-test-only');
  });
  for(const [key,value] of [['TargetTemperature',97],['TargetHeatingCoolingState',0],['TemperatureDisplayUnits',1]]){
    await b.ch(0,key).handleSetRequest(value);
  }
  await wait(380);
  assert.equal(b.ch(0,'TargetTemperature').value,52);
  assert.equal(b.ch(0,'TargetHeatingCoolingState').value,1);
  assert.equal(b.ch(0,'TemperatureDisplayUnits').value,0);
  assert.equal(requests.length,3);
  for(const bad of ['unavailable','unknown','',null,'101','-1','12abc']){
    data[1]=bad;
    clearTimeout(b.obj.timer);await b.obj.poll();
    await assert.rejects(b.ch(1,'CurrentTemperature').handleGetRequest());
    assert.equal(await b.ch(2,'TargetTemperature').handleGetRequest(),62);
  }
  data[1]='40';clearTimeout(b.obj.timer);await b.obj.poll();
  assert.equal(await b.ch(1,'TargetTemperature').handleGetRequest(),40);
  await fs.chmod(tokenFile,0o644);
  clearTimeout(b.obj.timer);await b.obj.poll();
  await assert.rejects(b.ch(0,'CurrentTemperature').handleGetRequest());
  assert.ok(!JSON.stringify(b.logs).includes('fake-test-only'));
});
test('Reject public HTTP, embedded credentials and non-state paths before fetching',t=>{
  const f=t.mock.method(globalThis,'fetch',async()=>{throw Error()});
  for(const url of ['http://example.org','https://user:pass@example.org','https://example.org/api/services']){
    const b=boot({url,allowLocalHttp:true,battery:ids[0],reserve:ids[1],vehicle:ids[2]});
    assert.equal(b.added.length,0);
    assert.equal(b.logs.length,1);
    b.stop();
  }
  assert.equal(f.mock.callCount(),0);
});
