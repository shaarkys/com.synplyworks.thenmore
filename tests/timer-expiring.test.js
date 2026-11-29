'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const test = require('node:test');
const { setImmediate } = require('node:timers/promises');
const vm = require('node:vm');

const appPath = require.resolve('../.homeybuild/app.js');
const compiledApp = fs.readFileSync(appPath, 'utf8');
const requireFromApp = createRequire(appPath);

class FlowCard extends EventEmitter {
  args = [];
  deliveries = [];

  registerArgumentAutocompleteListener() {}

  registerRunListener(listener) {
    this.runListener = listener;
  }

  async getArgumentValues() {
    return this.args;
  }

  async trigger(tokens, state) {
    this.deliveries.push(this.args.filter(args => this.runListener(args, state)).map(args => args.label));
  }
}

const lamp = { id: 'lamp', name: 'Lamp' };
const fan = { id: 'fan', name: 'Fan' };

function warning(label, leadTime, unit = 'seconds', device = lamp) {
  return { label, device, lead_time: leadTime, unit };
}

async function setup(t, warnings, storedTimers = []) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100_000 });
  const cards = new Map();
  const settings = new Map([['timers', storedTimers]]);
  const errors = [];
  const getCard = (id) => {
    if (!cards.has(id)) cards.set(id, new FlowCard());
    return cards.get(id);
  };
  const homey = {
    images: { createImage: async () => ({ unregister: async () => undefined }) },
    flow: { getActionCard: getCard, getConditionCard: getCard, getTriggerCard: getCard },
    api: { realtime() {} },
    clock: { getTimezone: () => 'UTC' },
    settings,
    setTimeout,
    clearTimeout,
  };
  class MockApp {
    log() {}

    error(message) { errors.push(message); }
  }
  const entry = { exports: {} };
  vm.runInNewContext(compiledApp, {
    module: entry,
    exports: entry.exports,
    require: (id) => id === 'homey' ? { App: MockApp } : requireFromApp(id),
    process,
    Date,
    setTimeout,
    clearTimeout,
  }, { filename: appPath });

  const app = new entry.exports();
  app.homey = homey;
  app.getDevice = async () => ({ ...lamp, capabilitiesObj: { onoff: { value: true, setable: true } } });
  app.createCapabilityListener = () => ({ destroy() {} });
  app.getOwnerApiClient = () => ({ request: async () => undefined });
  const expiring = getCard('timer_expiring');
  expiring.args = warnings;
  const finished = getCard('timer_finished');
  finished.args = [{ device: lamp, label: 'finished' }];
  await app.onInit();
  t.after(() => app.onUninit());

  return {
    app,
    errors,
    expiring,
    finished,
    start: (seconds) => getCard('then_more_on_off').runListener({
      device: lamp, time_on: seconds, ignore_when_on: 'no', overrule_longer_timeouts: 'yes',
    }),
    advance: async (ms) => {
      t.mock.timers.tick(ms);
      await setImmediate();
    },
  };
}

test('warns at each configured lead time and groups equivalent units by device', async (t) => {
  const { start, advance, expiring, finished, errors } = await setup(t, [
    warning('one minute', 1, 'minutes'),
    warning('sixty seconds', 60),
    warning('five seconds', 5),
    warning('different device', 60, 'seconds', fan),
    warning('longer than timer', 2, 'minutes'),
    warning('invalid', 0),
  ]);

  await start(90);
  await advance(29_999);
  assert.deepEqual(expiring.deliveries, []);
  await advance(1);
  assert.deepEqual(expiring.deliveries, [['one minute', 'sixty seconds']]);
  await advance(55_000);
  await advance(5000);
  assert.deepEqual(expiring.deliveries, [['one minute', 'sixty seconds'], ['five seconds']]);
  assert.deepEqual(finished.deliveries, [['finished']]);
  assert.deepEqual(errors, []);
});

test('warns at start when lead time equals the full timer duration', async (t) => {
  const { start, advance, expiring } = await setup(t, [warning('at start', 5)]);
  await start(5);
  await advance(1);
  assert.deepEqual(expiring.deliveries, [['at start']]);
});

test('replaces, updates and cancels scheduled warnings for a running timer', async (t) => {
  const { app, start, advance, expiring, finished } = await setup(t, [warning('original', 20)]);

  await start(30);
  await advance(1000);
  await start(60);
  await advance(9000);
  assert.deepEqual(expiring.deliveries, []);

  expiring.args = [warning('new lead', 10), warning('after cancellation', 2)];
  expiring.emit('update');
  await setImmediate();
  await advance(31_000);
  assert.deepEqual(expiring.deliveries, []);
  await advance(10_000);
  assert.deepEqual(expiring.deliveries, [['new lead']]);

  await app.cancelTimerById(lamp.id);
  await advance(10_000);
  assert.deepEqual(expiring.deliveries, [['new lead']]);
  assert.deepEqual(finished.deliveries, []);
});

test('restores future warnings and skips thresholds already reached before restart', async (t) => {
  const { advance, expiring, finished } = await setup(t, [warning('past', 30), warning('future', 5)], [{
    deviceId: lamp.id,
    deviceName: lamp.name,
    timeOn: 90,
    startTime: 30_000,
    offTime: 120_000,
    capability: 'onoff',
    value: true,
  }]);

  await advance(14_999);
  assert.deepEqual(expiring.deliveries, []);
  await advance(1);
  assert.deepEqual(expiring.deliveries, [['future']]);
  await advance(5000);
  assert.deepEqual(finished.deliveries, [['finished']]);
});
