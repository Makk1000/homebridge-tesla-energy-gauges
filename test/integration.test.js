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
  const api=new HomebridgeAPI(), added=[], removed=[], logs=[];
  const log=x=>logs.push(x);
  let obj;
  api.on('registerPlatform',(name,P)=>{
    assert.equal(name,require('../config.schema.json').pluginAlias);
    obj=new P({info:log,warn:log,error:log},config,api);
  });
  api.on('registerPlatformAccessories',arr=>added.push(...arr));
  api.on('unregisterPlatformAccessories',arr=>removed.push(...arr));
  init(api);
  cache.forEach(a=>obj.configureAccessory(a));
  api.emit('didFinishLaunching');
  const {Characteristic:C,Service:S}=api.hap;
  const ch=(i,key)=>(added[i]||cache[i]).getService(S.Thermostat).getCharacteristic(C[key]);
  return {api,added,removed,logs,obj,ch,stop:()=>api.emit('shutdown')};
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

test('Hide individual cached gauges, hide all, restore UUIDs and preserve cache on bad configuration',async()=>{
  const first=boot({demo:true,showSolar:true});
  const A=first.api.platformAccessory;
  const cached=()=>first.added.map(a=>A.deserialize(A.serialize(a)));
  const uuids=b=>b.map(a=>a.UUID);
  assert.equal(first.added.length,4);
  first.stop();
  for (const [i,flag] of ['showBattery','showReserve','showVehicle','showSolar'].entries()){
    const b=boot({demo:true,showSolar:true,[flag]:false},cached());
    assert.deepEqual(uuids(b.removed),[first.added[i].UUID]);
    assert.equal(b.added.length,0);
    assert.equal(b.obj.rows.length,3);
    b.stop();
    const again=boot({demo:true,showSolar:true},cached().filter((_,j)=>j!==i));
    assert.deepEqual(uuids(again.added),uuids(b.removed));
    again.stop();
  }
  const none=boot({showBattery:false,showReserve:false,showVehicle:false},cached());
  assert.equal(none.removed.length,4);
  assert.ok(!none.obj.timer);
  none.stop();
  const invalid=boot({url:'https://example.invalid',showBattery:false,showSolar:true},cached());
  assert.equal(invalid.removed.length,0);
  assert.equal(invalid.logs.length,1);
  invalid.stop();
});

test('Live local readings, signed activity, precision, power units, missing readings and preconditioning',async t=>{
  const dir=await fs.mkdtemp(join(tmpdir(),'gauges-'));
  const tokenFile=join(dir,'token');
  await fs.writeFile(tokenFile,'test',{mode:0o600});
  const readings={
    'sensor.test_charge':['52.11988','%'], 'sensor.test_car':['61','%'],
    'sensor.pw':['-1.2','kW'], 'sensor.ev':['complete'], 'sensor.pv':['5.05','kW'],
    'binary_sensor.ev':['on']
  };
  const calls=[];
  t.mock.method(globalThis,'fetch',async(url,opts)=>{
    const id=url.split('/').pop();
    calls.push([id,opts.method]);
    const [state,unit]=readings[id];
    return Response.json({entity_id:id,state,attributes:{unit_of_measurement:unit}});
  });
  const config={tokenFile,url:'http://192.168.1.10',allowLocalHttp:true,battery:ids[0],vehicle:ids[2],
    showReserve:false,showPowerwallActivity:true,showVehicleActivity:true,showSolar:true,
    oneDecimal:true,powerwallPower:'sensor.pw',vehicleCharging:'sensor.ev',solar:'sensor.pv',solarCapacityW:10100};
  const start=async opts=>{
    const x=boot({...config,...opts});
    for(let i=0;i<100&&!x.obj.timer;i++)await wait(10);
    assert.ok(x.obj.timer,x.logs.join());
    return x;
  };
  const b=await start({});
  t.after(async()=>{b.stop();await fs.rm(dir,{recursive:true,force:true})});
  const mode='CurrentHeatingCoolingState', target='TargetHeatingCoolingState', temp='CurrentTemperature';
  const val=(i,key)=>b.ch(i,key).value;
  const refresh=async()=>{clearTimeout(b.obj.timer);await b.obj.poll()};
  assert.deepEqual([val(0,temp),val(1,temp),val(2,temp)],[52.1,61,50.5]);
  assert.equal(b.ch(0,'TargetTemperature').props.minStep,0.1);
  assert.deepEqual([val(0,mode),val(1,mode)],[1,0]);
  assert.equal(calls.length,5);
  readings['sensor.pw']=['500','W']; readings['sensor.ev']=['Charging']; readings['sensor.pv']=['11500','W'];
  await refresh();
  assert.deepEqual([val(0,mode),val(0,target),val(1,mode),val(2,temp)],[2,2,1,101]);
  await b.ch(0,target).handleSetRequest(1);
  await wait(320);
  assert.equal(val(0,target),2);
  readings['sensor.pw']=['-50','W']; readings['sensor.ev']=['unavailable']; readings['sensor.pv']=['-3','W'];
  await refresh();
  assert.deepEqual([val(0,mode),val(2,temp)],[0,0]);
  await assert.rejects(b.ch(1,mode).handleGetRequest());
  assert.equal(await b.ch(1,temp).handleGetRequest(),61);
  for (const [state,unit,expected] of [['638','W',6.4],['10','kW',100],['10.1','kW',101]]) {
    readings['sensor.pv']=[state,unit];
    await refresh();
    for (const key of [temp,'TargetTemperature']) {
      assert.equal(val(2,key),expected);
      assert.equal(await b.ch(2,key).handleGetRequest(),expected);
    }
  }
  readings['sensor.pv']=['20','kWh'];
  await refresh();
  await assert.rejects(b.ch(2,temp).handleGetRequest());
  b.stop();
  readings['sensor.pw']=['400','W'];
  const flipped=await start({positiveCharging:true,vehicleCharging:'binary_sensor.ev',showSolar:false});
  assert.equal(flipped.ch(0,mode).value,1);
  assert.equal(flipped.ch(1,mode).value,1);
  flipped.stop();
  assert.ok(calls.every(([id,m])=>id!==ids[1]&&m==='GET'));
});

test('Settings panel groups every option once and keeps polling numeric and bounded',()=>{
  const {layout,schema:{properties}}=require('../config.schema.json');
  assert.equal(layout.length,6);
  assert.ok(layout.every(s=>s.title && s.expandable && s.type==='fieldset'));
  assert.deepEqual(layout.filter(s=>s.expanded).map(s=>s.title),['General']);
  const fields=layout.flatMap(s=>s.items);
  assert.deepEqual(fields.map(f=>f.key ?? f).sort(),Object.keys(properties).sort());
  assert.equal(fields.find(f=>f.key==='interval').type,'integer');
  const {minimum,maximum,type}=properties.interval;
  assert.deepEqual([minimum,maximum,type],[15,900,'integer']);
});

test('Cached solar dial upgrades to 101 without changing the three percentage ranges',async()=>{
  const first=boot({demo:true,showSolar:true});
  const A=first.api.platformAccessory;
  const keys=['CurrentTemperature','TargetTemperature'];
  for(const key of keys) first.ch(3,key).updateValue(100).setProps({maxValue:100});
  first.stop();
  const cache=first.added.map(a=>A.deserialize(A.serialize(a)));
  const b=boot({demo:true,showSolar:true,oneDecimal:true},cache);
  assert.equal(b.added.length,0);
  assert.equal(b.removed.length,0);
  for(let i=0;i<4;i++) for(const key of keys){
    const ch=b.ch(i,key);
    ch.iid=2+i*2+keys.indexOf(key);
    const spec=ch.internalHAPRepresentation();
    assert.deepEqual([spec.minValue,spec.maxValue,spec.minStep],[0,i===3?101:100,0.1]);
    if(i===3) assert.equal(await ch.handleGetRequest(),101);
  }
  b.stop();
});
