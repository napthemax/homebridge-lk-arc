import { afterEach, describe, expect, it, vi } from 'vitest';
import * as hap from 'hap-nodejs';
import type { API, PlatformAccessory } from 'homebridge';
import { PlatformAccessory as HapAccessory } from 'homebridge/lib/platformAccessory';
import { LkArcPlatform } from '../src/platform';
import { LkClient } from '../src/lkClient';
import { LkRoomAccessory, type ScheduleFn } from '../src/roomAccessory';
import {
  PLATFORM_NAME,
  PLUGIN_NAME,
  SETPOINT_DEBOUNCE_MS,
  SETPOINT_REFRESH_DELAY_MS,
  staleAfterMs,
} from '../src/settings';
import type { HubStructure, LkApi, Realestate, SenseMeasurements } from '../src/types';
import {
  EMAIL,
  PASSWORD,
  captureLogger,
  fixture,
  instantSleep,
  jsonResponse,
  makeJwt,
  recordFetch,
} from './helpers';

const MAC_SENSE = 'AA:BB:CC:DD:EE:01';
const MAC_TUNE = 'AA:BB:CC:DD:EE:02';
const MAC_NULL = 'AA:BB:CC:DD:EE:03';
const MAC_GONE = 'AA:BB:CC:DD:EE:99';

function cloneStructure(): Realestate[] {
  const structure = fixture<Realestate[]>('user_structure.json');
  structure[0].realestateMachines?.push(
    {
      identity: 'CUBIC-1',
      deviceGroup: 'cubicsecure',
      deviceType: 'detector',
      deviceRole: 'detector',
      zone: { zoneName: 'Detector' },
    },
    {
      identity: MAC_NULL,
      deviceGroup: 'arc',
      deviceType: 'arc-sense',
      deviceRole: 'arc-sense',
      zone: { zoneName: 'Garage' },
    },
  );
  return structure;
}

function tuneMeasurement(): SenseMeasurements {
  return {
    mac: MAC_TUNE,
    currentTemperature: 230,
    desiredTemperature: 210,
    currentBattery: 15,
    connectionState: 'disconnected',
  };
}

function nullMeasurement(): SenseMeasurements {
  return {
    mac: MAC_NULL,
    currentTemperature: 180,
    desiredTemperature: null,
    connectionState: 'connected',
  };
}

function createApi() {
  const registered: PlatformAccessory[] = [];
  const unregistered: PlatformAccessory[] = [];
  const updated: PlatformAccessory[] = [];
  const listeners = new Map<string, Array<() => void>>();
  const api = {
    hap,
    platformAccessory: HapAccessory,
    registerPlatformAccessories: (plugin: string, platform: string, accessories: PlatformAccessory[]) => {
      expect(plugin).toBe(PLUGIN_NAME);
      expect(platform).toBe(PLATFORM_NAME);
      registered.push(...accessories);
    },
    unregisterPlatformAccessories: (_plugin: string, _platform: string, accessories: PlatformAccessory[]) => {
      unregistered.push(...accessories);
    },
    updatePlatformAccessories: (accessories: PlatformAccessory[]) => {
      updated.push(...accessories);
    },
    on: (event: string, cb: () => void) => {
      const list = listeners.get(event) ?? [];
      list.push(cb);
      listeners.set(event, list);
    },
    registered,
    unregistered,
    updated,
  };
  return api;
}

function manualSchedule(): { schedule: ScheduleFn; pending: Array<{ fn: () => Promise<void> | void; ms: number }> } {
  const pending: Array<{ fn: () => Promise<void> | void; ms: number }> = [];
  const schedule: ScheduleFn = (fn, ms) => {
    const item = { fn, ms };
    pending.push(item);
    return { cancel() {} };
  };
  return { schedule, pending };
}

function thermostat(accessory: PlatformAccessory) {
  const service = accessory.getService(hap.Service.Thermostat);
  if (!service) {
    throw new Error(`missing thermostat on ${accessory.displayName}`);
  }
  return service;
}

describe('platform', () => {
  const logger = captureLogger();
  const { schedule, pending } = manualSchedule();
  const api = createApi();
  const measured: string[] = [];

  const lk: LkApi = {
    async ensureUserId() {
      return fixture<{ userId: string }>('user.json').userId;
    },
    async getUserStructure() {
      return cloneStructure();
    },
    async getHubStructure() {
      return fixture<HubStructure>('hub_structure.json');
    },
    async getSenseMeasurement(mac: string) {
      measured.push(mac);
      if (mac === MAC_TUNE) return tuneMeasurement();
      if (mac === MAC_NULL) return nullMeasurement();
      throw new Error(`no measurement for ${mac}`);
    },
    async setTemperature() {
      throw new Error('not used');
    },
  };

  const platform = new LkArcPlatform(logger.log, {
    platform: PLATFORM_NAME,
    name: 'LK Arc',
    email: EMAIL,
    password: PASSWORD,
    pollIntervalMinutes: 5,
  }, api as unknown as API, { client: lk, schedule });

  const cached = new HapAccessory('Old room', hap.uuid.generate(MAC_GONE));
  cached.context.mac = MAC_GONE;
  cached.context.deviceRole = 'arc-sense';
  platform.configureAccessory(cached);

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('registers arc-sense and arc-tune rooms and drops hub, cubic, null setpoint and stale cache', async () => {
    await platform.pollOnce();

    const names = api.registered.map((accessory) => accessory.displayName).sort();
    expect(names).toEqual(['Badrum', 'Vardagsrum']);
    expect(api.registered.map((accessory) => accessory.context.mac).sort()).toEqual([MAC_SENSE, MAC_TUNE]);
    expect(measured).toEqual([MAC_TUNE, MAC_NULL]);
    expect(api.unregistered.map((accessory) => accessory.context.mac)).toEqual([MAC_GONE]);
    expect(logger.text()).toContain('Discovered 2 room(s) on 1 hub(s)');
    expect(logger.text()).toContain('Vardagsrum');
    expect(logger.text()).toContain('Badrum');
    expect(logger.text()).not.toContain('Hall');
    expect(logger.text()).not.toContain('Garage');
    expect(logger.text()).not.toContain('Detector');

    const living = api.registered.find((accessory) => accessory.displayName === 'Vardagsrum');
    const bath = api.registered.find((accessory) => accessory.displayName === 'Badrum');
    if (!living || !bath) {
      throw new Error('rooms were not registered');
    }

    const livingService = thermostat(living);
    const { Characteristic } = hap;
    expect(livingService.getCharacteristic(Characteristic.CurrentTemperature).value).toBeCloseTo(21.4, 5);
    expect(livingService.getCharacteristic(Characteristic.TargetTemperature).value).toBeCloseTo(22, 5);
    expect(livingService.getCharacteristic(Characteristic.TargetTemperature).props).toMatchObject({
      minValue: 5,
      maxValue: 30,
      minStep: 0.5,
    });
    expect(livingService.getCharacteristic(Characteristic.CurrentHeatingCoolingState).value)
      .toBe(Characteristic.CurrentHeatingCoolingState.HEAT);
    expect(livingService.getCharacteristic(Characteristic.TargetHeatingCoolingState).props.validValues)
      .toEqual([Characteristic.TargetHeatingCoolingState.HEAT]);
    expect(livingService.getCharacteristic(Characteristic.TemperatureDisplayUnits).value)
      .toBe(Characteristic.TemperatureDisplayUnits.CELSIUS);
    expect(livingService.getCharacteristic(Characteristic.CurrentRelativeHumidity).value).toBeCloseTo(41.2, 5);
    expect(livingService.getCharacteristic(Characteristic.StatusFault).value)
      .toBe(Characteristic.StatusFault.NO_FAULT);

    const info = living.getService(hap.Service.AccessoryInformation);
    expect(info?.getCharacteristic(Characteristic.Manufacturer).value).toBe('LK Systems');
    expect(info?.getCharacteristic(Characteristic.Model).value).toBe('arc-sense');
    expect(info?.getCharacteristic(Characteristic.SerialNumber).value).toBe(MAC_SENSE);
    expect(living.getService(hap.Service.Battery)?.getCharacteristic(Characteristic.BatteryLevel).value).toBe(87);

    const bathService = thermostat(bath);
    expect(bathService.getCharacteristic(Characteristic.CurrentHeatingCoolingState).value)
      .toBe(Characteristic.CurrentHeatingCoolingState.OFF);
    expect(infoModel(bath)).toBe('arc-tune');
    expect(bath.getService(hap.Service.Battery)?.getCharacteristic(Characteristic.StatusLowBattery).value)
      .toBe(Characteristic.StatusLowBattery.BATTERY_LEVEL_LOW);
    expect(bathService.getCharacteristic(Characteristic.StatusFault).value)
      .toBe(Characteristic.StatusFault.GENERAL_FAULT);

    expect(living.UUID).toBe(hap.uuid.generate(MAC_SENSE));
    expect(living.displayName).toBe('Vardagsrum');
    expect(info?.getCharacteristic(Characteristic.Name).value).toBe('Vardagsrum');
    expect(livingService.getCharacteristic(Characteristic.Name).value).toBe('Vardagsrum');
    expect(livingService.getCharacteristic(Characteristic.ConfiguredName).value).toBe('Vardagsrum');
    expect(living.getService(hap.Service.Battery)?.getCharacteristic(Characteristic.ConfiguredName).value)
      .toBe('Vardagsrum Battery');
    const livingHumidity = living.getService(hap.Service.HumiditySensor);
    expect(livingHumidity?.getCharacteristic(Characteristic.Name).value).toBe('Vardagsrum Humidity');
    expect(livingHumidity?.getCharacteristic(Characteristic.CurrentRelativeHumidity).value).toBeCloseTo(41.2, 5);
    expect(pending.some((item) => item.ms === 5 * 60 * 1000)).toBe(false);
  });

  it('keeps last values when the next poll throws', async () => {
    const living = api.registered.find((accessory) => accessory.displayName === 'Vardagsrum');
    if (!living) {
      throw new Error('living room missing');
    }
    const before = thermostat(living).getCharacteristic(hap.Characteristic.CurrentTemperature).value;
    const removedBefore = api.unregistered.length;

    lk.getUserStructure = async () => {
      throw new Error('network down');
    };
    await platform.pollLoopOnce();

    expect(thermostat(living).getCharacteristic(hap.Characteristic.CurrentTemperature).value).toBe(before);
    expect(api.unregistered).toHaveLength(removedBefore);
    expect(logger.text()).toContain('Keeping last known values');
    expect(pending.at(-1)?.ms).toBe(10 * 60 * 1000);
  });

  it('keeps last values when every room read fails and does not hammer the next poll', async () => {
    const calls = { hub: 0, sense: 0 };
    const localLog = captureLogger();
    const localSchedule = manualSchedule();
    const localApi = createApi();
    let failReads = false;
    const client: LkApi = {
      async ensureUserId() {
        return 'user-1';
      },
      async getUserStructure() {
        return fixture<Realestate[]>('user_structure.json');
      },
      async getHubStructure() {
        calls.hub += 1;
        if (failReads) {
          throw new Error('hub down');
        }
        return fixture<HubStructure>('hub_structure.json');
      },
      async getSenseMeasurement(mac: string) {
        calls.sense += 1;
        if (failReads) {
          throw new Error('sense down');
        }
        if (mac === MAC_TUNE) return tuneMeasurement();
        throw new Error(`unexpected ${mac}`);
      },
      async setTemperature() {},
    };
    const local = new LkArcPlatform(localLog.log, {
      platform: PLATFORM_NAME,
      email: EMAIL,
      password: PASSWORD,
    }, localApi as unknown as API, { client, schedule: localSchedule.schedule });

    await local.pollLoopOnce();
    const living = localApi.registered.find((accessory) => accessory.context.mac === MAC_SENSE);
    if (!living) throw new Error('missing living room');
    const temperature = thermostat(living).getCharacteristic(hap.Characteristic.CurrentTemperature).value;
    const registered = localApi.registered.length;

    failReads = true;
    await local.pollLoopOnce();
    expect(thermostat(living).getCharacteristic(hap.Characteristic.CurrentTemperature).value).toBe(temperature);
    expect(localApi.registered).toHaveLength(registered);
    expect(localApi.unregistered).toHaveLength(0);
    expect(localLog.text()).toContain('Keeping last known values');
    expect(localSchedule.pending.at(-1)?.ms).toBe(10 * 60 * 1000);
    expect(calls.hub).toBeGreaterThan(0);
    expect(calls.sense).toBeGreaterThan(0);
  });

  it('hides a room listed in the config', async () => {
    const localApi = createApi();
    const local = new LkArcPlatform(captureLogger().log, {
      platform: PLATFORM_NAME,
      email: EMAIL,
      password: PASSWORD,
      hideRooms: ['Badrum'],
    }, localApi as unknown as API, {
      schedule,
      client: {
        async ensureUserId() {
          return 'user-1';
        },
        async getUserStructure() {
          return fixture<Realestate[]>('user_structure.json');
        },
        async getHubStructure() {
          return fixture<HubStructure>('hub_structure.json');
        },
        async getSenseMeasurement() {
          return tuneMeasurement();
        },
        async setTemperature() {},
      },
    });
    await local.pollOnce();
    expect(localApi.registered.map((accessory) => accessory.displayName)).toEqual(['Vardagsrum']);
  });

  it('loads the plugin entry and registers the platform constructor', async () => {
    const registered: unknown[][] = [];
    const plugin = (await import('../src/index')).default as (api: API) => void;
    const register = typeof plugin === 'function' ? plugin : (plugin as any).default;
    register({
      registerPlatform: (...args: unknown[]) => registered.push(args),
    } as unknown as API);
    expect(registered[0]?.[0]).toBe('homebridge-lk-arc');
    expect(registered[0]?.[1]).toBe('LkArc');
    expect(registered[0]?.[2]).toBe(LkArcPlatform);
  });

  it('wires a HomeKit target temperature through the debouncer without posting an unchanged value', async () => {
    const sent: number[] = [];
    const queued: Array<() => Promise<void> | void> = [];
    const accessory = new HapAccessory('Vardagsrum', hap.uuid.generate(MAC_SENSE));
    const room = new LkRoomAccessory({
      hap,
      log: captureLogger().log,
      accessory,
      mac: MAC_SENSE,
      deviceRole: 'arc-sense',
      roomName: 'Vardagsrum',
      schedule: (fn, ms) => {
        expect(ms).toBe(1500);
        queued.push(fn);
        return { cancel() {} };
      },
      setTemperature: async (_mac, tenths) => {
        sent.push(tenths);
      },
    });
    room.apply(fixture<SenseMeasurements>('sense_measurement.json'));
    room.handleTargetTemperature(22);
    await queued.at(-1)?.();
    expect(sent).toEqual([]);
    room.handleTargetTemperature(21.5);
    await queued.at(-1)?.();
    expect(sent).toEqual([215]);
  });

  it('keeps a written setpoint when the cached hub read is still stale', async () => {
    let now = 1_000_000;
    const queued: Array<() => Promise<void> | void> = [];
    const accessory = new HapAccessory('Vardagsrum', hap.uuid.generate('stale-setpoint'));
    const room = new LkRoomAccessory({
      hap,
      log: captureLogger().log,
      accessory,
      mac: MAC_SENSE,
      deviceRole: 'arc-sense',
      roomName: 'Vardagsrum',
      now: () => now,
      schedule: (fn) => {
        queued.push(fn);
        return { cancel() {} };
      },
      setTemperature: async () => {},
    });
    const measurement = fixture<SenseMeasurements>('sense_measurement.json');
    room.apply(measurement);
    room.handleTargetTemperature(21.5);
    await queued.at(-1)?.();
    room.apply(measurement);
    const target = thermostat(accessory).getCharacteristic(hap.Characteristic.TargetTemperature);
    expect(target.value).toBeCloseTo(21.5, 5);

    room.apply({ ...measurement, desiredTemperature: 215 });
    expect(target.value).toBeCloseTo(21.5, 5);
    room.apply(measurement);
    expect(target.value).toBeCloseTo(22, 5);

    room.handleTargetTemperature(21);
    await queued.at(-1)?.();
    room.apply(measurement);
    expect(target.value).toBeCloseTo(21, 5);
    now += 21_000;
    room.apply(measurement);
    expect(target.value).toBeCloseTo(22, 5);
  });
});

function setCharacteristicValue<T extends string | number>(characteristic: { setValue: (value: T, callback: (error?: Error | null) => void) => void }, value: T): Promise<void> {
  return new Promise((resolve, reject) => {
    characteristic.setValue(value, (error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
}

describe('room names', () => {
  const mac = 'AA:BB:CC:DD:EE:10';

  function roomOn(accessory: HapAccessory, roomName: string, sent: number[] = []) {
    return new LkRoomAccessory({
      hap,
      log: captureLogger().log,
      accessory,
      mac,
      deviceRole: 'arc-sense',
      roomName,
      setTemperature: async () => {
        sent.push(1);
      },
    });
  }

  it('puts the LK room name on a new accessory, its information service and the thermostat', () => {
    const accessory = new HapAccessory('placeholder', hap.uuid.generate(mac));
    const room = roomOn(accessory, 'Vardagsrum');
    room.apply(fixture<SenseMeasurements>('sense_measurement.json'));

    const { Characteristic, Service } = hap;
    const info = accessory.getService(Service.AccessoryInformation);
    const thermostat = accessory.getService(Service.Thermostat);
    const battery = accessory.getService(Service.Battery);
    const humidity = accessory.getService(Service.HumiditySensor);
    expect(accessory.displayName).toBe('Vardagsrum');
    expect(info?.getCharacteristic(Characteristic.Name).value).toBe('Vardagsrum');
    expect(thermostat?.getCharacteristic(Characteristic.Name).value).toBe('Vardagsrum');
    expect(thermostat?.getCharacteristic(Characteristic.ConfiguredName).value).toBe('Vardagsrum');
    expect(battery?.getCharacteristic(Characteristic.ConfiguredName).value).toBe('Vardagsrum Battery');
    expect(humidity?.getCharacteristic(Characteristic.ConfiguredName).value).toBe('Vardagsrum Humidity');
    expect(accessory.context.lkRoomName).toBe('Vardagsrum');
  });

  it('keeps a Home app ConfiguredName when the LK zone name is unchanged and does not write it to LK', async () => {
    const accessory = new HapAccessory('Vardagsrum', hap.uuid.generate(`${mac}-keep`));
    const sent: number[] = [];
    const room = roomOn(accessory, 'Vardagsrum', sent);
    const configured = accessory.getService(hap.Service.Thermostat)!
      .getCharacteristic(hap.Characteristic.ConfiguredName);

    await setCharacteristicValue(configured, 'Living room');
    expect(sent).toEqual([]);
    expect(accessory.context.configuredNames).toMatchObject({ thermostat: 'Living room' });

    room.setIdentity('Vardagsrum', 'arc-sense');
    expect(configured.value).toBe('Living room');

    roomOn(accessory, 'Vardagsrum', sent);
    expect(accessory.getService(hap.Service.Thermostat)!
      .getCharacteristic(hap.Characteristic.ConfiguredName).value).toBe('Living room');
    expect(sent).toEqual([]);
  });

  it('updates Name and ConfiguredName when the LK zone name changes', async () => {
    const accessory = new HapAccessory('Vardagsrum', hap.uuid.generate(`${mac}-change`));
    const room = roomOn(accessory, 'Vardagsrum');
    room.apply(fixture<SenseMeasurements>('sense_measurement.json'));
    const configured = accessory.getService(hap.Service.Thermostat)!
      .getCharacteristic(hap.Characteristic.ConfiguredName);
    await setCharacteristicValue(configured, 'Living room');

    room.setIdentity('Salong', 'arc-tune');

    const { Characteristic, Service } = hap;
    expect(accessory.displayName).toBe('Salong');
    expect(accessory.context.lkRoomName).toBe('Salong');
    expect(accessory.getService(Service.AccessoryInformation)?.getCharacteristic(Characteristic.Name).value)
      .toBe('Salong');
    expect(accessory.getService(Service.Thermostat)?.getCharacteristic(Characteristic.Name).value).toBe('Salong');
    expect(configured.value).toBe('Salong');
    expect(accessory.getService(Service.Battery)?.getCharacteristic(Characteristic.ConfiguredName).value)
      .toBe('Salong Battery');
    expect(accessory.getService(Service.HumiditySensor)?.getCharacteristic(Characteristic.ConfiguredName).value)
      .toBe('Salong Humidity');
    expect(accessory.getService(Service.AccessoryInformation)?.getCharacteristic(Characteristic.Model).value)
      .toBe('arc-tune');
  });
});

describe('room health', () => {
  const MINUTE = 60_000;
  const { Characteristic } = hap;

  function status(accessory: PlatformAccessory) {
    const service = thermostat(accessory);
    return {
      fault: service.getCharacteristic(Characteristic.StatusFault).value,
      active: service.getCharacteristic(Characteristic.StatusActive).value,
    };
  }

  function healthyTune(): SenseMeasurements {
    return { ...tuneMeasurement(), connectionState: 'connected' };
  }

  function setupPlatform(options: { failAll?: () => boolean; failTune?: () => boolean; now: () => number }) {
    const log = captureLogger();
    const localSchedule = manualSchedule();
    const localApi = createApi();
    const client: LkApi = {
      async ensureUserId() {
        return 'user-1';
      },
      async getUserStructure() {
        if (options.failAll?.()) throw new Error('cloud down');
        return fixture<Realestate[]>('user_structure.json');
      },
      async getHubStructure() {
        return fixture<HubStructure>('hub_structure.json');
      },
      async getSenseMeasurement() {
        if (options.failTune?.()) throw new Error('sense down');
        return healthyTune();
      },
      async setTemperature() {},
    };
    const platform = new LkArcPlatform(log.log, {
      platform: PLATFORM_NAME,
      email: EMAIL,
      password: PASSWORD,
      pollIntervalMinutes: 5,
    }, localApi as unknown as API, { client, schedule: localSchedule.schedule, now: options.now });
    return { platform, api: localApi, log, schedule: localSchedule };
  }

  it('uses three poll intervals and at least 15 minutes as the staleness threshold', () => {
    expect(staleAfterMs(5 * MINUTE)).toBe(15 * MINUTE);
    expect(staleAfterMs(1 * MINUTE)).toBe(15 * MINUTE);
    expect(staleAfterMs(10 * MINUTE)).toBe(30 * MINUTE);
  });

  it('faults a room after polls fail past the threshold and clears it on the next good reading', async () => {
    let now = 1_000_000;
    let down = false;
    const { platform, api, log } = setupPlatform({ now: () => now, failAll: () => down });

    await platform.pollLoopOnce();
    const living = api.registered.find((accessory) => accessory.context.mac === MAC_SENSE);
    const bath = api.registered.find((accessory) => accessory.context.mac === MAC_TUNE);
    if (!living || !bath) throw new Error('rooms missing');
    expect(status(living)).toEqual({ fault: Characteristic.StatusFault.NO_FAULT, active: true });
    const temperature = thermostat(living).getCharacteristic(Characteristic.CurrentTemperature).value;

    down = true;
    now += 10 * MINUTE;
    await platform.pollLoopOnce();
    expect(status(living)).toEqual({ fault: Characteristic.StatusFault.NO_FAULT, active: true });

    now += 5 * MINUTE;
    await platform.pollLoopOnce();
    expect(status(living)).toEqual({ fault: Characteristic.StatusFault.GENERAL_FAULT, active: false });
    expect(status(bath)).toEqual({ fault: Characteristic.StatusFault.GENERAL_FAULT, active: false });
    expect(thermostat(living).getCharacteristic(Characteristic.CurrentTemperature).value).toBe(temperature);
    expect(log.text()).toContain('No fresh reading for Vardagsrum in 15 minute(s)');
    expect(api.unregistered).toHaveLength(0);

    const warnings = log.lines.filter((line) => line.message.startsWith('No fresh reading')).length;
    now += 20 * MINUTE;
    await platform.pollLoopOnce();
    expect(log.lines.filter((line) => line.message.startsWith('No fresh reading')).length).toBe(warnings);

    down = false;
    now += 1 * MINUTE;
    await platform.pollLoopOnce();
    expect(status(living)).toEqual({ fault: Characteristic.StatusFault.NO_FAULT, active: true });
    expect(status(bath)).toEqual({ fault: Characteristic.StatusFault.NO_FAULT, active: true });
    expect(log.text()).toContain('Vardagsrum is reporting again');
  });

  it('faults only the room whose own reads keep failing', async () => {
    let now = 1_000_000;
    let tuneDown = false;
    const { platform, api } = setupPlatform({ now: () => now, failTune: () => tuneDown });
    await platform.pollLoopOnce();
    const living = api.registered.find((accessory) => accessory.context.mac === MAC_SENSE)!;
    const bath = api.registered.find((accessory) => accessory.context.mac === MAC_TUNE)!;

    tuneDown = true;
    for (let i = 0; i < 3; i += 1) {
      now += 5 * MINUTE;
      await platform.pollLoopOnce();
    }
    expect(status(living)).toEqual({ fault: Characteristic.StatusFault.NO_FAULT, active: true });
    expect(status(bath)).toEqual({ fault: Characteristic.StatusFault.GENERAL_FAULT, active: false });

    tuneDown = false;
    now += 5 * MINUTE;
    await platform.pollLoopOnce();
    expect(status(bath)).toEqual({ fault: Characteristic.StatusFault.NO_FAULT, active: true });
  });

  it('keeps an offline room faulted after it stops being stale', () => {
    let now = 0;
    const accessory = new HapAccessory('Badrum', hap.uuid.generate('offline-stale'));
    const room = new LkRoomAccessory({
      hap,
      log: captureLogger().log,
      accessory,
      mac: MAC_TUNE,
      deviceRole: 'arc-tune',
      roomName: 'Badrum',
      now: () => now,
      setTemperature: async () => {},
    });
    room.apply(healthyTune());
    expect(room.lastMeasurementAt).toBe(0);
    now = 20 * MINUTE;
    expect(room.markStaleIfOlderThan(15 * MINUTE)).toBe(true);
    expect(status(accessory)).toEqual({ fault: Characteristic.StatusFault.GENERAL_FAULT, active: false });
    room.apply(tuneMeasurement());
    expect(room.isStale()).toBe(false);
    expect(room.lastMeasurementAt).toBe(20 * MINUTE);
    expect(status(accessory)).toEqual({ fault: Characteristic.StatusFault.GENERAL_FAULT, active: false });
    room.apply(healthyTune());
    expect(status(accessory)).toEqual({ fault: Characteristic.StatusFault.NO_FAULT, active: true });
  });

  it('faults a cached room that gets no reading after launch', async () => {
    let now = 0;
    const { platform, api } = setupPlatform({ now: () => now, failAll: () => true });
    const cachedRoom = new HapAccessory('Vardagsrum', hap.uuid.generate(MAC_SENSE));
    cachedRoom.context.mac = MAC_SENSE;
    platform.configureAccessory(cachedRoom);

    await platform.pollLoopOnce();
    expect(thermostat(cachedRoom).getCharacteristic(Characteristic.StatusFault).value)
      .toBe(Characteristic.StatusFault.NO_FAULT);
    now = 15 * MINUTE;
    await platform.pollLoopOnce();
    expect(status(cachedRoom)).toEqual({ fault: Characteristic.StatusFault.GENERAL_FAULT, active: false });
    expect(api.unregistered).toHaveLength(0);
  });

  function failingRoom(options: { fail: () => boolean; onSetpointFailed?: () => void }) {
    const log = captureLogger();
    const queued: Array<() => Promise<void> | void> = [];
    const sent: number[] = [];
    const accessory = new HapAccessory('Vardagsrum', hap.uuid.generate(`setpoint-${Math.random()}`));
    const room = new LkRoomAccessory({
      hap,
      log: log.log,
      accessory,
      mac: MAC_SENSE,
      deviceRole: 'arc-sense',
      roomName: 'Vardagsrum',
      schedule: (fn) => {
        queued.push(fn);
        return { cancel() {} };
      },
      setTemperature: async (_mac, tenths) => {
        sent.push(tenths);
        if (options.fail()) throw new Error('LK rejected the setpoint');
      },
      onSetpointFailed: options.onSetpointFailed,
    });
    const target = thermostat(accessory).getCharacteristic(Characteristic.TargetTemperature);
    return { room, log, queued, sent, target };
  }

  it('reverts the HomeKit target and asks for a re-read when a setpoint write fails', async () => {
    let failures = 0;
    const { room, log, queued, sent, target } = failingRoom({
      fail: () => true,
      onSetpointFailed: () => {
        failures += 1;
      },
    });
    room.apply(fixture<SenseMeasurements>('sense_measurement.json'));
    expect(target.value).toBeCloseTo(22, 5);

    await setCharacteristicValue(target, 21.5);
    expect(target.value).toBeCloseTo(21.5, 5);
    await queued.at(-1)?.();

    expect(sent).toEqual([215]);
    expect(target.value).toBeCloseTo(22, 5);
    expect(failures).toBe(1);
    expect(log.text()).toContain('Setpoint 21.5°C for Vardagsrum was not applied. HomeKit target reverted to 22°C.');
    expect(log.lines.some((line) => line.level === 'error' && line.message.includes('LK rejected the setpoint'))).toBe(true);
    expect(log.text()).not.toContain('set to 21.5');

    room.apply(fixture<SenseMeasurements>('sense_measurement.json'));
    expect(target.value).toBeCloseTo(22, 5);
  });

  it('does not revert over a newer slider value queued while the failed write was in flight', async () => {
    let failures = 0;
    let fail = true;
    const { room, queued, target } = failingRoom({
      fail: () => fail,
      onSetpointFailed: () => {
        failures += 1;
      },
    });
    room.apply(fixture<SenseMeasurements>('sense_measurement.json'));
    await setCharacteristicValue(target, 21.5);
    const flush = queued.at(-1)!;
    const inFlight = flush();
    await setCharacteristicValue(target, 23);
    await inFlight;
    expect(failures).toBe(1);
    expect(target.value).toBeCloseTo(23, 5);

    fail = false;
    await queued.at(-1)?.();
    expect(target.value).toBeCloseTo(23, 5);
  });

  it('schedules a refresh after a failed setpoint on the platform', async () => {
    const localSchedule = manualSchedule();
    const localApi = createApi();
    const platform = new LkArcPlatform(captureLogger().log, {
      platform: PLATFORM_NAME,
      email: EMAIL,
      password: PASSWORD,
    }, localApi as unknown as API, {
      schedule: localSchedule.schedule,
      client: {
        async ensureUserId() {
          return 'user-1';
        },
        async getUserStructure() {
          return fixture<Realestate[]>('user_structure.json');
        },
        async getHubStructure() {
          return fixture<HubStructure>('hub_structure.json');
        },
        async getSenseMeasurement() {
          return healthyTune();
        },
        async setTemperature() {
          throw new Error('LK rejected the setpoint');
        },
      },
    });
    await platform.pollOnce();
    const living = localApi.registered.find((accessory) => accessory.context.mac === MAC_SENSE)!;
    const target = thermostat(living).getCharacteristic(Characteristic.TargetTemperature);
    await setCharacteristicValue(target, 21);
    const debounce = localSchedule.pending.find((item) => item.ms === SETPOINT_DEBOUNCE_MS)!;
    await debounce.fn();
    expect(target.value).toBeCloseTo(22, 5);
    expect(localSchedule.pending.some((item) => item.ms === SETPOINT_REFRESH_DELAY_MS)).toBe(true);
  });
});

function infoModel(accessory: PlatformAccessory): unknown {
  return accessory.getService(hap.Service.AccessoryInformation)
    ?.getCharacteristic(hap.Characteristic.Model).value;
}

describe('platform HTTP smoke', () => {
  it('discovers rooms through the injected fetch client', async () => {
    const login = fixture('login.json');
    const user = fixture('user.json');
    const structure = fixture('user_structure.json');
    const hub = fixture('hub_structure.json');
    const measurement = fixture<SenseMeasurements>('sense_measurement.json');
    const configuration = fixture('sense_configuration.json');
    expect(configuration.mac).toBe(MAC_SENSE);

    const { calls, fetchImpl } = recordFetch((call) => {
      if (call.url.endsWith('/auth/auth/login')) return jsonResponse({ ...login, accessToken: makeJwt(1_900_000_000) });
      if (call.url.endsWith('/auth/auth/user')) return jsonResponse(user);
      if (call.url.includes('/service/users/user/') && call.url.endsWith('/structure/false')) return jsonResponse(structure);
      if (call.url.endsWith('/service/arc/hub/ARCHUB000123/structure/false')) return jsonResponse(hub);
      if (call.url.includes('/service/arc/sense/') && call.url.endsWith('/measurement/true')) {
        return jsonResponse({ ...measurement, mac: MAC_TUNE, desiredTemperature: 210, currentTemperature: 200 });
      }
      throw new Error(`unexpected ${call.method} ${call.url}`);
    });

    const localApi = createApi();
    const platform = new LkArcPlatform(captureLogger().log, {
      platform: PLATFORM_NAME,
      email: EMAIL,
      password: PASSWORD,
      debug: true,
    }, localApi as unknown as API, { fetchImpl, sleep: instantSleep, schedule: manualSchedule().schedule });

    await platform.pollOnce();
    expect(localApi.registered.map((accessory) => accessory.displayName).sort()).toEqual(['Badrum', 'Vardagsrum']);
    const paths = calls.map((call) => call.url.replace('https://link2.lk.nu/', ''));
    expect(paths).toContain('auth/auth/login');
    expect(paths).toContain('auth/auth/user');
    expect(paths).toContain(`service/users/user/${user.userId}/structure/false`);
    expect(paths).toContain('service/arc/hub/ARCHUB000123/structure/false');
    expect(paths).toContain(`service/arc/sense/${MAC_TUNE}/measurement/true`);
    expect(paths.some((entry) => entry.includes('/configuration/'))).toBe(false);
    expect(LkClient).toBeTypeOf('function');
  });
});
