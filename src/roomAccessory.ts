import type { API, PlatformAccessory, Service, WithUUID } from 'homebridge';
import {
  clampBatteryPercent,
  isHeating,
  looksOffline,
  tenthsToCelsius,
  celsiusToSetpointTenths,
} from './mapping';
import { errorMessage } from './redact';
import type { PluginLogger } from './lkClient';
import { MAX_CELSIUS, MIN_CELSIUS, SETPOINT_DEBOUNCE_MS, SETPOINT_ECHO_GRACE_MS } from './settings';
import type { Characteristic } from 'homebridge';
import type { SenseMeasurements } from './types';

type Hap = API['hap'];
type CharacteristicCtor = WithUUID<new (...args: any[]) => Characteristic>;

export interface ScheduledTimer {
  cancel(): void;
}

export type ScheduleFn = (fn: () => Promise<void> | void, ms: number) => ScheduledTimer;

export class SetpointDebouncer {
  private timer: ScheduledTimer | undefined;
  private pendingCelsius: number | undefined;
  private lastTenths: number | null;

  constructor(
    private readonly delayMs: number,
    private readonly send: (tenths: number) => Promise<void>,
    private readonly schedule: ScheduleFn,
    private readonly log: PluginLogger,
    private readonly label: string,
    initialTenths: number | null = null,
  ) {
    this.lastTenths = initialTenths;
  }

  hasPending(): boolean {
    return this.pendingCelsius !== undefined;
  }

  /** The last setpoint LK reported or accepted, in tenths. */
  confirmedTenths(): number | null {
    return this.lastTenths;
  }

  noteRemoteTenths(tenths: number | null): void {
    if (this.pendingCelsius !== undefined) {
      return;
    }
    this.lastTenths = tenths;
  }

  push(celsius: number): void {
    this.pendingCelsius = celsius;
    this.timer?.cancel();
    this.timer = this.schedule(() => this.flush(), this.delayMs);
  }

  cancel(): void {
    this.timer?.cancel();
    this.timer = undefined;
    this.pendingCelsius = undefined;
  }

  private async flush(): Promise<void> {
    const celsius = this.pendingCelsius;
    this.pendingCelsius = undefined;
    this.timer = undefined;
    if (celsius === undefined) {
      return;
    }
    const tenths = celsiusToSetpointTenths(celsius);
    if (tenths === null) {
      return;
    }
    if (this.lastTenths === tenths) {
      this.log.debug(`Setpoint for ${this.label} unchanged at ${tenths / 10}°C; not sending`);
      return;
    }
    try {
      await this.send(tenths);
      this.lastTenths = tenths;
    } catch (err) {
      this.log.error(`Setpoint for ${this.label} failed: ${errorMessage(err)}`);
    }
  }
}

export interface RoomAccessoryOptions {
  hap: Hap;
  log: PluginLogger;
  accessory: PlatformAccessory;
  mac: string;
  deviceRole: string;
  roomName: string;
  setTemperature: (mac: string, tenths: number) => Promise<void>;
  onCommitted?: () => void;
  onSetpointFailed?: () => void;
  onRename?: (name: string) => void;
  schedule?: ScheduleFn;
  debounceMs?: number;
  now?: () => number;
}

export function defaultSchedule(fn: () => Promise<void> | void, ms: number): ScheduledTimer {
  const handle = setTimeout(() => {
    void fn();
  }, ms);
  return { cancel: () => clearTimeout(handle) };
}

export class LkRoomAccessory {
  private readonly hap: Hap;
  private readonly log: PluginLogger;
  private readonly accessory: PlatformAccessory;
  private readonly mac: string;
  private readonly thermostat: Service;
  private readonly debouncer: SetpointDebouncer;
  private readonly setTemperature: (mac: string, tenths: number) => Promise<void>;
  private readonly onCommitted?: () => void;
  private readonly onSetpointFailed?: () => void;
  private readonly onRename?: (name: string) => void;
  private roomName: string;
  private deviceRole: string;
  private readonly now: () => number;
  private acceptedTenths: number | null = null;
  private acceptRemoteAfter = 0;
  private readonly watchedNames = new WeakSet<Service>();
  private readonly trackingSince: number;
  private lastMeasurementTime: number | null = null;
  private stale = false;
  private offline = false;

  constructor(options: RoomAccessoryOptions) {
    this.hap = options.hap;
    this.log = options.log;
    this.accessory = options.accessory;
    this.mac = options.mac;
    this.roomName = options.roomName;
    this.deviceRole = options.deviceRole;
    this.setTemperature = options.setTemperature;
    this.onCommitted = options.onCommitted;
    this.onSetpointFailed = options.onSetpointFailed;
    this.onRename = options.onRename;
    this.now = options.now ?? Date.now;
    this.trackingSince = this.now();
    this.accessory.context.mac = options.mac;
    this.accessory.context.deviceRole = options.deviceRole;

    const { Service, Characteristic } = this.hap;
    const existing = this.accessory.getService(Service.Thermostat);
    this.thermostat = existing ?? this.accessory.addService(Service.Thermostat, this.roomName);
    this.thermostat.setPrimaryService(true);

    this.thermostat.addOptionalCharacteristic(Characteristic.StatusFault);
    this.thermostat.addOptionalCharacteristic(Characteristic.StatusActive);
    this.thermostat.addOptionalCharacteristic(Characteristic.CurrentRelativeHumidity);
    this.watchConfiguredName(this.thermostat, 'thermostat');
    this.syncLkName(this.roomName);

    const targetTemperature = this.characteristic(Characteristic.TargetTemperature);
    targetTemperature.setProps({
      minValue: MIN_CELSIUS,
      maxValue: MAX_CELSIUS,
      minStep: 0.5,
    });
    targetTemperature.onSet((value) => {
      this.handleTargetTemperature(Number(value));
    });

    const targetState = this.characteristic(Characteristic.TargetHeatingCoolingState);
    targetState.updateValue(Characteristic.TargetHeatingCoolingState.HEAT);
    targetState.setProps({
      validValues: [Characteristic.TargetHeatingCoolingState.HEAT],
    });
    targetState.onSet((value) => {
      if (value !== Characteristic.TargetHeatingCoolingState.HEAT) {
        targetState.updateValue(Characteristic.TargetHeatingCoolingState.HEAT);
      }
    });

    const units = this.characteristic(Characteristic.TemperatureDisplayUnits);
    units.updateValue(Characteristic.TemperatureDisplayUnits.CELSIUS);
    units.setProps({
      validValues: [Characteristic.TemperatureDisplayUnits.CELSIUS],
    });

    this.characteristic(Characteristic.CurrentRelativeHumidity).setProps({
      minValue: 0,
      maxValue: 100,
      minStep: 0.1,
    });

    this.debouncer = new SetpointDebouncer(
      options.debounceMs ?? SETPOINT_DEBOUNCE_MS,
      (tenths) => this.commitSetpoint(tenths),
      options.schedule ?? defaultSchedule,
      this.log,
      this.roomName,
    );

    this.writeStaticInformation();
  }

  handleTargetTemperature(celsius: number): void {
    this.debouncer.push(celsius);
  }

  apply(measurement: SenseMeasurements): void {
    const { Characteristic } = this.hap;
    if (typeof measurement.currentTemperature === 'number') {
      this.characteristic(Characteristic.CurrentTemperature)
        .updateValue(tenthsToCelsius(measurement.currentTemperature));
    }

    const remoteDesired = measurement.desiredTemperature;
    const holdLocal = this.acceptedTenths !== null
      && this.now() < this.acceptRemoteAfter
      && remoteDesired !== this.acceptedTenths;
    if (typeof remoteDesired === 'number' && !this.debouncer.hasPending() && !holdLocal) {
      if (remoteDesired === this.acceptedTenths) {
        this.acceptedTenths = null;
      }
      this.debouncer.noteRemoteTenths(remoteDesired);
      this.characteristic(Characteristic.TargetTemperature)
        .updateValue(tenthsToCelsius(remoteDesired));
    }

    if (!this.debouncer.hasPending()) {
      const desiredForState = holdLocal ? this.acceptedTenths : remoteDesired;
      const heating = isHeating(measurement.currentTemperature, desiredForState);
      if (heating !== null) {
        const state = Characteristic.CurrentHeatingCoolingState;
        this.characteristic(state).updateValue(heating ? state.HEAT : state.OFF);
      }
    }

    if (typeof measurement.currentHumidity === 'number') {
      const percent = Math.min(100, Math.max(0, tenthsToCelsius(measurement.currentHumidity)));
      this.characteristic(Characteristic.CurrentRelativeHumidity).updateValue(percent);
      this.writeHumidity(percent);
    }

    this.offline = looksOffline(measurement.connectionState);
    this.lastMeasurementTime = this.now();
    if (this.stale) {
      this.stale = false;
      this.log.info(`${this.roomName} is reporting again`);
    }
    this.writeStatus();
    this.writeBattery(measurement);
    this.characteristic(Characteristic.TargetHeatingCoolingState)
      .updateValue(Characteristic.TargetHeatingCoolingState.HEAT);
    this.characteristic(Characteristic.TemperatureDisplayUnits)
      .updateValue(Characteristic.TemperatureDisplayUnits.CELSIUS);
  }

  /** Time of the last measurement applied to this room, or null if none since launch. */
  get lastMeasurementAt(): number | null {
    return this.lastMeasurementTime;
  }

  isStale(): boolean {
    return this.stale;
  }

  /**
   * Show the room as faulted and inactive once it has gone longer than maxAgeMs
   * without a fresh measurement. A cached accessory counts from launch.
   */
  markStaleIfOlderThan(maxAgeMs: number): boolean {
    if (this.stale) {
      return true;
    }
    const since = this.lastMeasurementTime ?? this.trackingSince;
    const age = this.now() - since;
    if (age < maxAgeMs) {
      return false;
    }
    this.stale = true;
    this.writeStatus();
    this.log.warn(
      `No fresh reading for ${this.roomName} in ${Math.round(age / 60_000)} minute(s). Showing it as faulted in HomeKit.`,
    );
    return true;
  }

  setIdentity(roomName: string, deviceRole: string): void {
    this.deviceRole = deviceRole;
    this.syncLkName(roomName);
    this.writeStaticInformation();
  }

  dispose(): void {
    this.debouncer.cancel();
  }

  private writeStatus(): void {
    const { Characteristic } = this.hap;
    const faulted = this.stale || this.offline;
    const fault = Characteristic.StatusFault;
    this.characteristic(fault).updateValue(faulted ? fault.GENERAL_FAULT : fault.NO_FAULT);
    this.characteristic(Characteristic.StatusActive).updateValue(!faulted);
  }

  /**
   * HomeKit already shows the value the user picked. Put back the last setpoint
   * LK confirmed, unless a newer change is queued, and ask for a fresh read.
   */
  private revertFailedSetpoint(tenths: number): void {
    const confirmed = this.debouncer.confirmedTenths();
    if (!this.debouncer.hasPending()) {
      if (confirmed !== null) {
        this.characteristic(this.hap.Characteristic.TargetTemperature).updateValue(tenthsToCelsius(confirmed));
        this.log.warn(
          `Setpoint ${tenths / 10}°C for ${this.roomName} was not applied. HomeKit target reverted to ${confirmed / 10}°C.`,
        );
      } else {
        this.log.warn(`Setpoint ${tenths / 10}°C for ${this.roomName} was not applied. Re-reading it from LK.`);
      }
    }
    this.onSetpointFailed?.();
  }

  private async commitSetpoint(tenths: number): Promise<void> {
    try {
      await this.setTemperature(this.mac, tenths);
    } catch (err) {
      this.revertFailedSetpoint(tenths);
      throw err;
    }
    this.acceptedTenths = tenths;
    this.acceptRemoteAfter = this.now() + SETPOINT_ECHO_GRACE_MS;
    this.characteristic(this.hap.Characteristic.TargetTemperature).updateValue(tenths / 10);
    this.log.info(`Setpoint for ${this.roomName} set to ${tenths / 10}°C`);
    this.onCommitted?.();
  }

  /**
   * Publish the LK zone name only when it is new or it changed.
   * A ConfiguredName the user set in the Home app is left in place until then,
   * and that rename is never sent to LK.
   */
  private syncLkName(lkRoomName: string): void {
    this.roomName = lkRoomName;
    if (!lkRoomName || this.storedLkName() === lkRoomName) {
      return;
    }
    this.accessory.context.lkRoomName = lkRoomName;
    this.accessory.displayName = lkRoomName;
    this.publishAccessoryName(lkRoomName);
    this.publishServiceName(this.thermostat, lkRoomName, 'thermostat');
    const { Service } = this.hap;
    const battery = this.accessory.getService(Service.Battery);
    if (battery) {
      this.publishServiceName(battery, `${lkRoomName} Battery`, 'battery');
    }
    const humidity = this.accessory.getService(Service.HumiditySensor);
    if (humidity) {
      this.publishServiceName(humidity, `${lkRoomName} Humidity`, 'humidity');
    }
    this.onRename?.(lkRoomName);
  }

  private storedLkName(): string | undefined {
    const value = this.accessory.context.lkRoomName;
    return typeof value === 'string' && value.length > 0 ? value : undefined;
  }

  private publishAccessoryName(name: string): void {
    const info = this.accessory.getService(this.hap.Service.AccessoryInformation);
    info?.setCharacteristic(this.hap.Characteristic.Name, name);
  }

  private publishServiceName(service: Service, name: string, key: string): void {
    const { Characteristic } = this.hap;
    service.displayName = name;
    service.addOptionalCharacteristic(Characteristic.Name);
    service.setCharacteristic(Characteristic.Name, name);
    service.addOptionalCharacteristic(Characteristic.ConfiguredName);
    this.watchConfiguredName(service, key);
    // updateValue pushes the LK name without invoking onSet. onSet is only the Home app rename,
    // which is stored and never sent to LK. setValue would wait on that handler and race it.
    service.updateCharacteristic(Characteristic.ConfiguredName, name);
  }

  private watchConfiguredName(service: Service, key: string): void {
    if (this.watchedNames.has(service)) {
      return;
    }
    this.watchedNames.add(service);
    const { Characteristic } = this.hap;
    service.addOptionalCharacteristic(Characteristic.ConfiguredName);
    service.getCharacteristic(Characteristic.ConfiguredName).onSet((value) => {
      const names = this.configuredNames();
      names[key] = String(value);
      this.accessory.context.configuredNames = names;
    });
  }

  private configuredNames(): Record<string, string> {
    const current = this.accessory.context.configuredNames;
    if (current && typeof current === 'object' && !Array.isArray(current)) {
      return current as Record<string, string>;
    }
    return {};
  }

  private writeStaticInformation(): void {
    const { Characteristic, Service } = this.hap;
    const info = this.accessory.getService(Service.AccessoryInformation);
    if (!info) {
      return;
    }
    info.setCharacteristic(Characteristic.Manufacturer, 'LK Systems');
    info.setCharacteristic(Characteristic.Model, this.deviceRole);
    info.setCharacteristic(Characteristic.SerialNumber, this.mac);
  }

  private writeBattery(measurement: SenseMeasurements): void {
    if (typeof measurement.currentBattery !== 'number') {
      return;
    }
    const { Service, Characteristic } = this.hap;
    const percent = clampBatteryPercent(measurement.currentBattery);
    let battery = this.accessory.getService(Service.Battery);
    const created = !battery;
    if (!battery) {
      battery = this.accessory.addService(Service.Battery, `${this.roomName} Battery`);
    }
    this.watchConfiguredName(battery, 'battery');
    if (created) {
      this.publishServiceName(battery, `${this.roomName} Battery`, 'battery');
    }
    battery.getCharacteristic(Characteristic.BatteryLevel).updateValue(percent);
    const low = Characteristic.StatusLowBattery;
    battery.getCharacteristic(low).updateValue(
      percent <= 20 ? low.BATTERY_LEVEL_LOW : low.BATTERY_LEVEL_NORMAL,
    );
    battery.getCharacteristic(Characteristic.ChargingState)
      .updateValue(Characteristic.ChargingState.NOT_CHARGEABLE);
  }

  private writeHumidity(percent: number): void {
    const { Service, Characteristic } = this.hap;
    let humidity = this.accessory.getService(Service.HumiditySensor);
    const created = !humidity;
    if (!humidity) {
      humidity = this.accessory.addService(Service.HumiditySensor, `${this.roomName} Humidity`);
    }
    this.watchConfiguredName(humidity, 'humidity');
    if (created) {
      this.publishServiceName(humidity, `${this.roomName} Humidity`, 'humidity');
    }
    const reading = humidity.getCharacteristic(Characteristic.CurrentRelativeHumidity);
    reading.setProps({ minValue: 0, maxValue: 100, minStep: 0.1 });
    reading.updateValue(percent);
  }

  private characteristic(type: CharacteristicCtor) {
    return this.thermostat.getCharacteristic(type);
  }
}
