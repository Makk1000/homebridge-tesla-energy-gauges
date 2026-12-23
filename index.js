'use strict';
const fs = require('node:fs/promises');
const { homedir } = require('node:os');
const { join, isAbsolute } = require('node:path');
const { version, name: plugin } = require('./package.json');
const platform = 'TeslaEnergyGauges';
const types = [
  ['battery', 'Powerwall Battery'],
  ['reserve', 'Powerwall Backup Reserve'],
  ['vehicle', 'Tesla Vehicle Battery']
];

function percent(body, id) {
  if (body?.entity_id !== id || body.attributes?.unit_of_measurement !== '%' ||
      typeof body.state !== 'string' || !/^\d+(?:\.\d+)?$/.test(body.state)) return null;
  const n = Number(body.state);
  return n <= 100 ? Math.round(n) : null;
}

function settings(config) {
  const local = config?.demo === true;
  const interval = config?.interval ?? 60;
  if (!Number.isInteger(interval) || interval < 15 || interval > 900) throw Error('Invalid interval');
  if (local) return { demo: true, interval };
  const url = new URL(config.url);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password ||
      url.pathname !== '/' || url.search || url.hash) throw Error('Use an origin only');
  if (url.protocol === 'http:' && !(config.allowLocalHttp === true &&
      /^(localhost|127\.0\.0\.1|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|[a-z0-9-]+\.local)$/.test(url.hostname))) {
    throw Error('Use HTTPS or explicitly allow local HTTP');
  }
  const ids = types.map(([key]) => config[key]);
  if (new Set(ids).size !== 3 || ids.some(id => typeof id !== 'string' ||
      !/^(sensor|number)\.[a-z0-9_]+$/.test(id))) throw Error('Supply three distinct entities');
  const file = config.tokenFile || join(homedir(), '.tesla-energy-gauges', 'token');
  if (!isAbsolute(file)) throw Error('Use an absolute token path');
  return { file, ids, interval, origin: url.origin };
}

class Gauges {
  constructor(log, config, api) {
    this.log = log;
    this.api = api;
    this.cache = new Map();
    this.stopped = false;
    this.rows = [];
    api.on('shutdown', () => {
      this.stopped = true;
      clearTimeout(this.timer);
      this.controller?.abort();
    });
    api.on('didFinishLaunching', () => {
      try { this.options = settings(config); }
      catch {
        log.error('Check the Home Assistant origin, token path, entity IDs and polling interval. No data requested.');
        return;
      }
      const added = [];
      for (const [key, title] of types) {
        const uuid = api.hap.uuid.generate(plugin + ':' + key);
        const existing = this.cache.get(uuid);
        const a = existing || new api.platformAccessory(title, uuid, api.hap.Categories.THERMOSTAT);
        this.rows.push(this.dial(a, key, title));
        if (!existing) added.push(a);
      }
      if (added.length) api.registerPlatformAccessories(plugin, platform, added);
      if (this.options.demo) {
        log.warn('DEMO ONLY: fixed example readings, no Home Assistant connection.');
        this.rows.forEach((row,i) => row.publish([0,50,100][i]));
      } else this.poll();
    });
  }
  configureAccessory(accessory) { this.cache.set(accessory.UUID, accessory); }

  dial(a, key, title) {
    const { Service: S, Characteristic: C, HapStatusError, HAPStatus } = this.api.hap;
    a.getService(S.AccessoryInformation)
      .setCharacteristic(C.Manufacturer, 'Energy Gauges')
      .setCharacteristic(C.Model, 'Virtual percentage dial')
      .setCharacteristic(C.SerialNumber, 'EG-' + key)
      .setCharacteristic(C.FirmwareRevision, version);
    const service = a.getService(S.Thermostat) || a.addService(S.Thermostat, title);
    const current = service.getCharacteristic(C.CurrentTemperature);
    const target = service.getCharacteristic(C.TargetTemperature);
    let value = null;
    const read = () => {
      if (value === null) throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
      return value;
    };
    for (const ch of [current,target]) {
      ch.setProps({ minValue:0, maxValue:100, minStep:1 }).onGet(read);
    }
    // HomeKit expects writable controls. Acknowledge locally and echo authoritative data.
    // Never use a set callback to contact Home Assistant.
    const mirror = (ch, get) => ch.onSet(() => {
      setTimeout(() => {
        if (this.stopped) return;
        try { ch.updateValue(get()); } catch (err) { ch.updateValue(err); }
      }, 250).unref();
    });
    mirror(target, read);
    for (const [type, constant] of [[C.TargetHeatingCoolingState,C.TargetHeatingCoolingState.HEAT],
                                    [C.TemperatureDisplayUnits,C.TemperatureDisplayUnits.CELSIUS]]) {
      const ch = service.getCharacteristic(type).onGet(() => constant);
      mirror(ch, () => constant);
      ch.updateValue(constant);
    }
    service.getCharacteristic(C.CurrentHeatingCoolingState)
      .onGet(() => C.CurrentHeatingCoolingState.OFF).updateValue(C.CurrentHeatingCoolingState.OFF);
    return { title, publish: n => {
      value = n;
      for (const ch of [current,target]) {
        ch.updateValue(n === null ? new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE) : n);
      }
    }};
  }

  async poll() {
    const { file, origin, ids, interval } = this.options;
    const controller = this.controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    let failure = '';
    try {
      const stat = await fs.lstat(file);
      if (!stat.isFile() || (stat.mode & 0o077)) throw Error();
      const token = (await fs.readFile(file, 'utf8')).trim();
      if (!token || /\s/.test(token)) throw Error();
      await Promise.all(this.rows.map(async (row,i) => {
        let n = null;
        let reason = '';
        try {
          const response = await fetch(origin + '/api/states/' + ids[i], {
            method:'GET', redirect:'error', headers:{Authorization:'Bearer ' + token},
            signal:controller.signal
          });
          if (!response.ok) {
            reason = 'HTTP ' + response.status;
            await response.body?.cancel();
          } else {
            n = percent(await response.json(), ids[i]);
            if (n === null) reason = 'expected an available percentage';
          }
        } catch { reason = 'connection or response error'; }
        if (!this.stopped) {
          row.publish(n);
          row.reason = reason;
        }
      }));
      failure = this.rows.filter(r => r.reason).map(r => r.title + ': ' + r.reason).join(', ');
    } catch {
      failure = 'Check the token file and owner-only permissions (chmod 600).';
      if (!this.stopped) this.rows.forEach(r => r.publish(null));
    } finally {
      clearTimeout(timer);
      if (!this.stopped) {
        if (failure && failure !== this.lastError) this.log.warn(failure);
        if (!failure && this.lastError) this.log.info('All three percentage readings available again.');
        this.lastError = failure;
        this.timer = setTimeout(() => this.poll(), interval * 1000);
        this.timer.unref();
      }
    }
  }
}
module.exports = api => api.registerPlatform(plugin, platform, Gauges);
