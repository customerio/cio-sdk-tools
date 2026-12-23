const test = require('node:test');
const assert = require('node:assert');

const {
  workspaceReady,
} = require('../../dist/verify/areas/push/registration/workspace_ready');
const {
  deviceReady,
} = require('../../dist/verify/areas/push/registration/device_ready');
const {
  profileLinked,
  deviceLinkChecks,
} = require('../../dist/verify/areas/push/registration/profile_linked');
const { Ladder } = require('../../dist/verify/core/report/ladder');
require('../../dist/verify/areas/push/causes');

const authed = { available: true, authenticated: true, accountId: '1' };
const causes = (rung) => rung.checks.filter((c) => c.cause).map((c) => c.cause);
const check = (rung, id) => rung.checks.find((c) => c.id === id);

test('without the cio CLI the workspace rung skips and says how to get it', () => {
  const rung = workspaceReady({
    cio: {
      available: false,
      authenticated: false,
      reason:
        'the cio CLI is not installed — install it with `npm install -g @customerio/cli`',
    },
  });
  assert.strictEqual(Ladder.verdictOf(rung), 'skip');
  assert.match(rung.skipped, /@customerio\/cli/);
  // And names a cause, so the inconclusive result has something to act on.
  assert.deepStrictEqual(causes(rung), ['workspace.cio_unavailable']);
  const ladder = new Ladder();
  ladder.adopt(rung);
  assert.strictEqual(ladder.exitCode, 21);
  assert.deepStrictEqual(
    ladder.causes().map((cause) => [cause.code, cause.severity]),
    [['workspace.cio_unavailable', 'warning']]
  );
});

test('an unresolved workspace skips with the reason, rather than guessing one', () => {
  // Ambiguity is settled by the picker before the climb starts, so what reaches this rung
  // is a workspace or an explanation — never a guess.
  const rung = workspaceReady({
    cio: authed,
    resolution: {
      how: 'unresolved',
      candidates: [{ id: '1', name: 'One' }],
      unresolvedReason: 'workspace 999 is not one this login can read',
    },
  });
  assert.strictEqual(Ladder.verdictOf(rung), 'skip');
  assert.match(rung.skipped, /999 is not one this login can read/);
});

test('a missing APNs credential fails the workspace rung', () => {
  const rung = workspaceReady({
    cio: authed,
    resolution: {
      how: 'explicit',
      candidates: [],
      workspace: { id: '122175' },
    },
  });
  assert.strictEqual(Ladder.verdictOf(rung), 'fail');
  assert.deepStrictEqual(causes(rung), ['workspace.apns_credential_missing']);
});

test('a sandbox credential under a production build is the silent mismatch', () => {
  const rung = workspaceReady(
    {
      cio: authed,
      resolution: {
        how: 'explicit',
        candidates: [],
        workspace: { id: '122175' },
      },
      credential: { config: 'sandbox', username: 'AuthKey.p8' },
    },
    'production'
  );
  assert.strictEqual(Ladder.verdictOf(rung), 'fail');
  assert.deepStrictEqual(causes(rung), ['workspace.env_mismatch']);
  assert.match(
    check(rung, 'credential_environment').evidence.join(' '),
    /needs a production credential/
  );
});

test('development against sandbox passes', () => {
  const rung = workspaceReady(
    {
      cio: authed,
      resolution: {
        how: 'chosen',
        candidates: [{ id: '122175' }, { id: '94996' }],
        workspace: { id: '122175' },
      },
      credential: { config: 'sandbox' },
    },
    'development'
  );
  assert.strictEqual(Ladder.verdictOf(rung), 'pass');
  assert.match(
    check(rung, 'workspace_selected').evidence.join(' '),
    /chosen from 2 workspaces/
  );
});

test('a credential with no recorded environment warns instead of quietly skipping', () => {
  const rung = workspaceReady(
    {
      cio: authed,
      resolution: {
        how: 'explicit',
        candidates: [],
        workspace: { id: '94996' },
      },
      credential: { config: '', username: 'AuthKey.p8' },
    },
    'development'
  );
  assert.strictEqual(Ladder.verdictOf(rung), 'warn');
  assert.deepStrictEqual(causes(rung), ['workspace.credential_config_unknown']);
});

test('a named target that is not there fails; nothing named and nothing there skips', () => {
  const missing = deviceReady(
    { usable: [], ambiguous: [], selector: 'nope', installed: false },
    'io.example.app'
  );
  assert.strictEqual(Ladder.verdictOf(missing), 'fail');
  assert.deepStrictEqual(causes(missing), ['device.not_available']);

  const none = deviceReady(
    { usable: [], ambiguous: [], installed: false },
    'io.example.app'
  );
  assert.strictEqual(Ladder.verdictOf(none), 'skip');
  assert.match(none.skipped, /no booted simulator/);
});

test('several usable devices skip rather than picking one', () => {
  const rung = deviceReady(
    {
      usable: [
        { kind: 'simulator', name: 'A', udid: '1', state: 'booted' },
        { kind: 'device', name: 'B', udid: '2', state: 'connected' },
      ],
      ambiguous: [],
      installed: false,
    },
    'io.example.app'
  );
  assert.strictEqual(Ladder.verdictOf(rung), 'skip');
  assert.match(rung.skipped, /--device/);
});

test('an app that was never installed fails before the token is looked for', () => {
  const rung = deviceReady(
    {
      target: { kind: 'simulator', name: 'A', udid: '1', state: 'booted' },
      usable: [],
      ambiguous: [],
      installed: false,
    },
    'io.example.app'
  );
  assert.deepStrictEqual(causes(rung), ['device.app_not_installed']);
  assert.strictEqual(check(rung, 'token_registered'), undefined);
});

test('no stored token fails, and so does an anonymous device: push goes only to identified profiles', () => {
  const target = { kind: 'simulator', name: 'A', udid: '1', state: 'booted' };
  const noToken = deviceReady(
    {
      target,
      usable: [],
      ambiguous: [],
      installed: true,
      preferences: '/tmp/prefs',
      sdkVersion: { version: '4.9.0', source: 'Podfile.lock' },
      sdk: {
        sources: ['io.customer.sdk.io.example.app.shared.plist'],
        stores: { sdk: true, context: false, cdp: true },
      },
    },
    'io.example.app'
  );
  assert.strictEqual(Ladder.verdictOf(noToken), 'fail');
  assert.deepStrictEqual(causes(noToken).sort(), [
    'device.identity_anonymous',
    'device.token_unregistered',
  ]);

  const anonymous = deviceReady(
    {
      target,
      usable: [],
      ambiguous: [],
      installed: true,
      preferences: '/tmp/prefs',
      sdk: {
        pushDeviceToken: 'a'.repeat(64),
        anonymousId: 'anon-1',
        sources: [],
      },
    },
    'io.example.app'
  );
  assert.strictEqual(
    Ladder.verdictOf(anonymous),
    'fail',
    'an anonymous device must stop the climb before any send'
  );
  assert.deepStrictEqual(causes(anonymous), ['device.identity_anonymous']);
  const identity = anonymous.checks.find(
    (check) => check.id === 'identity_read'
  );
  assert.deepStrictEqual(identity.evidence, ['anonymous id only: anon-1']);
});

test('the token is never printed in full', () => {
  const token = 'b11ee5e4da66e72ef250' + 'c'.repeat(44);
  const rung = deviceReady(
    {
      target: { kind: 'simulator', name: 'A', udid: '1', state: 'booted' },
      usable: [],
      ambiguous: [],
      installed: true,
      preferences: '/tmp/prefs',
      sdk: {
        pushDeviceToken: token,
        userId: 'someone@example.com',
        sources: [],
      },
    },
    'io.example.app'
  );
  const printed = JSON.stringify(rung);
  assert.ok(!printed.includes(token), 'the full token leaked into the report');
  assert.match(printed, /b11ee5e4da66…/);
});

test('a profile with no devices at all is a different failure from a profile with the wrong one', () => {
  const input = { token: 't'.repeat(64), bundleId: 'io.example.app' };

  const empty = deviceLinkChecks(
    { cioId: 'c1', identifiers: {}, devices: [] },
    input
  );
  assert.deepStrictEqual(
    empty.map((c) => c.cause),
    ['profile.no_device_linked']
  );

  const stale = deviceLinkChecks(
    {
      cioId: 'c1',
      identifiers: {},
      devices: [{ id: 'x'.repeat(64), platform: 'ios', sdkVersion: '4.8.0' }],
    },
    input
  );
  assert.deepStrictEqual(
    stale.map((c) => c.cause),
    ['profile.token_not_linked']
  );
});

test('a linked device passes, and its smells are warnings alongside the pass', () => {
  const token = 't'.repeat(64);
  const checks = deviceLinkChecks(
    {
      cioId: 'c1',
      identifiers: {},
      devices: [
        {
          id: token,
          platform: 'ios',
          sdkVersion: '4.8.0',
          appIdentifier: 'io.example.other',
          pushEnabled: 'false',
        },
      ],
    },
    { token, bundleId: 'io.example.app' }
  );
  assert.strictEqual(checks[0].verdict, 'pass');
  // push_enabled is Customer.io's lagging copy: recorded, never judged.
  assert.match(
    checks[0].evidence.join(' '),
    /push_enabled false in Customer\.io/
  );
  assert.deepStrictEqual(
    checks.slice(1).map((c) => c.cause),
    ['profile.app_identifier_mismatch']
  );
});

test('the profile rung skips, never fails, when its inputs are missing', async () => {
  const cases = [
    [
      {
        cio: {
          available: true,
          authenticated: false,
          reason: 'not authenticated',
        },
      },
      /not authenticated/,
    ],
    [{ cio: authed }, /no workspace/],
    [{ cio: authed, environmentId: '1' }, /no identified user/],
    // An anonymous id is never looked up: push goes only to identified profiles.
    [
      { cio: authed, environmentId: '1', anonymousId: 'anon-1', token: 't' },
      /no identified user/,
    ],
    [{ cio: authed, environmentId: '1', userId: 'a@b.c' }, /no push token/],
  ];
  for (const [input, expected] of cases) {
    const rung = await profileLinked(input);
    assert.strictEqual(Ladder.verdictOf(rung), 'skip');
    assert.match(rung.skipped, expected);
  }
});

test('the push transport comes from the linked SDK product, not an assumption', () => {
  const {
    providerFrom,
  } = require('../../dist/verify/areas/push/registration/project_wiring');
  // An iOS app delivering push over Firebase needs an FCM credential; assuming APNs
  // convicted a correctly wired app with workspace.apns_credential_missing.
  assert.strictEqual(
    providerFrom(['CioDataPipelines', 'CioMessagingPushFCM']),
    'fcm'
  );
  assert.strictEqual(providerFrom(['CioMessagingPushAPN']), 'apns');
  assert.strictEqual(
    providerFrom(['CioMessagingPushAPN', 'CioMessagingPushFCM']),
    'apns'
  );
  assert.strictEqual(providerFrom([]), 'apns');
});

test('a workspace with no APNs credential is named as missing, not as a lookup that failed', async () => {
  const {
    pushCredential,
  } = require('../../dist/verify/areas/push/credentials');
  // The API's answer for workspace 100585, which has no APNs key.
  const missing = await pushCredential('100585', 'apns', async () => ({
    ok: false,
    error: 'API error 404: not found',
  }));
  assert.deepStrictEqual(missing, { ok: true });
  const rung = workspaceReady(
    {
      cio: authed,
      provider: 'apns',
      resolution: {
        how: 'flag',
        workspace: { id: '100585', name: 'Mobile: xReact Native FCM' },
        candidates: [],
      },
      credential: missing.credential,
    },
    'development'
  );
  assert.deepStrictEqual(causes(rung), ['workspace.apns_credential_missing']);

  // Any other failure still says the credential could not be read.
  const denied = await pushCredential('100585', 'apns', async () => ({
    ok: false,
    error: 'API error 403: forbidden',
  }));
  assert.strictEqual(denied.ok, false);
});

test('--device by name takes the running simulator, and refuses two running under one name', () => {
  const { selectTarget } = require('../../dist/verify/platform/ios/device');
  const sim = (udid, state) => ({
    kind: 'simulator',
    name: 'iPhone 16',
    udid,
    state,
  });
  const off = [sim('1688FDB0', 'shutdown'), sim('008B1517', 'shutdown')];

  const picked = selectTarget([...off, sim('2B0C8B8F', 'booted')], 'iPhone 16');
  assert.strictEqual(
    picked.target.udid,
    '2B0C8B8F',
    'a shut-down simulator of the same name was taken first'
  );

  const two = selectTarget(
    [...off, sim('2B0C8B8F', 'booted'), sim('AAAA0000', 'booted')],
    'iPhone 16'
  );
  assert.strictEqual(two.target, undefined);
  assert.strictEqual(two.ambiguous.length, 2);

  // Only shut-down matches: nothing usable, and the device rung says why.
  const none = selectTarget(off, 'iPhone 16');
  assert.strictEqual(none.target, undefined);
  const rung = deviceReady(
    {
      usable: [],
      ambiguous: none.ambiguous,
      matched: none.matched,
      selector: 'iPhone 16',
      installed: false,
    },
    'io.example.app'
  );
  assert.deepStrictEqual(causes(rung), ['device.not_available']);
  assert.ok(
    rung.checks[0].evidence.includes(
      'named, but shutdown: iPhone 16 (1688FDB0)'
    )
  );
});

test('an iOS app on Firebase needs a workspace that sends iOS through Firebase', () => {
  const facts = (platform, config) => ({
    cio: authed,
    platform,
    provider: 'fcm',
    resolution: {
      how: 'explicit',
      candidates: [],
      workspace: { id: '122348' },
    },
    credential: { config },
  });
  const ios = workspaceReady(facts('ios', ''));
  assert.deepStrictEqual(causes(ios), ['workspace.fcm_ios_not_enabled']);
  assert.match(
    check(ios, 'push_credential').evidence.join(' '),
    /config is empty, not "allow_ios"/
  );

  assert.strictEqual(
    Ladder.verdictOf(workspaceReady(facts('ios', 'allow_ios'))),
    'pass'
  );
  // Android has no such setting: its FCM credential sends to Android either way.
  assert.strictEqual(
    Ladder.verdictOf(workspaceReady(facts('android', ''))),
    'pass'
  );
});

test("the keys the app and its extension run with are checked against the workspace's", () => {
  const facts = (keys) => ({
    cio: authed,
    platform: 'ios',
    provider: 'apns',
    resolution: {
      how: 'explicit',
      candidates: [],
      workspace: { id: '94996', name: 'Mobile: Expo' },
    },
    credential: { config: 'sandbox' },
    keys: {
      workspaceKeys: [{ key: '79ea5300000000000000', source: 'Expo Testbed' }],
      ...keys,
    },
  });

  const held = workspaceReady(
    facts({ sdkKey: '79ea5300000000000000' }),
    'development'
  );
  assert.strictEqual(check(held, 'sdk_key').verdict, 'pass');
  assert.match(check(held, 'sdk_key').label, /App reports to Mobile: Expo/);
  // A real key is never printed whole.
  assert.match(
    check(held, 'sdk_key').evidence[0],
    /79ea53…, from source "Expo Testbed"/
  );

  // A key from another workspace and a dead one read the same here: nothing this workspace issued.
  const foreign = workspaceReady(
    facts({ sdkKey: 'localsmoke_cdp_key', sdkKeyChecked: true }),
    'development'
  );
  assert.deepStrictEqual(causes(foreign), ['workspace.sdk_key_foreign']);
  assert.match(
    check(foreign, 'sdk_key').detail,
    /localsmoke_cdp_key, which no source in this workspace issued/
  );

  const extension = workspaceReady(
    facts({
      extensionKey: {
        value: 'test-cdp-api-key',
        site: 'NotificationService/Env.swift:5',
      },
    }),
    'development'
  );
  assert.deepStrictEqual(causes(extension), [
    'workspace.extension_key_foreign',
  ]);
  assert.match(
    check(extension, 'extension_key').evidence.join(' '),
    /Env\.swift:5 runs with key test-cdp-api-key/
  );

  // A key read from a store this tool hasn't checked for the SDK's version may be no key at all.
  const unchecked = workspaceReady(
    facts({ sdkKey: 'localsmoke_cdp_key' }),
    'development'
  );
  assert.strictEqual(check(unchecked, 'sdk_key').verdict, 'skip');
  assert.deepStrictEqual(causes(unchecked), ['device.sdk_state_unreadable']);

  // The SDK's own state line gives the key's first characters, which is enough to place it.
  assert.strictEqual(
    check(
      workspaceReady(facts({ sdkKeyPrefix: '79ea5300' }), 'development'),
      'sdk_key'
    ).verdict,
    'pass'
  );
  assert.deepStrictEqual(
    causes(workspaceReady(facts({ sdkKeyPrefix: '1a2b3c4d' }), 'development')),
    ['workspace.sdk_key_foreign']
  );

  // Keys that could not be listed prove nothing either way.
  const unread = workspaceReady(
    facts({ sdkKey: 'abc', error: 'API error 403' }),
    'development'
  );
  assert.strictEqual(check(unread, 'sdk_key').verdict, 'skip');
});

const {
  androidDeviceReady,
} = require('../../dist/verify/areas/push/registration/android_device');

test('an answer from Firebase is enough, whatever 8.8.8.8 does', () => {
  const facts = (network) => ({
    target: { serial: 'emulator-5554', kind: 'emulator', model: 'sdk' },
    usable: [],
    installed: true,
    permissionGranted: true,
    network,
    sdk: {
      deviceToken: 'a'.repeat(140),
      userId: 'ami@customer.io',
      sources: [],
    },
  });
  const network = (rung) => check(rung, 'network_reachable');
  assert.strictEqual(
    network(androidDeviceReady(facts({ ip: false, dns: true }), 'io.app'))
      .verdict,
    'pass'
  );
  assert.strictEqual(
    network(androidDeviceReady(facts({ ip: false, dns: false }), 'io.app'))
      .cause,
    'device.no_network'
  );
  assert.strictEqual(
    network(androidDeviceReady(facts({ ip: true, dns: false }), 'io.app'))
      .cause,
    'device.dns_unresolved'
  );
});

test('a build that is not debuggable is said to be unreadable, not to have no token', () => {
  const rung = androidDeviceReady(
    {
      target: { serial: 'emulator-5554', kind: 'emulator', model: 'sdk' },
      usable: [],
      installed: true,
      permissionGranted: true,
      network: { ip: true, dns: true },
      sdk: {
        sources: [],
        notDebuggable: true,
        error: 'run-as: package not debuggable: io.customer.testbed.expo',
      },
    },
    'io.customer.testbed.expo'
  );
  assert.deepStrictEqual(causes(rung), ['device.build_not_debuggable']);
  assert.strictEqual(check(rung, 'token_registered'), undefined);
  assert.strictEqual(check(rung, 'identity_read'), undefined);
});

test('the shared wiring causes no longer send an Android app to the iOS docs', () => {
  const { resolveCause } = require('../../dist/verify/core/report/causes');
  require('../../dist/verify/areas/push/causes');
  for (const code of [
    'wiring.sdk_absent',
    'wiring.init_absent',
    'wiring.init_not_at_launch',
  ]) {
    const cause = resolveCause(code);
    assert.doesNotMatch(cause.docs ?? '', /\/ios\//, code);
  }
  assert.match(
    resolveCause('wiring.init_absent').remedy,
    /Application\.onCreate on Android/
  );
});

test('a push that never arrived gets advice for both platforms', () => {
  const { resolveCause } = require('../../dist/verify/core/report/causes');
  require('../../dist/verify/areas/push/causes');
  const remedy = resolveCause('runtime.push_never_arrived').remedy;
  assert.match(remedy, /iOS simulator/);
  assert.match(
    remedy,
    /Android device .* Wi-Fi off and on, or cold-boot the emulator/
  );
});

test('a profile or device not there yet opens the app once, then waits for it', async () => {
  const opened = [];
  let reads = 0;
  const device = { id: 'token-1', platform: 'android', sdkVersion: '6.13.1' };
  const input = (find) => ({
    cio: authed,
    environmentId: '122348',
    userId: 'david@cio.com',
    token: 'token-1',
    candidates: [],
    settle: { maxMs: 200, pollMs: 10 },
    find,
    foreground: async () => {
      opened.push('opened');
      return 'monkey launch';
    },
  });

  // The device reaches Customer.io only after the app has been opened again.
  const rung = await profileLinked(
    input(async () => {
      reads += 1;
      return {
        cioId: 'c1',
        identifiers: {},
        devices: opened.length > 0 && reads > 2 ? [device] : [],
      };
    })
  );
  assert.strictEqual(Ladder.verdictOf(rung), 'pass');
  assert.deepStrictEqual(opened, ['opened']);
  assert.match(
    check(rung, 'profile_found').evidence.join(' '),
    /opened the app \(monkey launch\)/
  );

  // Already linked: the app is left alone.
  opened.length = 0;
  await profileLinked(
    input(async () => ({ cioId: 'c1', identifiers: {}, devices: [device] }))
  );
  assert.deepStrictEqual(opened, []);
});

test('the profile causes say to keep the app open after logging in', () => {
  const { resolveCause } = require('../../dist/verify/core/report/causes');
  require('../../dist/verify/areas/push/causes');
  for (const code of ['profile.not_found', 'profile.token_not_linked']) {
    assert.match(
      resolveCause(code).remedy,
      /keep (the app|it) open for about 30 seconds/,
      code
    );
  }
});

test("a store the tool hasn't checked for this SDK version proves nothing missing, and the SDK's own word does", () => {
  const target = { kind: 'simulator', name: 'A', udid: '1', state: 'booted' };
  const base = {
    target,
    usable: [],
    ambiguous: [],
    installed: true,
    preferences: '/tmp/prefs',
    sdk: { sources: [], stores: { sdk: true, context: false, cdp: true } },
  };

  for (const sdkVersion of [
    undefined,
    { version: '6.0.0', source: 'Podfile.lock' },
  ]) {
    const unread = deviceReady({ ...base, sdkVersion }, 'io.example.app');
    assert.strictEqual(Ladder.verdictOf(unread), 'skip');
    assert.deepStrictEqual(causes(unread), [
      'device.sdk_state_unreadable',
      'device.sdk_state_unreadable',
    ]);
  }
  const unread = deviceReady(
    { ...base, sdkVersion: { version: '6.0.0', source: 'Podfile.lock' } },
    'io.example.app'
  );
  assert.match(
    unread.checks.find((each) => each.id === 'token_registered').detail,
    /6\.0\.0\) is not a version this tool has checked/
  );

  // The SDK's state line says outright that it has no token and no user.
  const said = deviceReady(
    { ...base, stateLine: { anonymous: true, noToken: true, at: '' } },
    'io.example.app'
  );
  assert.deepStrictEqual(causes(said).sort(), [
    'device.identity_anonymous',
    'device.token_unregistered',
  ]);
  assert.deepStrictEqual(
    said.checks.find((each) => each.id === 'token_registered').evidence,
    ['the SDK says it holds no token']
  );

  // A token and user from elsewhere (--token, --user, or the state line) pass, naming the source.
  const given = deviceReady(
    {
      ...base,
      sdk: {
        ...base.sdk,
        pushDeviceToken: 'a'.repeat(64),
        userId: 'u-42',
        sources: ['--token', '--user'],
      },
    },
    'io.example.app'
  );
  assert.strictEqual(Ladder.verdictOf(given), 'pass');
});

test("Android's stores say nothing missing for an SDK version the tool hasn't checked", () => {
  const facts = (extra) => ({
    target: { serial: 'emulator-5554', kind: 'emulator', model: 'sdk' },
    usable: [],
    installed: true,
    permissionGranted: true,
    network: { ip: true, dns: true },
    sdk: {
      sources: ['io.customer.sdk.io.app.xml'],
      stores: { sdk: true, cdp: true },
    },
    ...extra,
  });
  const unread = androidDeviceReady(facts({}), 'io.app');
  assert.deepStrictEqual(causes(unread), [
    'device.sdk_state_unreadable',
    'device.sdk_state_unreadable',
  ]);
  const checked = androidDeviceReady(
    facts({ sdkVersion: { version: '4.23.2', source: 'Gradle' } }),
    'io.app'
  );
  assert.deepStrictEqual(causes(checked).sort(), [
    'device.identity_anonymous',
    'device.token_unregistered',
  ]);
});

test('--user and --token reach the run as what the person said', () => {
  const { settingsFrom } = require('../../dist/verify/areas/push/options');
  assert.deepStrictEqual(settingsFrom({ user: 'u-42', token: 'abc' }).given, {
    userId: 'u-42',
    token: 'abc',
  });
  assert.deepStrictEqual(settingsFrom({}).given, {
    userId: undefined,
    token: undefined,
  });
});

test('--token never replaces the token the device holds, and says so when they differ', () => {
  const {
    settleToken,
    fillIn,
  } = require('../../dist/verify/areas/push/registration/device_ready');
  const mine = 'a'.repeat(64);
  const other = 'b'.repeat(64);
  // The device gave nothing: --token is used.
  assert.deepStrictEqual(settleToken(undefined, other), {
    token: other,
    fromGiven: true,
  });
  // The device holds one, and --token is the same or absent: the device's.
  assert.deepStrictEqual(settleToken(mine, mine), {
    token: mine,
    fromGiven: false,
  });
  assert.deepStrictEqual(settleToken(mine, undefined), {
    token: mine,
    fromGiven: false,
  });
  // They differ: the device's, with a note naming both, cut.
  const differ = settleToken(mine, other);
  assert.strictEqual(differ.token, mine);
  assert.strictEqual(differ.fromGiven, false);
  assert.match(
    differ.note,
    /--token ignored.*differs.*holds \(bbbbbbbbbbbb…, not aaaaaaaaaaaa…\)/
  );
  assert.ok(
    !differ.note.includes('a'.repeat(13)) &&
      !differ.note.includes('b'.repeat(13))
  );

  // The iOS fill-in follows it: the store's token stays, and the note is in the sources.
  const filled = fillIn(
    { pushDeviceToken: mine, sources: ['prefs.plist'], stores: {} },
    undefined,
    { token: other }
  );
  assert.strictEqual(filled.pushDeviceToken, mine);
  assert.ok(filled.sources.some((source) => /--token.*differs/.test(source)));
  assert.ok(!filled.sources.includes('--token'));
  // From the SDK's state line too.
  const fromLine = fillIn(
    { sources: [], stores: {} },
    { token: mine },
    { token: other }
  );
  assert.strictEqual(fromLine.pushDeviceToken, mine);
  // Nothing on the device: --token fills it in.
  assert.strictEqual(
    fillIn({ sources: [], stores: {} }, undefined, { token: other })
      .pushDeviceToken,
    other
  );
});

test('a current SDK major is one whose stores this tool has checked', () => {
  const {
    versionChecked,
    sdkKeyTrusted,
  } = require('../../dist/verify/platform/sdk_version');
  const {
    deviceReady,
  } = require('../../dist/verify/areas/push/registration/device_ready');
  assert.strictEqual(versionChecked('ios', '5.6.2'), true);
  assert.strictEqual(versionChecked('android', '5.3.0'), true);
  assert.strictEqual(
    versionChecked('ios', '6.0.0'),
    false,
    'the next major is still unchecked'
  );
  assert.strictEqual(versionChecked('android', '6.0.0'), false);

  // An identified user and a store with no token: the same finding on 4.x and 5.x.
  const facts = (version) => ({
    target: {
      kind: 'simulator',
      name: 'iPhone 16',
      udid: 'U1',
      state: 'booted',
    },
    usable: [],
    ambiguous: [],
    installed: true,
    preferences: '/tmp/prefs',
    sdk: {
      userId: 'u-1',
      sources: ['prefs.plist'],
      stores: { sdk: true, context: true, cdp: true },
    },
    sdkVersion: { version, source: 'Podfile.lock' },
  });
  const found = (version) =>
    deviceReady(facts(version), 'io.example.app')
      .checks.map((check) => check.cause)
      .filter(Boolean);
  assert.ok(found('4.13.0').includes('device.token_unregistered'));
  assert.ok(
    found('5.4.7').includes('device.token_unregistered'),
    found('5.4.7').join()
  );

  // A key guessed from the newest Segment store's name may be another Segment SDK's: on 5.x it
  // settles nothing, so it cannot fail the app as a foreign key.
  assert.strictEqual(sdkKeyTrusted('ios', '5.4.7', true), false);
  assert.strictEqual(sdkKeyTrusted('ios', '5.4.7', false), true);
  assert.strictEqual(
    sdkKeyTrusted('ios', '4.13.0', true),
    true,
    'earlier majors are unchanged'
  );
  assert.strictEqual(sdkKeyTrusted('android', '5.3.0', false), true);
  assert.strictEqual(sdkKeyTrusted('ios', undefined, false), false);
});

test("an 'auto' APNs credential follows the environment the device reports", () => {
  const rungFor = (apsEnvironment, sdkVersion) =>
    workspaceReady(
      {
        cio: authed,
        resolution: {
          how: 'explicit',
          candidates: [],
          workspace: { id: '122175' },
        },
        credential: { config: 'auto', username: 'AuthKey.p8' },
      },
      apsEnvironment,
      sdkVersion
    );
  // A production build goes to production under auto, as the credential would send it anyway.
  const production = rungFor('production', '5.4.7');
  assert.strictEqual(Ladder.verdictOf(production), 'pass');
  assert.deepStrictEqual(causes(production), []);
  // A development build is sent to sandbox only when the device reports the sandbox
  // environment, which the iOS SDK does from 5.3.0.
  for (const version of ['5.3.0', '5.4.7']) {
    const reported = rungFor('development', version);
    assert.strictEqual(Ladder.verdictOf(reported), 'pass', version);
    assert.match(
      check(reported, 'credential_environment').evidence.join(' '),
      /auto/
    );
  }
  for (const version of ['5.2.9', '4.13.0', undefined]) {
    const unconfirmed = rungFor('development', version);
    assert.strictEqual(Ladder.verdictOf(unconfirmed), 'warn', String(version));
    assert.deepStrictEqual(
      causes(unconfirmed),
      ['workspace.credential_auto_unconfirmed'],
      String(version)
    );
  }
  // The fixed environments are judged as before.
  assert.deepStrictEqual(
    causes(
      workspaceReady(
        {
          cio: authed,
          resolution: {
            how: 'explicit',
            candidates: [],
            workspace: { id: '122175' },
          },
          credential: { config: 'sandbox', username: 'a' },
        },
        'production',
        '5.4.7'
      )
    ),
    ['workspace.env_mismatch']
  );
});

test('an auto credential is judged on the environment the device record saved, which is what it routes on', async () => {
  const input = (apnsEnvironment, extra = {}) => ({
    cio: authed,
    environmentId: '122175',
    userId: 'david@cio.com',
    token: 'token-1',
    candidates: [],
    settle: { maxMs: 0, pollMs: 10 },
    autoSandboxExpected: true,
    find: async () => ({
      cioId: 'c1',
      identifiers: {},
      devices: [
        {
          id: 'token-1',
          platform: 'ios',
          sdkVersion: '5.6.2',
          apnsEnvironment,
        },
      ],
    }),
    ...extra,
  });

  const sandbox = await profileLinked(input('sandbox'));
  assert.strictEqual(Ladder.verdictOf(sandbox), 'pass');
  assert.strictEqual(check(sandbox, 'device_apns_environment').verdict, 'pass');

  // Saved as production: auto sends a campaign to production, which refuses a sandbox token.
  const production = await profileLinked(input('production'));
  assert.strictEqual(
    check(production, 'device_apns_environment').cause,
    'profile.apns_environment_not_sandbox'
  );
  assert.strictEqual(Ladder.verdictOf(production), 'fail');

  // Never saved: said, and not failed, because a new login may not have reached Customer.io.
  const missing = await profileLinked(input(undefined));
  assert.strictEqual(
    check(missing, 'device_apns_environment').cause,
    'profile.apns_environment_missing'
  );
  assert.strictEqual(Ladder.verdictOf(missing), 'warn');

  // The services side lowercases and trims the value before it routes on it.
  const spaced = await profileLinked(input(' Sandbox '));
  assert.strictEqual(check(spaced, 'device_apns_environment').verdict, 'pass');
  assert.strictEqual(Ladder.verdictOf(spaced), 'pass');

  // A teammate whose role hides device data reads a mask: the value is unknown, not production.
  const masked = await profileLinked(input('******'));
  assert.strictEqual(
    check(masked, 'device_apns_environment').cause,
    'profile.apns_environment_missing'
  );
  assert.strictEqual(Ladder.verdictOf(masked), 'warn');

  // A credential that is not auto, or a production build, has nothing to check here.
  const unasked = await profileLinked(
    input('production', { autoSandboxExpected: false })
  );
  assert.strictEqual(
    unasked.checks.some((c) => c.id === 'device_apns_environment'),
    false
  );
});

test('only an auto credential with a development build needs the device to report sandbox', () => {
  const {
    needsSandboxReport,
  } = require('../../dist/verify/areas/push/registration/workspace_ready');
  const facts = (config, provider = 'apns') => ({
    provider,
    credential: { config },
  });
  assert.strictEqual(needsSandboxReport(facts('auto'), 'development'), true);
  assert.strictEqual(needsSandboxReport(facts('auto'), 'production'), false);
  assert.strictEqual(
    needsSandboxReport(facts('sandbox'), 'development'),
    false
  );
  assert.strictEqual(
    needsSandboxReport(facts('auto', 'fcm'), 'development'),
    false
  );
  assert.strictEqual(needsSandboxReport(facts('auto'), undefined), false);
});

test('an Android key guessed from a store name is inferred, and the flow does not trust it on SDK 5', () => {
  const {
    useStoreNameAsKey,
  } = require('../../dist/verify/platform/android/device');
  const { workspaceKeyInput } = require('../../dist/verify/areas/push/android_flow');

  // The SDK's own settings were unreadable, so the key is only the first store's name.
  const guessed = { sources: [] };
  useStoreNameAsKey(guessed, 'analytics-android-abc123.xml');
  assert.strictEqual(guessed.writeKey, 'abc123');
  assert.strictEqual(guessed.writeKeyInferred, true);

  const input = (sdk, version) =>
    workspaceKeyInput({ sdk, sdkVersion: { version, source: 'test' } });
  // On major 5 another Segment SDK in the app may own that store: the key proves nothing.
  assert.strictEqual(input(guessed, '5.3.0').sdkKey, 'abc123');
  assert.strictEqual(input(guessed, '5.3.0').sdkKeyChecked, false);
  // On a checked major below 5 the guess is still trusted, as on iOS.
  assert.strictEqual(input(guessed, '4.9.0').sdkKeyChecked, true);

  // A key the SDK reported stays as it was, and is trusted.
  const reported = { sources: [], writeKey: 'real-key' };
  useStoreNameAsKey(reported, 'analytics-android-real-key.xml');
  assert.strictEqual(reported.writeKey, 'real-key');
  assert.strictEqual(reported.writeKeyInferred, undefined);
  assert.strictEqual(input(reported, '5.3.0').sdkKeyChecked, true);
});
