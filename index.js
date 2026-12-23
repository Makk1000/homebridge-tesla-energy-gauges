'use strict';
const fs = require('node:fs/promises');
const { homedir } = require('node:os');
const { join, isAbsolute } = require('node:path');
const { version, name: plugin } = require('./package.json');
const platform = 'TeslaEnergyGauges';
const types = [
  ['battery', 'Powerwall Battery'],
  ['reserve', 'Powerwall Backup Reserve'],
  ['vehicle', 'Tesla Vehicle Battery'],
  ['solar', 'Solar Generation']
];

const solarMax = 101;
const demo = { battery: 0, reserve: 50, vehicle: 100, solar: solarMax };
const flags = { battery: 'showBattery', reserve: 'showReserve', vehicle: 'showVehicle', solar: 'showSolar' };

function watts(body) {
  const unit = body.attributes?.unit_of_measurement;
  if (typeof body.state !== 'string' || !/^[+-]?\d+(?:\.\d+)?$/.test(body.state)) return null;
  const w = Number(body.state) * (unit === 'kW' ? 1000 : unit === 'W' ? 1 : NaN);
  return Number.isFinite(w) ? w : null;
}

function reading(body, key, options) {
  let n;
  if (key === 'solar') {
    const power = watts(body);
    if (power === null) return null;
    n = Math.max(0, Math.min(solarMax, power * solarMax / options.capacity));
  } else {
    if (body.attributes?.unit_of_measurement !== '%' || typeof body.state !== 'string' ||
        !/^\d+(?:\.\d+)?$/.test(body.state)) return null;
    n = Number(body.state);
    if (n > 100) return null;
  }
  return options.decimals ? Math.round(n * 10) / 10 : Math.round(n);
}

// HAP current mode: 0 idle, 1 heating (charging), 2 cooling (discharging).
function activity(body, key, options) {
  if (key === 'battery') {
    const w = watts(body);
    if (w === null) return null;
    const incoming = options.positive ? w : -w;
    return incoming > options.threshold ? 1 : incoming < -options.threshold ? 2 : 0;
  }
  const state = String(body.state).trim().toLowerCase();
  if (body.entity_id.startsWith('binary_sensor.')) return state === 'on' ? 1 : state === 'off' ? 0 : null;
  if (state === 'charging') return 1;
  return ['complete','completed','stopped','disconnected','starting','no_power','nopower',
          'no power','not_charging','not charging','idle','paused','scheduled'].includes(state) ? 0 : null;
}

function settings(config) {
  const local = config?.demo === true;
  const interval = config?.interval ?? 60;
  if (!Number.isInteger(interval) || interval < 15 || interval > 900) throw Error('Invalid interval');
  const visible = types.filter(([key]) => key === 'solar' ? config.showSolar === true : config[flags[key]] !== false);
  const decimals = config.oneDecimal === true ? 1 : 0;
  const indicators = {
    battery: config.showPowerwallActivity === true,
    vehicle: config.showVehicleActivity === true
  };
  const opts = { visible, decimals, indicators, interval, demo: local };
  if (local || !visible.length) return opts;
  const url = new URL(config.url);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password ||
      url.pathname !== '/' || url.search || url.hash) throw Error('Use an origin only');
  if (url.protocol === 'http:' && !(config.allowLocalHttp === true &&
      /^(localhost|127\.0\.0\.1|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|[a-z0-9-]+\.local)$/.test(url.hostname))) {
    throw Error('Use HTTPS or explicitly allow local HTTP');
  }
  const ids = visible.map(([key]) => config[key]);
  if (new Set(ids).size !== ids.length || ids.some(id => typeof id !== 'string' ||
      !/^(sensor|number)\.[a-z0-9_]+$/.test(id))) throw Error('Supply distinct entities');
  const has = key => visible.some(([k]) => k === key);
  if (has('solar') && (!Number.isFinite(config.solarCapacityW) || config.solarCapacityW <= 0))
    throw Error('Set solar capacity in watts');
  const threshold = config.idleWatts ?? 50;
  if (has('battery') && indicators.battery &&
      (!/^sensor\.[a-z0-9_]+$/.test(config.powerwallPower) || !Number.isFinite(threshold) || threshold < 0))
    throw Error('Check Powerwall power sensor and idle threshold');
  if (has('vehicle') && indicators.vehicle && !/^(binary_sensor|sensor)\.[a-z0-9_]+$/.test(config.vehicleCharging))
    throw Error('Set the vehicle charging state sensor');
  opts.sources = { battery: config.powerwallPower, vehicle: config.vehicleCharging };
  Object.assign(opts, { threshold, positive: config.positiveCharging === true, capacity: config.solarCapacityW });
  const file = config.tokenFile || join(homedir(), '.tesla-energy-gauges', 'token');
  if (!isAbsolute(file)) throw Error('Use an absolute token path');
  return { ...opts, file, ids, interval, origin: url.origin };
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
      catch (err) {
        log.error((err.code === 'ERR_INVALID_URL' ? 'Invalid URL' : err.message) + '. ' + 'Check the Home Assistant origin, token path, entity IDs and polling interval. No data requested.');
        return;
      }
      const added = [];
      const removed = [];
      for (const [key, title] of types) {
        const uuid = api.hap.uuid.generate(plugin + ':' + key);
        const existing = this.cache.get(uuid);
        if (!this.options.visible.some(([k]) => k === key)) {
          if (existing) removed.push(existing);
          continue;
        }
        const a = existing || new api.platformAccessory(title, uuid, api.hap.Categories.THERMOSTAT);
        this.rows.push(this.dial(a, key, title));
        if (!existing) added.push(a);
      }
      if (removed.length) api.unregisterPlatformAccessories(plugin, platform, removed);
      if (!this.rows.length) return;
      if (added.length) api.registerPlatformAccessories(plugin, platform, added);
      if (this.options.demo) {
        log.warn('DEMO ONLY: fixed example readings, no Home Assistant connection.');
        this.rows.forEach(row => row.publish(Number(demo[row.key].toFixed(this.options.decimals)),
          row.active ? 1 : 0));
      } else this.poll();
    });
  }
  configureAccessory(accessory) { this.cache.set(accessory.UUID, accessory); }

  dial(a, key, title) {
    const { Service: S, Characteristic: C, HapStatusError, HAPStatus } = this.api.hap;
    a.getService(S.AccessoryInformation)
      .setCharacteristic(C.Manufacturer, 'Energy Gauges')
      .setCharacteristic(C.Model, key === 'solar' ? 'Solar generation dial' : 'Virtual percentage dial')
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
      ch.setProps({ minValue:0, maxValue:key === 'solar' ? solarMax : 100, minStep:this.options.decimals ? 0.1 : 1 }).onGet(read);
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
    const active = Boolean(this.options.indicators[key]);
    const mode = service.getCharacteristic(C.CurrentHeatingCoolingState);
    const requested = service.getCharacteristic(C.TargetHeatingCoolingState);
    const units = service.getCharacteristic(C.TemperatureDisplayUnits);
    let status = 0;
    const readMode = () => {
      if (status === null) throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
      return status;
    };
    const targetMode = () => status === 2 ? C.TargetHeatingCoolingState.COOL : C.TargetHeatingCoolingState.HEAT;
    mode.onGet(readMode);
    requested.onGet(targetMode);
    mirror(requested, targetMode);
    units.onGet(() => C.TemperatureDisplayUnits.CELSIUS).updateValue(C.TemperatureDisplayUnits.CELSIUS);
    mirror(units, () => C.TemperatureDisplayUnits.CELSIUS);
    return { title, key, active, publish: (n, state = null) => {
      value = n;
      status = active ? state : 0;
      requested.updateValue(targetMode());
      mode.updateValue(status === null ? new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE) : status);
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
      const get = async id => {
        const response = await fetch(origin + '/api/states/' + id, {
          method:'GET', redirect:'error', headers:{Authorization:'Bearer ' + token},
          signal:controller.signal
        });
        if (!response.ok) {
          await response.body?.cancel();
          throw Error('HTTP ' + response.status);
        }
        const data = await response.json();
        if (data?.entity_id !== id) throw Error('incorrect entity');
        return data;
      };
      await Promise.all(this.rows.map(async (row,i) => {
        const errors = [];
        const read = async (id, parse, label) => {
          try {
            const result = parse(await get(id), row.key, this.options);
            if (result !== null) return result;
            errors.push(label + ' unavailable or wrong units');
          } catch (err) {
            errors.push(label + ' ' + (/^HTTP [0-9]{3}$/.test(err.message) ? err.message : 'connection or response error'));
          }
          return null;
        };
        const [n, state] = await Promise.all([
          read(ids[i], reading, 'reading'),
          row.active ? read(this.options.sources[row.key], activity, 'activity') : 0
        ]);
        if (!this.stopped) {
          row.publish(n, state);
          row.reason = errors.join(', ');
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
        if (!failure && this.lastError) this.log.info('All enabled readings available again.');
        this.lastError = failure;
        this.timer = setTimeout(() => this.poll(), interval * 1000);
        this.timer.unref();
      }
    }
  }
}
module.exports = api => api.registerPlatform(plugin, platform, Gauges);
