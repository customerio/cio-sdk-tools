import { adb, listAppDirectory, prefString, readAppFile } from './adb';

export interface AndroidTarget {
  serial: string;
  model?: string;
  isEmulator: boolean;
  apiLevel?: number;
  state: 'device' | 'offline' | 'unauthorized';
}

export function describeAndroidTarget(target: AndroidTarget): string {
  const api = target.apiLevel ? ` API ${target.apiLevel}` : '';
  return `${target.model ?? target.serial} (${
    target.isEmulator ? 'emulator' : 'device'
  }${api}, ${target.state})`;
}

export async function listAndroidTargets(): Promise<AndroidTarget[]> {
  const { stdout, code } = await adb(undefined, ['devices', '-l'], 60_000);
  if (code !== 0) return [];

  const targets: AndroidTarget[] = [];
  for (const line of stdout.split('\n').slice(1)) {
    const match = line.match(/^(\S+)\s+(device|offline|unauthorized)\b(.*)$/);
    if (!match) continue;
    const serial = match[1];
    const model = match[3].match(/model:(\S+)/)?.[1];
    targets.push({
      serial,
      model,
      // Serial naming is the reliable tell; `ro.kernel.qemu` has moved around between
      // images and is missing on recent ones.
      isEmulator: serial.startsWith('emulator-'),
      state: match[2] as AndroidTarget['state'],
    });
  }

  for (const target of targets) {
    if (target.state !== 'device') continue;
    const api = await adb(target.serial, [
      'shell',
      'getprop',
      'ro.build.version.sdk',
    ]);
    const parsed = Number(api.stdout.trim());
    if (!Number.isNaN(parsed)) target.apiLevel = parsed;
  }

  return targets;
}

export function selectAndroidTarget(
  targets: AndroidTarget[],
  selector?: string
): {
  target?: AndroidTarget;
  usable: AndroidTarget[];
  /** Usable targets a model name matched, when it matched more than one. */
  ambiguous: AndroidTarget[];
} {
  // Emulators and phones alike. The earlier emulator-only filter existed so a run could
  // not silently pick whichever phone was plugged in — the target prompt now covers that,
  // and a physical device is where the failures this tool cares about actually happen
  // (Doze, battery optimisation, an OEM killing the process).
  const usable = targets.filter((t) => t.state === 'device');
  if (selector) {
    // A serial names one device. A model name can name several (two emulators from the
    // same image report the same model), and picking the first would act on a device
    // nobody named.
    const bySerial = usable.find((t) => t.serial === selector);
    if (bySerial) return { target: bySerial, usable, ambiguous: [] };
    const byModel = usable.filter((t) => t.model === selector);
    return {
      target: byModel.length === 1 ? byModel[0] : undefined,
      usable,
      ambiguous: byModel.length > 1 ? byModel : [],
    };
  }
  return {
    target: usable.length === 1 ? usable[0] : undefined,
    usable,
    ambiguous: [],
  };
}

export async function packageInstalled(
  serial: string,
  packageName: string
): Promise<boolean> {
  const { stdout, code } = await adb(serial, [
    'shell',
    'pm',
    'list',
    'packages',
    packageName,
  ]);
  if (code !== 0) return false;
  return stdout
    .split('\n')
    .some((line) => line.trim() === `package:${packageName}`);
}

/**
 * Android's stopped state, which is the single most misleading thing about testing push
 * here: a force-stopped app is not delivered to at all, by design. A developer who stops
 * the app from Settings and then sends a push sees nothing and concludes push is broken.
 */
/**
 * When this build went on the device.
 *
 * `lastUpdateTime` is the one that matters — `firstInstallTime` survives reinstalls of
 * later builds, so it answers a different question. Both come out of the `dumpsys package`
 * call this module already makes for the stopped state, which is why freshness costs
 * nothing to know on Android and needed the app bundle's mtime on iOS.
 */
export function installTimesFrom(dump: string): {
  firstInstall?: Date;
  lastUpdate?: Date;
} {
  const parse = (label: string): Date | undefined => {
    const match = dump.match(
      new RegExp(`${label}=(\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}:\\d{2})`)
    );
    if (!match) return undefined;
    // dumpsys prints device-local time with no zone, which is the best available.
    const parsed = new Date(match[1].replace(' ', 'T'));
    return Number.isNaN(parsed.getTime()) ? undefined : parsed;
  };
  return {
    firstInstall: parse('firstInstallTime'),
    lastUpdate: parse('lastUpdateTime'),
  };
}

export async function packageStopped(
  serial: string,
  packageName: string
): Promise<boolean | undefined> {
  const { stdout, code } = await adb(serial, [
    'shell',
    'dumpsys',
    'package',
    packageName,
  ]);
  if (code !== 0) return undefined;
  const match = stdout.match(/User \d+:[^\n]*stopped=(true|false)/);
  return match ? match[1] === 'true' : undefined;
}

export async function packageInstalledAt(
  serial: string,
  packageName: string
): Promise<Date | undefined> {
  const { stdout, code } = await adb(serial, [
    'shell',
    'dumpsys',
    'package',
    packageName,
  ]);
  if (code !== 0) return undefined;
  const times = installTimesFrom(stdout);
  return times.lastUpdate ?? times.firstInstall;
}

export async function notificationPermission(
  serial: string,
  packageName: string
): Promise<boolean | undefined> {
  const { stdout, code } = await adb(serial, [
    'shell',
    'dumpsys',
    'package',
    packageName,
  ]);
  if (code !== 0) return undefined;
  const match = stdout.match(
    /android\.permission\.POST_NOTIFICATIONS: granted=(true|false)/
  );
  return match ? match[1] === 'true' : undefined;
}

export interface Connectivity {
  /** Raw IP reachability: the network is up at all. */
  ip: boolean;
  /** Name resolution, which is what Firebase actually needs. */
  dns: boolean;
}

/**
 * Can this target reach Firebase?
 *
 * An emulator that loses DNS — which happens whenever the host's resolver changes under a
 * running instance — keeps its IP route and answers pings, so everything looks healthy
 * while no push can ever arrive. Reporting that as "the push never arrived" blames the
 * integration for the emulator's plumbing, and it cost a full matrix run to find.
 */
export async function connectivity(serial: string): Promise<Connectivity> {
  const ip = await adb(
    serial,
    ['shell', 'ping', '-c', '1', '-W', '2', '8.8.8.8'],
    30_000
  );
  const dns = await adb(
    serial,
    ['shell', 'ping', '-c', '1', '-W', '2', 'fcm.googleapis.com'],
    30_000
  );
  return {
    ip: /1 received|1 packets received/.test(ip.stdout),
    dns: dnsResolved(dns.stdout, dns.stderr, dns.code),
  };
}

/**
 * Whether the ping resolved the host name. Resolution is what Firebase needs: a network
 * that drops ICMP still prints the address it resolved, and exits non-zero because no reply
 * came, which is not a DNS failure.
 */
export function dnsResolved(
  stdout: string,
  stderr: string,
  code: number
): boolean {
  if (/unknown host|bad address/i.test(`${stdout}\n${stderr}`)) return false;
  return code === 0 || /^PING \S+ \(\S+\)/m.test(stdout);
}

export interface AndroidSdkState {
  deviceToken?: string;
  /**
   * The token came from Customer.io's record of the profile's one device for this app, not
   * from this device: it may be another phone's.
   */
  tokenFromProfile?: boolean;
  userId?: string;
  anonymousId?: string;
  siteId?: string;
  writeKey?: string;
  /**
   * The key is the name of the first CDP store in the app, read because the SDK's own settings
   * gave none. Another Segment SDK in the app may own that store, so it proves nothing about
   * the key this app runs with.
   */
  writeKeyInferred?: boolean;
  sources: string[];
  /**
   * Which stores were there to read at all: the SDK's own, and the CDP layer's. A store that
   * is missing and a store that holds no token are different things.
   */
  stores: { sdk: boolean; cdp: boolean };
  error?: string;
  /**
   * `run-as` refused the package: only a debuggable build lets another process read its
   * files. Nothing was read, which is not the same as nothing being there.
   */
  notDebuggable?: boolean;
}

/**
 * What the SDK recorded on the device.
 *
 * The SDK's own file is a contract it tests (docs/verify-contract.md). The CDP layer's is a
 * library's internals, and the only place with the user id: the SDK keeps its own copy
 * encrypted.
 *
 * Easier than iOS in every respect: plain XML in two files, both readable with `run-as` on
 * a debuggable build. The token especially has to come from here and never from logcat,
 * which truncates long lines — a clipped FCM token comes back from a send as
 * `FCM_UNREGISTERED`, which reads exactly like a broken integration.
 */
export async function readAndroidSdkState(
  serial: string,
  packageName: string
): Promise<AndroidSdkState> {
  const state: AndroidSdkState = {
    sources: [],
    stores: { sdk: false, cdp: false },
  };

  const global = await readAppFile(
    serial,
    packageName,
    `shared_prefs/io.customer.sdk.${packageName}.xml`
  );
  if (global.text) {
    state.stores.sdk = true;
    state.sources.push(`io.customer.sdk.${packageName}.xml`);
    state.deviceToken = prefString(global.text, 'device_token');
    const settings = prefString(global.text, 'config_settings');
    if (settings) {
      state.writeKey = safeJson(settings)?.writeKey as string | undefined;
    }
  } else {
    state.error = global.error;
    if (/not debuggable/.test(global.error ?? '')) {
      state.notDebuggable = true;
      return state;
    }
  }

  // The CDP layer keeps identity in its own file, named after the write key.
  const listing = await listAppDirectory(serial, packageName, 'shared_prefs');
  const analytics = analyticsStore(listing, state.writeKey);
  if (!analytics) return state;

  const cdp = await readAppFile(
    serial,
    packageName,
    `shared_prefs/${analytics}`
  );
  if (!cdp.text) return state;

  state.stores.cdp = true;
  state.sources.push(analytics);
  useStoreNameAsKey(state, analytics);
  state.userId = prefString(cdp.text, 'segment.userId');
  state.anonymousId = prefString(cdp.text, 'segment.anonymousId');

  const settings = prefString(cdp.text, 'segment.settings');
  if (settings) {
    const parsed = safeJson(settings);
    const integrations = parsed?.integrations as
      | Record<string, Record<string, string>>
      | undefined;
    for (const value of Object.values(integrations ?? {})) {
      if (value?.siteId) state.siteId = value.siteId;
      if (value?.apiKey && !state.writeKey) state.writeKey = value.apiKey;
    }
  }

  return state;
}

/**
 * The key the store is named after, when the SDK's own settings gave none. Named after the key
 * the SDK was initialized with, like the iOS store, but with no key to compare it to the name
 * is only a guess, and says so.
 */
export function useStoreNameAsKey(
  state: AndroidSdkState,
  analytics: string
): void {
  if (state.writeKey) return;
  state.writeKey = analytics.slice('analytics-android-'.length, -'.xml'.length);
  state.writeKeyInferred = true;
}

/**
 * The CDP layer's store for the key the SDK is configured with. An app that changed its key
 * keeps a store for the old one, and its identity is not the app's any more.
 */
export function analyticsStore(
  listing: string,
  writeKey?: string
): string | undefined {
  const stores = listing
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('analytics-android-'));
  // A known key with no store of its own has no store yet. The one that is there belongs
  // to a key the app no longer runs with, and its user and token are not the app's.
  if (writeKey) {
    return stores.find(
      (store) => store === `analytics-android-${writeKey}.xml`
    );
  }
  return stores[0];
}

function safeJson(text: string): Record<string, unknown> | undefined {
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}
