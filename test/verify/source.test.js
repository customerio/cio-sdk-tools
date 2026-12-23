const test = require('node:test');
const assert = require('node:assert');

const {
  analyzeSources,
  enclosingScope,
  extensionKey,
  forwardsToSdk,
  resolveRunsAtLaunch,
} = require('../../dist/verify/platform/ios/source');

const file = (p, text) => ({ path: p, absolutePath: `/${p}`, text });

test('initialize inside a launch method resolves directly', () => {
  const text = `
class AppDelegate: UIResponder, UIApplicationDelegate {
    func application(_ app: UIApplication, didFinishLaunchingWithOptions o: [AnyHashable: Any]?) -> Bool {
        CustomerIO.initialize(withConfig: config)
        return true
    }
}`;
  const { initSites } = analyzeSources([file('AppDelegate.swift', text)]);
  assert.strictEqual(initSites.length, 1);
  assert.strictEqual(initSites[0].runsAtLaunch, true);
});

test('initialize behind a helper called from launch still resolves — the common shape', () => {
  const text = `
class AppDelegate: UIResponder, UIApplicationDelegate {
    func application(_ app: UIApplication, didFinishLaunchingWithOptions o: [AnyHashable: Any]?) -> Bool {
        setUpCustomerIO()
        return true
    }

    func setUpCustomerIO() {
        CustomerIO.initialize(withConfig: config)
    }
}`;
  const { initSites } = analyzeSources([file('AppDelegate.swift', text)]);
  assert.strictEqual(initSites[0].runsAtLaunch, true);
});

test('a helper called from another file resolves too', () => {
  const app = `
class AppDelegate: UIResponder, UIApplicationDelegate {
    func application(_ app: UIApplication, didFinishLaunchingWithOptions o: [AnyHashable: Any]?) -> Bool {
        Bootstrap.start()
        return true
    }
}`;
  const boot = `
enum Bootstrap {
    static func start() {
        CustomerIO.initialize(withConfig: config)
    }
}`;
  const { initSites } = analyzeSources([
    file('AppDelegate.swift', app),
    file('Bootstrap.swift', boot),
  ]);
  assert.strictEqual(initSites[0].runsAtLaunch, true);
});

test('initialize in a SwiftUI body is the one positively wrong answer', () => {
  const text = `
struct RootView: View {
    var body: some View {
        Text("hi").onAppear {
            CustomerIO.initialize(withConfig: config)
        }
    }
}`;
  const { initSites } = analyzeSources([file('RootView.swift', text)]);
  assert.strictEqual(initSites[0].runsAtLaunch, false);
});

test('an unreachable helper is unknown, not a failure', () => {
  const text = `
enum Setup {
    static func configureAnalytics() {
        CustomerIO.initialize(withConfig: config)
    }
}`;
  const { initSites } = analyzeSources([file('Setup.swift', text)]);
  assert.strictEqual(initSites[0].runsAtLaunch, 'unknown');
});

test('a declaration is not a call site', () => {
  // `setUp()` is only ever declared here; nothing calls it, so nothing is proven.
  assert.strictEqual(
    resolveRunsAtLaunch('func setUp()', [
      'func setUp() {\n  CustomerIO.initialize(\n}',
    ]),
    'unknown'
  );
});

test('enclosingScope picks the nearest declaration, not the first in the file', () => {
  const text = `
func application(_ a: UIApplication) -> Bool {
}

func later() {
  CustomerIO.initialize(
`;
  assert.match(enclosingScope(text), /func later/);
});

test('forwarding is found for both SDK entry points and a stored instance', () => {
  const sharedApn =
    'import CioMessagingPushAPN\nMessagingPushAPN.shared.didReceive(request, withContentHandler: handler)';
  const shared =
    'import CioMessagingPush\nMessagingPush.shared.didReceive(request, withContentHandler: handler)';
  const stored =
    'import CioMessagingPush\nmessagingPush.didReceive(request, withContentHandler: handler)';
  for (const text of [shared, sharedApn, stored]) {
    assert.strictEqual(
      forwardsToSdk([file('NotificationService.swift', text)]).forwards,
      true
    );
  }
});

test('an override that answers the content handler itself does not count as forwarding', () => {
  const text = `
import CioMessagingPushAPN
class NotificationService: UNNotificationServiceExtension {
    override func didReceive(_ request: UNNotificationRequest, withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void) {
        contentHandler(request.content)
    }
}`;
  const result = forwardsToSdk([file('NotificationService.swift', text)]);
  assert.strictEqual(result.forwards, false);
  assert.strictEqual(result.declaresEntryPoint, true);
});

test('app group ids and log level are read out of the code', () => {
  const text = `
MessagingPushAPN.initializeForExtension(
    withConfig: MessagingPushConfigBuilder(cdpApiKey: key)
        .logLevel(.debug)
        .appGroupId("group.io.customer.sample")
        .build()
)`;
  const signals = analyzeSources([file('NotificationService.swift', text)]);
  assert.deepStrictEqual(signals.appGroupIds, ['group.io.customer.sample']);
  assert.strictEqual(signals.logLevel, 'debug');
});

const { simctlError } = require('../../dist/verify/platform/ios/device');

test("a missing app container is said plainly, not as simctl's header line", () => {
  const notInstalled =
    'An error was encountered processing the command (domain=NSPOSIXErrorDomain, code=2):\nThe operation couldn’t be completed. No such file or directory\nNo such file or directory\n';
  assert.strictEqual(
    simctlError(notInstalled),
    'simctl has no app with this bundle id on this simulator'
  );
  assert.strictEqual(
    simctlError(
      'An error was encountered processing the command (domain=com.apple.CoreSimulator.SimError, code=405):\nUnable to lookup in current state: Shutdown\n'
    ),
    'Unable to lookup in current state: Shutdown'
  );
  assert.strictEqual(simctlError(''), undefined);
});

const {
  deviceReachability,
  describeTarget,
  isUsable,
} = require('../../dist/verify/platform/ios/device');

test('a paired phone on a cable is usable even while its tunnel idles', () => {
  // devicectl, 2026-10-13: an iPhone 15 plugged in by cable, between commands.
  const cabled = deviceReachability({
    pairingState: 'paired',
    transportType: 'wired',
    tunnelState: 'disconnected',
  });
  assert.deepStrictEqual(cabled, { state: 'available', transport: 'usb' });
  assert.strictEqual(
    isUsable({ kind: 'device', name: 'x', udid: 'u', ...cabled }),
    true
  );
  assert.strictEqual(
    describeTarget({
      kind: 'device',
      name: 'iPhone',
      udid: 'u',
      osVersion: '18.0.1',
      ...cabled,
    }),
    'iPhone (device iOS 18.0.1, USB)'
  );

  assert.deepStrictEqual(
    deviceReachability({
      pairingState: 'paired',
      transportType: 'localNetwork',
      tunnelState: 'disconnected',
    }),
    { state: 'available', transport: 'wifi' }
  );
  assert.deepStrictEqual(
    deviceReachability({
      pairingState: 'paired',
      transportType: 'wired',
      tunnelState: 'connected',
    }),
    { state: 'connected', transport: 'usb' }
  );
});

test('a paired phone that is not reachable stays out of the list', () => {
  // devicectl, the same day: a second iPhone, paired months ago and nowhere near.
  const away = deviceReachability({
    pairingState: 'paired',
    tunnelState: 'unavailable',
  });
  assert.strictEqual(away.state, 'unavailable');
  assert.strictEqual(
    isUsable({ kind: 'device', name: 'x', udid: 'u', ...away }),
    false
  );
  assert.strictEqual(deviceReachability(undefined).state, 'unavailable');
});

test("the extension's key is read through the Env constant it names, comments ignored", () => {
  const nse = file(
    'NotificationServiceExtension/NotificationService.swift',
    'MessagingPushAPN.initializeForExtension(\n  withConfig: MessagingPushConfigBuilder(cdpApiKey: Env.CDP_API_KEY)\n)'
  );
  const env = file(
    'NotificationServiceExtension/Env.swift',
    'struct Env {\n  static let CDP_API_KEY = "abc123"\n}\n/*\nstruct Env {\n  static let CDP_API_KEY = "<API_KEY>"\n}\n*/\n// static let CDP_API_KEY = "old"'
  );
  assert.deepStrictEqual(extensionKey([nse], [nse, env]), {
    value: 'abc123',
    site: 'NotificationServiceExtension/Env.swift:2',
  });
});

test('a literal key at the call is read, and a name with two values is left unread', () => {
  const literal = file(
    'NSE/NotificationService.swift',
    'MessagingPushConfigBuilder(cdpApiKey: "test-cdp-api-key")'
  );
  assert.strictEqual(
    extensionKey([literal], [literal]).value,
    'test-cdp-api-key'
  );

  const named = file(
    'NSE/NotificationService.swift',
    'MessagingPushConfigBuilder(cdpApiKey: Env.key)'
  );
  const perBuild = file(
    'NSE/Env.swift',
    '#if USE_FCM\nstatic let key = "one"\n#else\nstatic let key = "two"\n#endif'
  );
  assert.strictEqual(extensionKey([named], [named, perBuild]), undefined);
  // Computed at runtime: nothing to read.
  const computed = file(
    'NSE/NotificationService.swift',
    'MessagingPushConfigBuilder(cdpApiKey: settings.key)'
  );
  assert.strictEqual(extensionKey([computed], [computed]), undefined);
});

test('the newest SDK store is read, and its name is the key the SDK runs with', async () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { readSdkState } = require('../../dist/verify/platform/ios/device');

  // An app that changed its key keeps a store for the old one.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cio-verify-'));
  const old = path.join(dir, 'com.segment.storage.localsmoke_key.plist');
  const current = path.join(
    dir,
    'com.segment.storage.5f660a00000000000000.plist'
  );
  fs.writeFileSync(old, '');
  fs.writeFileSync(current, '');
  fs.utimesSync(old, new Date('2026-07-01'), new Date('2026-07-01'));

  const state = await readSdkState(dir, 'io.customer.app');
  assert.strictEqual(state.cdpApiKey, '5f660a00000000000000');
  assert.deepStrictEqual(state.sources, [
    'com.segment.storage.5f660a00000000000000.plist',
  ]);
});

test("the SDK's own delivery context names the user and the key, ahead of the CDP layer's store", async () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { readSdkState } = require('../../dist/verify/platform/ios/device');

  const preferences = fs.mkdtempSync(path.join(os.tmpdir(), 'cio-verify-'));
  fs.writeFileSync(
    path.join(preferences, 'com.segment.storage.5f660a00000000000000.plist'),
    ''
  );
  const support = fs.mkdtempSync(path.join(os.tmpdir(), 'cio-verify-'));
  fs.writeFileSync(
    path.join(support, 'delivery_context.json'),
    JSON.stringify({
      userId: 'u-42',
      apiHost: 'cdp.customer.io/v1',
      cdpApiKey: '1a2b3c4d00000000',
    })
  );

  const state = await readSdkState(preferences, 'io.customer.app', support);
  assert.strictEqual(state.userId, 'u-42');
  assert.strictEqual(state.cdpApiKey, '1a2b3c4d00000000');
  assert.deepStrictEqual(state.stores, {
    sdk: false,
    context: true,
    cdp: true,
  });

  // Without the app opting into background delivery, the key stays off disk.
  fs.writeFileSync(
    path.join(support, 'delivery_context.json'),
    JSON.stringify({ userId: 'u-42' })
  );
  const keyless = await readSdkState(preferences, 'io.customer.app', support);
  assert.strictEqual(keyless.cdpApiKey, '5f660a00000000000000');
});

test('which stores were there is said apart from what they held', async () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { readSdkState } = require('../../dist/verify/platform/ios/device');

  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'cio-verify-'));
  const nothing = await readSdkState(
    empty,
    'io.customer.app',
    path.join(empty, 'missing')
  );
  assert.deepStrictEqual(nothing.stores, {
    sdk: false,
    context: false,
    cdp: false,
  });

  // The SDK's store is there and holds no token: that, and only that, says the SDK has none.
  fs.writeFileSync(path.join(empty, 'io.customer.app.shared.plist'), '');
  fs.writeFileSync(
    path.join(empty, 'io.customer.sdk.io.customer.app.shared.plist'),
    ''
  );
  const held = await readSdkState(empty, 'io.customer.app');
  assert.strictEqual(held.stores.sdk, true);
  assert.strictEqual(held.pushDeviceToken, undefined);
});

test('a key taken from the name of a CDP store is marked as inferred', async () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { readSdkState } = require('../../dist/verify/platform/ios/device');
  const preferences = fs.mkdtempSync(path.join(os.tmpdir(), 'cio-verify-'));
  fs.writeFileSync(
    path.join(preferences, 'com.segment.storage.5f660a00000000000000.plist'),
    ''
  );
  const inferred = await readSdkState(preferences, 'io.customer.app');
  assert.strictEqual(inferred.cdpApiKey, '5f660a00000000000000');
  assert.strictEqual(inferred.cdpApiKeyInferred, true);

  const support = fs.mkdtempSync(path.join(os.tmpdir(), 'cio-verify-'));
  fs.writeFileSync(
    path.join(support, 'delivery_context.json'),
    JSON.stringify({ cdpApiKey: '1a2b3c4d00000000' })
  );
  const said = await readSdkState(preferences, 'io.customer.app', support);
  assert.strictEqual(said.cdpApiKey, '1a2b3c4d00000000');
  assert.strictEqual(
    said.cdpApiKeyInferred,
    undefined,
    "the SDK's own word is not a guess"
  );
});

test('an extension that forwards the request without starting the SDK is found', () => {
  const { initializesSdk } = require('../../dist/verify/platform/ios/source');
  const {
    initializationCheck,
  } = require('../../dist/verify/areas/push/registration/project_wiring');
  const forwarding = `
import CioMessagingPushAPN
class NotificationService: UNNotificationServiceExtension {
    override func didReceive(_ request: UNNotificationRequest, withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void) {
        MessagingPushAPN.shared.didReceive(request, withContentHandler: contentHandler)
    }
}`;
  const started = `
class NotificationService: UNNotificationServiceExtension {
    override init() {
        super.init()
        MessagingPushAPN.initializeForExtension(withConfig: MessagingPushConfigBuilder(cdpApiKey: key).build())
    }
}`;
  assert.strictEqual(
    initializesSdk([file('NotificationService.swift', forwarding)]).initializes,
    false
  );
  for (const call of [
    'MessagingPushAPN.initializeForExtension(withConfig: config)',
    'MessagingPushFCM.initializeForExtension(withConfig: config)',
    'MessagingPush.initializeForExtension(withConfig: config)',
    'CustomerIO.initialize(withConfig: config)',
  ]) {
    assert.strictEqual(
      initializesSdk([file('NotificationService.swift', call)]).initializes,
      true,
      call
    );
  }
  // A call that only sits in a comment starts nothing.
  assert.strictEqual(
    initializesSdk([
      file(
        'NotificationService.swift',
        '// MessagingPushAPN.initializeForExtension(withConfig: config)'
      ),
    ]).initializes,
    false
  );

  const noInit = initializationCheck(
    [file('Ext/NotificationService.swift', forwarding)],
    [
      file('Ext/NotificationService.swift', forwarding),
      file(
        'App/AppDelegate.swift',
        'CustomerIO.initialize(withConfig: config)'
      ),
    ]
  );
  assert.strictEqual(noInit.verdict, 'warn');
  assert.strictEqual(noInit.cause, 'wiring.nse_not_initialized');
  assert.strictEqual(
    initializationCheck([file('Ext/NotificationService.swift', started)], [])
      .verdict,
    'pass'
  );
  // Started from shared code the extension links: found there, so not flagged.
  const shared = initializationCheck(
    [file('Ext/NotificationService.swift', forwarding)],
    [
      file('Ext/NotificationService.swift', forwarding),
      file('Shared/Boot.swift', started),
    ]
  );
  assert.strictEqual(shared.verdict, 'pass');
});

test("a siteId in a CDP store's settings does not make a guessed key the SDK's own", () => {
  const {
    applyStoreSettings,
  } = require('../../dist/verify/platform/ios/device');
  // Another Segment SDK in the app can share the plist, and a Customer.io destination adds a
  // site id to its settings, so a site id does not say whose key the store is named for.
  const settings = `{
  "integrations" => {
    "Customer.io" => {
      "siteId" => "04423b00000000000000"
    }
    "Segment.io" => {
      "apiKey" => "5f660a00000000000000"
    }
  }
}`;
  const state = {
    cdpApiKey: '5f660a00000000000000',
    cdpApiKeyInferred: true,
    sources: [],
    stores: { sdk: false, context: false, cdp: true },
  };
  applyStoreSettings(state, settings);
  assert.strictEqual(
    state.siteId,
    '04423b00000000000000',
    'the site id is still read'
  );
  assert.strictEqual(state.cdpApiKey, '5f660a00000000000000');
  assert.strictEqual(state.cdpApiKeyInferred, true, 'the key stays a guess');
  applyStoreSettings(state, undefined);
  assert.strictEqual(state.cdpApiKeyInferred, true);
});

test('an extension that starts the SDK through a typealias is found', () => {
  const { initializesSdk } = require('../../dist/verify/platform/ios/source');
  const aliased = `
#if USE_FCM
typealias PushInitializer = MessagingPushFCM
#else
typealias PushInitializer = MessagingPushAPN
#endif
class NotificationService: UNNotificationServiceExtension {
    override init() {
        super.init()
        PushInitializer.initializeForExtension(withConfig: config)
    }
}`;
  const result = initializesSdk(
    [file('NotificationService.swift', aliased)],
    false
  );
  assert.strictEqual(result.initializes, true);
  assert.match(result.site, /NotificationService\.swift:\d+/);
  // Any receiver counts, and the app's own `CustomerIO.initialize` still does not (not legacy).
  assert.strictEqual(
    initializesSdk(
      [file('A.swift', 'push.initializeForExtension(withConfig: config)')],
      false
    ).initializes,
    true
  );
  assert.strictEqual(
    initializesSdk(
      [file('A.swift', 'CustomerIO.initialize(withConfig: config)')],
      false
    ).initializes,
    false
  );
  assert.strictEqual(
    initializesSdk(
      [file('A.swift', '// Alias.initializeForExtension(withConfig: config)')],
      false
    ).initializes,
    false
  );
});

// The SDK records the keys it ran with, most recent last, in the app's own defaults. Reading
// that beats guessing from whichever Segment store was written last, which another Segment
// SDK in the app can own.
function appDefaults(dir, bundleId, keys) {
  const fs = require('fs');
  const path = require('path');
  const items = keys.map((key) => `<string>${key}</string>`).join('');
  fs.writeFileSync(
    path.join(dir, `${bundleId}.plist`),
    `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>io.customer.sdk.analyticsWriteKeys</key><array>${items}</array></dict></plist>`
  );
}
function segmentStore(dir, key, userId) {
  const fs = require('fs');
  const path = require('path');
  fs.writeFileSync(
    path.join(dir, `com.segment.storage.${key}.plist`),
    `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>segment.userId</key><string>${userId}</string></dict></plist>`
  );
}

// Read with plutil, as iOS verification is: it runs only on macOS.
const MACOS_ONLY = {
  skip: process.platform !== 'darwin' && 'plutil is macOS-only',
};

test(
  'the key the SDK recorded names the store, ahead of the newest Segment store',
  MACOS_ONLY,
  async () => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const { readSdkState } = require('../../dist/verify/platform/ios/device');

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cio-verify-'));
    segmentStore(dir, 'pk_us_recorded', 'the-identified-user');
    // Another Segment SDK in the app wrote its store last.
    segmentStore(dir, 'foreignsegmentkey00', 'anonymous-of-the-other-sdk');
    fs.utimesSync(
      path.join(dir, 'com.segment.storage.pk_us_recorded.plist'),
      new Date('2026-07-01'),
      new Date('2026-07-01')
    );
    appDefaults(dir, 'io.customer.app', ['legacy_old_key', 'pk_us_recorded']);

    const state = await readSdkState(dir, 'io.customer.app');
    assert.strictEqual(state.cdpApiKey, 'pk_us_recorded');
    assert.strictEqual(
      state.cdpApiKeyInferred,
      undefined,
      "the SDK's own record is not a guess"
    );
    assert.strictEqual(state.userId, 'the-identified-user');
    assert.ok(state.sources.includes('io.customer.app.plist'));
    assert.ok(
      state.sources.includes('com.segment.storage.pk_us_recorded.plist')
    );
  }
);

test(
  'a recorded key is read before any store exists, and the store stays unread',
  MACOS_ONLY,
  async () => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const { readSdkState } = require('../../dist/verify/platform/ios/device');

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cio-verify-'));
    appDefaults(dir, 'io.customer.app', ['pk_us_recorded']);
    const state = await readSdkState(dir, 'io.customer.app');
    assert.strictEqual(state.cdpApiKey, 'pk_us_recorded');
    assert.strictEqual(state.stores.cdp, false);

    // Without a record the newest store's name is still the guess, marked as one.
    const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'cio-verify-'));
    segmentStore(bare, 'guessedkey0000', 'u');
    const guessed = await readSdkState(bare, 'io.customer.app');
    assert.strictEqual(guessed.cdpApiKey, 'guessedkey0000');
    assert.strictEqual(guessed.cdpApiKeyInferred, true);
  }
);

test("another extension target's sources do not start the notification extension's SDK", () => {
  const {
    initializationCheck,
  } = require('../../dist/verify/areas/push/registration/project_wiring');
  const forwarding = `
class NotificationService: UNNotificationServiceExtension {
    override func didReceive(_ request: UNNotificationRequest, withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void) {
        MessagingPushAPN.shared.didReceive(request, withContentHandler: contentHandler)
    }
}`;
  const started = `
class NotificationService: UNNotificationServiceExtension {
    override init() {
        super.init()
        MessagingPushAPN.initializeForExtension(withConfig: MessagingPushConfigBuilder(cdpApiKey: key).build())
    }
}`;
  const production = file('ProdNSE/NotificationService.swift', forwarding);
  const staging = file('StagingNSE/NotificationService.swift', started);
  const boot = file('Shared/Boot.swift', started);

  // A staging extension that starts the SDK says nothing about the production one.
  const flagged = initializationCheck(
    [production],
    [production, staging],
    [staging]
  );
  assert.strictEqual(flagged.verdict, 'warn');
  assert.strictEqual(flagged.cause, 'wiring.nse_not_initialized');
  // Shared code both link still counts.
  assert.strictEqual(
    initializationCheck([production], [production, staging, boot], [staging])
      .verdict,
    'pass'
  );
});

test("the sources of the project's other extension targets are told apart from the extension's own", () => {
  const {
    otherExtensionSources,
  } = require('../../dist/verify/areas/push/registration/project_wiring');
  const extension = (name, plist) => ({
    name,
    productType: 'com.apple.product-type.app-extension',
    settings: { INFOPLIST_FILE: plist },
  });
  const production = extension('ProdNSE', 'ProdNSE/Info.plist');
  const model = {
    projectPath: '/work/App.xcodeproj',
    targets: [
      {
        name: 'App',
        productType: 'com.apple.product-type.application',
        settings: {},
      },
      production,
      extension('StagingNSE', 'StagingNSE/Info.plist'),
    ],
  };
  const sources = [
    file('work/ProdNSE/NotificationService.swift', ''),
    file('work/StagingNSE/NotificationService.swift', ''),
    file('work/Shared/Boot.swift', ''),
  ];
  assert.deepStrictEqual(
    otherExtensionSources(model, production, sources).map((f) => f.path),
    ['work/StagingNSE/NotificationService.swift']
  );
});

test(
  'the recorded key wins over a key the delivery context kept from before the app changed it',
  MACOS_ONLY,
  async () => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const { readSdkState } = require('../../dist/verify/platform/ios/device');

    const preferences = fs.mkdtempSync(path.join(os.tmpdir(), 'cio-verify-'));
    segmentStore(preferences, 'pk_us_current', 'the-identified-user');
    appDefaults(preferences, 'io.customer.app', [
      'old_hex_key',
      'pk_us_current',
    ]);
    const support = fs.mkdtempSync(path.join(os.tmpdir(), 'cio-verify-'));
    fs.writeFileSync(
      path.join(support, 'delivery_context.json'),
      JSON.stringify({ cdpApiKey: 'old_hex_key' })
    );

    const state = await readSdkState(preferences, 'io.customer.app', support);
    // The key and the store it is read from have to be the same key's.
    assert.strictEqual(state.cdpApiKey, 'pk_us_current');
    assert.strictEqual(state.userId, 'the-identified-user');
  }
);

test(
  'the recorded key store names the user, ahead of the user the delivery context kept under the old key',
  MACOS_ONLY,
  async () => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const { readSdkState } = require('../../dist/verify/platform/ios/device');

    const preferences = fs.mkdtempSync(path.join(os.tmpdir(), 'cio-verify-'));
    segmentStore(preferences, 'pk_us_current', 'new-user');
    appDefaults(preferences, 'io.customer.app', ['old_key', 'pk_us_current']);
    const support = fs.mkdtempSync(path.join(os.tmpdir(), 'cio-verify-'));
    fs.writeFileSync(
      path.join(support, 'delivery_context.json'),
      JSON.stringify({ cdpApiKey: 'old_key', userId: 'old-user' })
    );

    const state = await readSdkState(preferences, 'io.customer.app', support);
    // The profile lookup runs in the new key's workspace, so it needs that key's user.
    assert.strictEqual(state.cdpApiKey, 'pk_us_current');
    assert.strictEqual(state.userId, 'new-user');
  }
);

test(
  'the delivery context user stays when the recorded key store holds none',
  MACOS_ONLY,
  async () => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const { readSdkState } = require('../../dist/verify/platform/ios/device');

    const preferences = fs.mkdtempSync(path.join(os.tmpdir(), 'cio-verify-'));
    fs.writeFileSync(
      path.join(preferences, 'com.segment.storage.pk_us_current.plist'),
      '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>segment.anonymousId</key><string>anon</string></dict></plist>'
    );
    appDefaults(preferences, 'io.customer.app', ['pk_us_current']);
    const support = fs.mkdtempSync(path.join(os.tmpdir(), 'cio-verify-'));
    fs.writeFileSync(
      path.join(support, 'delivery_context.json'),
      JSON.stringify({ cdpApiKey: 'pk_us_current', userId: 'context-user' })
    );

    const state = await readSdkState(preferences, 'io.customer.app', support);
    assert.strictEqual(state.userId, 'context-user');
  }
);

test(
  'a recorded key that differs from the delivery context key leaves the context user behind, with or without a store',
  MACOS_ONLY,
  async () => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const { readSdkState } = require('../../dist/verify/platform/ios/device');

    const contextOf = (userId, key) => {
      const support = fs.mkdtempSync(path.join(os.tmpdir(), 'cio-verify-'));
      fs.writeFileSync(
        path.join(support, 'delivery_context.json'),
        JSON.stringify({ cdpApiKey: key, userId })
      );
      return support;
    };

    // The recorded key has no store file yet: the context user belongs to the old key.
    const noStore = fs.mkdtempSync(path.join(os.tmpdir(), 'cio-verify-'));
    appDefaults(noStore, 'io.customer.app', ['old_key', 'pk_us_current']);
    const missing = await readSdkState(
      noStore,
      'io.customer.app',
      contextOf('old-user', 'old_key')
    );
    assert.strictEqual(missing.cdpApiKey, 'pk_us_current');
    assert.strictEqual(missing.userId, undefined);

    // A store that holds no user says the same thing.
    const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'cio-verify-'));
    fs.writeFileSync(
      path.join(bare, 'com.segment.storage.pk_us_current.plist'),
      '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>segment.anonymousId</key><string>anon</string></dict></plist>'
    );
    appDefaults(bare, 'io.customer.app', ['old_key', 'pk_us_current']);
    const noUser = await readSdkState(
      bare,
      'io.customer.app',
      contextOf('old-user', 'old_key')
    );
    assert.strictEqual(noUser.userId, undefined);

    // A context that names no key says nothing about whose user it is: it stays.
    const keyless = await readSdkState(
      noStore,
      'io.customer.app',
      contextOf('context-user', undefined)
    );
    assert.strictEqual(keyless.userId, 'context-user');
  }
);

test(
  'a changed key whose store is missing leaves the identity unknown, and a store that holds no user still says anonymous',
  MACOS_ONLY,
  async () => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const { readSdkState } = require('../../dist/verify/platform/ios/device');
    const { deviceReady } = require('../../dist/verify/areas/push/registration/device_ready');

    const support = fs.mkdtempSync(path.join(os.tmpdir(), 'cio-verify-'));
    fs.writeFileSync(
      path.join(support, 'delivery_context.json'),
      JSON.stringify({ cdpApiKey: 'old_key', userId: 'old-user' })
    );
    const identity = async (preferences) => {
      const sdk = await readSdkState(preferences, 'io.customer.app', support);
      const rung = deviceReady(
        {
          target: { kind: 'simulator', name: 'iPhone 16', udid: 'U1', state: 'booted' },
          usable: [],
          ambiguous: [],
          installed: true,
          preferences,
          sdk,
          sdkVersion: { version: '5.6.2', source: 'test' },
        },
        'io.customer.app'
      );
      return rung.checks.find((check) => check.id === 'identity_read');
    };

    // No store for the recorded key: nothing says who is identified, so it is unknown.
    const none = fs.mkdtempSync(path.join(os.tmpdir(), 'cio-verify-'));
    appDefaults(none, 'io.customer.app', ['old_key', 'pk_us_current']);
    const unknown = await identity(none);
    assert.strictEqual(unknown.verdict, 'skip');
    assert.strictEqual(unknown.cause, 'device.sdk_state_unreadable');

    // A store that was read and holds no user does say it: nobody is logged in.
    const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'cio-verify-'));
    fs.writeFileSync(
      path.join(bare, 'com.segment.storage.pk_us_current.plist'),
      '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>segment.anonymousId</key><string>anon</string></dict></plist>'
    );
    appDefaults(bare, 'io.customer.app', ['old_key', 'pk_us_current']);
    const anonymous = await identity(bare);
    assert.strictEqual(anonymous.verdict, 'fail');
    assert.strictEqual(anonymous.cause, 'device.identity_anonymous');
  }
);
