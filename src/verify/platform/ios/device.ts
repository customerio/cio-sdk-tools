import { promises as fs } from 'fs';
import * as path from 'path';
import { readPlist, run } from '../../core/exec';
import { scratchDirectory } from '../../core/cleanup';

export type TargetKind = 'simulator' | 'device';

export interface Target {
  kind: TargetKind;
  name: string;
  udid: string;
  osVersion?: string;
  /**
   * `booted` for a running simulator. For a phone, `connected` while its developer tunnel is
   * up and `available` when it is paired and reachable but the tunnel is idle — it opens on
   * the first command, and it idles between uses even on a cable.
   */
  state: 'booted' | 'connected' | 'available' | 'shutdown' | 'unavailable';
  /** How a phone is reached. Logs need USB: libimobiledevice does not read them over Wi-Fi. */
  transport?: 'usb' | 'wifi';
}

export function isUsable(target: Target): boolean {
  return ['booted', 'connected', 'available'].includes(target.state);
}

/** A phone is labelled by how it is reached; its tunnel's momentary state means nothing. */
export function describeTarget(target: Target): string {
  const version = target.osVersion ? ` iOS ${target.osVersion}` : '';
  const how =
    target.kind === 'device' && target.transport
      ? target.transport === 'usb'
        ? 'USB'
        : 'Wi-Fi'
      : target.state;
  return `${target.name} (${target.kind}${version}, ${how})`;
}

/**
 * Whether a phone `devicectl` lists can be used, from its connection properties. The tunnel
 * state alone said "unavailable" for a phone plugged in by cable whose tunnel had idled, so
 * it was left out of the picker while `--device` with its udid worked. A paired phone with a
 * transport is reachable; one without is not there.
 */
export function deviceReachability(connection?: {
  tunnelState?: string;
  pairingState?: string;
  transportType?: string;
}): Pick<Target, 'state' | 'transport'> {
  const transport =
    connection?.transportType === 'wired'
      ? 'usb'
      : connection?.transportType === 'localNetwork'
      ? 'wifi'
      : undefined;
  if (connection?.tunnelState === 'connected') {
    return { state: 'connected', transport };
  }
  if (
    connection?.pairingState === 'paired' &&
    transport &&
    connection.tunnelState !== 'unavailable'
  ) {
    return { state: 'available', transport };
  }
  return { state: 'unavailable', transport };
}

/**
 * Simulators and phones come from two different tools, and `devicectl` lists both — so the
 * simulator list is what separates them. Classifying by transport or by the absence of a
 * serial number guesses; a udid that `simctl` knows about is a simulator, definitively.
 */
export async function listTargets(): Promise<Target[]> {
  const { simulators, allUdids } = await listSimulators();
  // Every simulator simctl knows is stripped from devicectl's list, iOS or not: a Watch
  // left out of the targets must not come back as hardware.
  const devices = (await listPhysicalDevices()).filter(
    (d) => !allUdids.has(d.udid)
  );
  return [...simulators, ...devices];
}

async function listSimulators(): Promise<{
  simulators: Target[];
  allUdids: Set<string>;
}> {
  const none = { simulators: [], allUdids: new Set<string>() };
  const { stdout, code } = await run(
    'xcrun',
    ['simctl', 'list', 'devices', '--json'],
    60_000
  );
  if (code !== 0) return none;
  try {
    const parsed = JSON.parse(stdout) as {
      devices: Record<string, Record<string, unknown>[]>;
    };
    const out: Target[] = [];
    const allUdids = new Set<string>();
    for (const runtime of Object.keys(parsed.devices)) {
      for (const device of parsed.devices[runtime]) {
        allUdids.add(String(device.udid ?? ''));
      }
      // A watchOS, tvOS or visionOS simulator cannot run the app: only iOS runtimes count.
      if (!/\.iOS-/.test(runtime)) continue;
      // Runtime identifiers read `com.apple.CoreSimulator.SimRuntime.iOS-18-0`.
      const version = runtime
        .split('.')
        .pop()
        ?.replace(/^iOS-/, '')
        .replace(/-/g, '.');
      for (const device of parsed.devices[runtime]) {
        if (device.isAvailable === false) continue;
        out.push({
          kind: 'simulator',
          name: String(device.name ?? ''),
          udid: String(device.udid ?? ''),
          osVersion: version,
          state: device.state === 'Booted' ? 'booted' : 'shutdown',
        });
      }
    }
    return { simulators: out, allUdids };
  } catch {
    return none;
  }
}

async function listPhysicalDevices(): Promise<Target[]> {
  const scratch = await scratchDirectory();
  const output = path.join(scratch.path, 'devices.json');
  const { code } = await run(
    'xcrun',
    ['devicectl', 'list', 'devices', '--json-output', output],
    90_000
  );
  const text =
    code === 0
      ? await fs.readFile(output, 'utf8').catch(() => undefined)
      : undefined;
  await scratch.remove();
  if (!text) return [];

  try {
    const parsed = JSON.parse(text) as {
      result?: { devices?: Record<string, never>[] };
    };
    return (parsed.result?.devices ?? []).map((entry) => {
      const properties = (entry as Record<string, never>)
        .deviceProperties as unknown as Record<string, string>;
      const hardware = (entry as Record<string, never>)
        .hardwareProperties as unknown as Record<string, string>;
      const connection = (entry as Record<string, never>)
        .connectionProperties as unknown as Record<string, string>;
      return {
        kind: 'device' as TargetKind,
        name: properties?.name ?? '',
        udid: hardware?.udid ?? '',
        osVersion: properties?.osVersionNumber,
        ...deviceReachability(connection),
      };
    });
  } catch {
    return [];
  }
}

/**
 * Pick the target to verify against.
 *
 * With nothing named, a single usable target is chosen silently and several are refused —
 * verifying against the wrong phone is worse than asking.
 */
export function selectTarget(
  targets: Target[],
  selector?: string
): {
  target?: Target;
  usable: Target[];
  ambiguous: Target[];
  /** Everything the selector named, running or not. */
  matched: Target[];
} {
  const usable = targets.filter(isUsable);

  if (selector) {
    const matched = targets.filter(
      (t) =>
        t.udid === selector ||
        t.name === selector ||
        t.name.toLowerCase() === selector.toLowerCase()
    );
    // A name can belong to one simulator per runtime, and only a running one can be verified.
    // Taking the first match picked a shut-down simulator over the booted one of the same
    // name. Two running under one name is a question only a UDID can answer.
    const running = matched.filter(isUsable);
    return {
      target: running.length === 1 ? running[0] : undefined,
      usable,
      ambiguous: running.length > 1 ? running : [],
      matched,
    };
  }

  if (usable.length === 1) {
    return { target: usable[0], usable, ambiguous: [], matched: [] };
  }
  return { usable, ambiguous: usable, matched: [] };
}

export interface AppLocation {
  installed: boolean;
  /** The installed bundle, when it is readable locally (simulators only). */
  appPath?: string;
  /** Local directory holding the app's `Library/Preferences`, copied if need be. */
  preferences?: string;
  /**
   * Local directory holding the SDK's own `Application Support/io.customer.sdk.background`,
   * when the app has one: an SDK from 4.7.0 keeps the identified user there.
   */
  sdkSupport?: string;
  /** Removes anything this call copied off a device. */
  cleanup?: () => Promise<void>;
  error?: string;
}

export async function locateApp(
  target: Target,
  bundleId: string
): Promise<AppLocation> {
  return target.kind === 'simulator'
    ? locateSimulatorApp(target, bundleId)
    : locateDeviceApp(target, bundleId);
}

/**
 * The useful line of a failed `simctl` command. Its first line is always the same header —
 * "An error was encountered processing the command (domain=…, code=…):" — and the reason
 * comes after it. A missing app container is POSIX error 2, which only ever means the app
 * is not installed, so it is said plainly.
 */
export function simctlError(stderr: string): string | undefined {
  const lines = stderr
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return undefined;
  if (/NSPOSIXErrorDomain, code=2\b/.test(lines[0])) {
    return 'simctl has no app with this bundle id on this simulator';
  }
  return lines[lines.length - 1];
}

async function locateSimulatorApp(
  target: Target,
  bundleId: string
): Promise<AppLocation> {
  const { stdout, code, stderr } = await run(
    'xcrun',
    ['simctl', 'get_app_container', target.udid, bundleId, 'data'],
    60_000
  );
  if (code !== 0) {
    return { installed: false, error: simctlError(stderr) };
  }

  const bundle = await run(
    'xcrun',
    ['simctl', 'get_app_container', target.udid, bundleId, 'app'],
    60_000
  );

  return {
    installed: true,
    appPath: bundle.code === 0 ? bundle.stdout.trim() : undefined,
    preferences: path.join(stdout.trim(), 'Library', 'Preferences'),
    sdkSupport: path.join(stdout.trim(), ...SDK_SUPPORT_PATH),
  };
}

/** Where the SDK keeps what a process it was not set up in needs, under the app's data. */
const SDK_SUPPORT_PATH = [
  'Library',
  'Application Support',
  'io.customer.sdk.background',
];

/**
 * Whether devicectl's app list holds this exact bundle id. A substring match read
 * `com.foo.app` as installed on a phone that only has `com.foo.application`.
 */
export function listsBundle(listing: string, bundleId: string): boolean {
  const holds = (value: unknown): boolean => {
    if (Array.isArray(value)) return value.some(holds);
    if (!value || typeof value !== 'object') return false;
    return Object.entries(value).some(
      ([key, inner]) =>
        (key === 'bundleIdentifier' && inner === bundleId) || holds(inner)
    );
  };
  try {
    return holds(JSON.parse(listing));
  } catch {
    const escaped = bundleId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`"bundleIdentifier"\\s*:\\s*"${escaped}"`).test(listing);
  }
}

async function locateDeviceApp(
  target: Target,
  bundleId: string
): Promise<AppLocation> {
  // Holds a copy of the app's data: removed by `cleanup`, or at exit if a run is interrupted.
  const scratch = await scratchDirectory();
  const cleanup = scratch.remove;

  const listing = path.join(scratch.path, 'apps.json');
  const apps = await run(
    'xcrun',
    [
      'devicectl',
      'device',
      'info',
      'apps',
      '--device',
      target.udid,
      '--json-output',
      listing,
    ],
    180_000
  );
  if (apps.code !== 0) {
    await cleanup();
    return {
      installed: false,
      error:
        apps.stderr.trim().split('\n')[0] || 'devicectl could not list apps',
    };
  }

  const text = await fs.readFile(listing, 'utf8').catch(() => '');
  if (!listsBundle(text, bundleId)) {
    await cleanup();
    return { installed: false };
  }

  // The SDK's stores live in the app's own data container, which is readable for a
  // development build. Copying the whole Preferences directory is one round trip.
  const destination = path.join(scratch.path, 'pulled');
  await fs.mkdir(destination, { recursive: true });
  const copy = await run(
    'xcrun',
    [
      'devicectl',
      'device',
      'copy',
      'from',
      '--device',
      target.udid,
      '--domain-type',
      'appDataContainer',
      '--domain-identifier',
      bundleId,
      '--source',
      'Library/Preferences',
      '--destination',
      destination,
    ],
    240_000
  );
  if (copy.code !== 0) {
    return {
      installed: true,
      cleanup,
      error:
        copy.stderr.trim().split('\n')[0] ||
        'the app data container could not be read (is this a development build?)',
    };
  }

  // devicectl copies the *contents* of the source directory into the destination, with no
  // `Preferences` level of its own. Reading the level that isn't there produces a confident
  // "the SDK has no token" about a device holding one, so both shapes are accepted.
  const nested = path.join(destination, 'Preferences');
  const preferences = (
    await fs.stat(nested).catch(() => undefined)
  )?.isDirectory()
    ? nested
    : destination;

  // Only an SDK from 4.7.0 writes this folder, so a copy that fails reads as no folder.
  const support = path.join(scratch.path, 'support');
  await fs.mkdir(support, { recursive: true });
  const supportCopy = await run(
    'xcrun',
    [
      'devicectl',
      'device',
      'copy',
      'from',
      '--device',
      target.udid,
      '--domain-type',
      'appDataContainer',
      '--domain-identifier',
      bundleId,
      '--source',
      SDK_SUPPORT_PATH.join('/'),
      '--destination',
      support,
    ],
    240_000
  );
  const nestedSupport = path.join(support, SDK_SUPPORT_PATH[2]);
  const sdkSupport =
    supportCopy.code !== 0
      ? undefined
      : (await fs.stat(nestedSupport).catch(() => undefined))?.isDirectory()
      ? nestedSupport
      : support;

  return { installed: true, preferences, sdkSupport, cleanup };
}

export interface DeviceSdkState {
  pushDeviceToken?: string;
  /**
   * The token came from Customer.io's record of the profile's one device for this app, not
   * from this device: it may be another phone's.
   */
  tokenFromProfile?: boolean;
  userId?: string;
  anonymousId?: string;
  /** From the SDK's server-issued settings: the one link from this build to a workspace. */
  siteId?: string;
  cdpApiKey?: string;
  /**
   * The key was guessed from the name of the newest CDP store, not said by the SDK: that
   * store may belong to another Segment SDK in the app.
   */
  cdpApiKeyInferred?: boolean;
  /** Files the values came from, for the report's evidence. */
  sources: string[];
  /**
   * Which stores were there to read at all. A store that is missing and a store that holds
   * no token are different things: only the second says the SDK has none.
   */
  stores: { sdk: boolean; context: boolean; cdp: boolean };
}

/**
 * Read what the SDK itself recorded on the device.
 *
 * The push token lives in `io.customer.sdk.<bundle id>.shared`. The identified user is in
 * the SDK's own `delivery_context.json` from 4.7.0, and always in the CDP layer's
 * `com.segment.storage.<write key>` store, which also holds the workspace's siteId inside a
 * nested binary plist. The SDK's own files are a contract it tests (docs/verify-contract.md);
 * the CDP layer's are a library's internals, read for SDKs older than that contract.
 */
export async function readSdkState(
  preferencesDirectory: string,
  bundleId: string,
  sdkSupport?: string
): Promise<DeviceSdkState> {
  const state: DeviceSdkState = {
    sources: [],
    stores: { sdk: false, context: false, cdp: false },
  };

  const sharedStore = path.join(
    preferencesDirectory,
    `io.customer.sdk.${bundleId}.shared.plist`
  );
  state.stores.sdk = await exists(sharedStore);
  const token = await plistString(sharedStore, 'pushDeviceToken');
  if (token) {
    state.pushDeviceToken = token;
    state.sources.push(path.basename(sharedStore));
  }

  const context = sdkSupport
    ? await readJson(path.join(sdkSupport, 'delivery_context.json'))
    : undefined;
  if (context) {
    state.stores.context = true;
    state.sources.push('delivery_context.json');
    if (typeof context.userId === 'string' && context.userId) {
      state.userId = context.userId;
    }
    // Kept on disk only when the app opts into background delivery.
    if (typeof context.cdpApiKey === 'string' && context.cdpApiKey) {
      state.cdpApiKey = context.cdpApiKey;
    }
  }

  // From 4.12.0 the SDK records every key it ran with, most recent last, in the app's own
  // defaults, on each launch. That is the SDK's word for which store is its own, where the
  // newest store may belong to another Segment SDK in the app.
  const appDefaults = `${bundleId}.plist`;
  const recorded = await recordedWriteKey(
    path.join(preferencesDirectory, appDefaults)
  );
  if (recorded) {
    state.sources.push(appDefaults);
    // The delivery context keeps the key it was last written with, which an app that has
    // changed its key since leaves behind. The record is written on every launch, and the
    // store below is read for this key, so the two have to say the same one. The user the
    // context kept went with its key: another key's store is where this one's user is read
    // from, and a store that holds none leaves the user unknown rather than the old key's.
    // The context no longer answers for the user either, so a missing store stays unknown
    // and is not read as nobody being logged in.
    if (state.cdpApiKey && state.cdpApiKey !== recorded) {
      state.userId = undefined;
      state.stores.context = false;
    }
    state.cdpApiKey = recorded;
  }

  const entries: string[] = await fs
    .readdir(preferencesDirectory)
    .catch(() => []);
  if (recorded) {
    // Only the recorded key's store: another store's identity is another SDK's.
    const own = `com.segment.storage.${recorded}.plist`;
    if (!entries.includes(own)) return state;
    return readCdpStore(state, preferencesDirectory, own, true);
  }

  // One store per key the app has ever run with, so an app that changed its key keeps the
  // old one too. The newest is the one the SDK is writing to now.
  const stores = await Promise.all(
    entries
      .filter(
        (entry) =>
          entry.startsWith('com.segment.storage.') && entry.endsWith('.plist')
      )
      .map(async (entry) => ({
        entry,
        modified:
          (
            await fs
              .stat(path.join(preferencesDirectory, entry))
              .catch(() => undefined)
          )?.mtimeMs ?? 0,
      }))
  );
  const cdpStore = stores.sort((a, b) => b.modified - a.modified)[0]?.entry;
  if (!cdpStore) return state;

  return readCdpStore(state, preferencesDirectory, cdpStore);
}

/**
 * The identity and settings in one CDP store. A key nobody said is guessed from the store's
 * name, which is the key the SDK was initialized with, and marked as a guess. The settings
 * carry it too, but only once Customer.io has answered for it, which a dead key never gets.
 */
async function readCdpStore(
  state: DeviceSdkState,
  preferencesDirectory: string,
  cdpStore: string,
  storeIsRecorded = false
): Promise<DeviceSdkState> {
  const cdpPath = path.join(preferencesDirectory, cdpStore);
  state.stores.cdp = true;
  state.sources.push(cdpStore);
  if (!state.cdpApiKey) {
    state.cdpApiKey = cdpStore.slice(
      'com.segment.storage.'.length,
      -'.plist'.length
    );
    state.cdpApiKeyInferred = true;
  }
  const storedUser = await plistString(cdpPath, 'segment\\.userId');
  // A recorded key's store is the SDK's own record for that key. The delivery context may
  // still hold the user saved under the key before a key change, and the profile lookup
  // runs in this key's workspace, so the store's user comes first. A store with none
  // leaves the context's user in place.
  if (storeIsRecorded) state.userId = storedUser || state.userId;
  else state.userId ||= storedUser;
  state.anonymousId = await plistString(cdpPath, 'segment\\.anonymousId');

  applyStoreSettings(state, await nestedPlist(cdpPath, 'segment\\.settings'));

  return state;
}

/** The newest key in the SDK's list of the keys it has run with, if the app has one. */
async function recordedWriteKey(file: string): Promise<string | undefined> {
  const { stdout, code } = await run(
    'plutil',
    [
      '-extract',
      'io\\.customer\\.sdk\\.analyticsWriteKeys',
      'json',
      '-o',
      '-',
      file,
    ],
    30_000
  );
  if (code !== 0) return undefined;
  try {
    const keys: unknown = JSON.parse(stdout);
    if (!Array.isArray(keys)) return undefined;
    const named = keys.filter(
      (key): key is string => typeof key === 'string' && key.length > 0
    );
    return named[named.length - 1];
  } catch {
    return undefined;
  }
}

/**
 * What the CDP store's settings add: the workspace's site id and, failing a key, the key. A
 * site id does not say whose key the store is named for, since another Segment SDK in the app
 * can share the plist and a Customer.io destination adds a site id to its settings, so a key
 * guessed from the store's name stays inferred.
 */
export function applyStoreSettings(
  state: DeviceSdkState,
  settings: string | undefined
): void {
  if (!settings) return;
  state.siteId = settings.match(/"siteId"\s*=>\s*"([^"]+)"/)?.[1];
  state.cdpApiKey ||= settings.match(/"apiKey"\s*=>\s*"([^"]+)"/)?.[1];
}

async function exists(file: string): Promise<boolean> {
  return Boolean(await fs.stat(file).catch(() => undefined));
}

async function readJson(
  file: string
): Promise<Record<string, unknown> | undefined> {
  const text = await fs.readFile(file, 'utf8').catch(() => undefined);
  if (!text) return undefined;
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * `plutil -convert json` refuses any plist holding a date or a decimal, and both of these
 * stores hold one — so values are extracted one key at a time instead. A key containing a
 * dot has to be escaped, or plutil reads it as a path into a nested dictionary.
 */
async function plistString(
  file: string,
  keyPath: string
): Promise<string | undefined> {
  const { stdout, code } = await run(
    'plutil',
    ['-extract', keyPath, 'raw', '-o', '-', file],
    30_000
  );
  if (code !== 0) return undefined;
  const value = stdout.trim();
  return value.length > 0 ? value : undefined;
}

/**
 * The SDK's settings are a binary plist stored as a data value inside another plist, and
 * `plutil` will not reach through that. Extracted as base64, decoded, and dumped — the dump
 * is then read as text, because the nested plist also carries an NSDecimalNumber that no
 * JSON conversion accepts.
 */
async function nestedPlist(
  file: string,
  keyPath: string
): Promise<string | undefined> {
  const base64 = await plistString(file, keyPath);
  if (!base64) return undefined;

  const scratch = await scratchDirectory();
  const nested = path.join(scratch.path, 'nested.plist');
  try {
    await fs.writeFile(nested, Buffer.from(base64, 'base64'));
    const { stdout, code } = await run('plutil', ['-p', nested], 30_000);
    return code === 0 ? stdout : undefined;
  } finally {
    await scratch.remove();
  }
}

/**
 * The entitlements of the build that is actually installed.
 *
 * Rung 1 proves the *project* asks for push; this proves the binary on the target does. The
 * two come apart in a way that is silent and total: a build made with
 * `CODE_SIGNING_ALLOWED=NO` carries no entitlements at all, APNs refuses to issue a token,
 * and the SDK deletes the one it had — while its stored copy stays on disk looking healthy.
 *
 * On a simulator the entitlements live in the binary's own `__TEXT,__entitlements` section
 * rather than in a signature, which is why `codesign -d --entitlements` comes back empty
 * for a perfectly good simulator build.
 */
export async function installedEntitlements(
  appPath: string
): Promise<Record<string, string> | undefined> {
  // Absent `undefined` versus empty `{}` is the whole point of this signature: see below.
  const info = await readPlist<{ CFBundleExecutable?: string }>(
    path.join(appPath, 'Info.plist')
  );
  const executable = info?.CFBundleExecutable;
  if (!executable) return undefined;

  const { stdout, code } = await run(
    'otool',
    ['-X', '-s', '__TEXT', '__entitlements', path.join(appPath, executable)],
    60_000
  );
  // `undefined` means the question could not be asked; `{}` means it was asked and the
  // binary carries no entitlements at all. Collapsing the two turns a build that cannot
  // register into a check that quietly skips.
  if (code !== 0) return undefined;

  const text = stdout.trim() ? decodeOtoolSection(stdout) : '';
  if (!text.includes('<plist')) return {};

  // A handful of string values is all this is for; a full plist parse would mean writing
  // the section out to a temp file for plutil, and nothing here needs the rest of it.
  const entitlements: Record<string, string> = {};
  for (const match of text.matchAll(
    /<key>([^<]+)<\/key>\s*<string>([^<]*)<\/string>/g
  )) {
    entitlements[match[1]] = match[2];
  }
  return entitlements;
}

/**
 * `otool -X -s` prints the section after an address column in one of two layouts: for arm64,
 * little-endian 32-bit words, four to a line; for x86_64, single bytes, sixteen to a line.
 * Reading only the first left an Intel build with no entitlements at all.
 */
export function decodeOtoolSection(stdout: string): string {
  const bytes: number[] = [];
  for (const line of stdout.split('\n')) {
    const tokens = line.trim().split(/\s+/).slice(1);
    for (const token of tokens) {
      if (/^[0-9a-f]{2}$/i.test(token)) {
        bytes.push(parseInt(token, 16));
      } else if (/^[0-9a-f]{8}$/i.test(token)) {
        for (let i = 6; i >= 0; i -= 2) {
          bytes.push(parseInt(token.slice(i, i + 2), 16));
        }
      }
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

export interface Freshness {
  installedAt?: Date;
  storeWrittenAt?: Date;
  /** True when the SDK's store predates the installed bundle. */
  tokenPredatesInstall: boolean;
}

/**
 * Whether the token on disk belongs to the build being verified.
 *
 * A reinstall gives the app a new bundle and leaves its container alone, so the stored
 * token can be older than the binary it is supposed to belong to — and a dead token reads
 * exactly like a live one.
 */
export async function tokenFreshness(
  appPath: string | undefined,
  preferencesDirectory: string,
  bundleId: string
): Promise<Freshness> {
  // The folder that holds the bundle, not the bundle: `simctl install` keeps the build's
  // timestamps on the `.app`, so a build from a month ago installed today read as a month old.
  const installedAt = appPath
    ? (await fs.stat(path.dirname(appPath)).catch(() => undefined))?.mtime
    : undefined;
  // The newest of the SDK's own store and the CDP layer's store, because the SDK rewrites
  // its file only when the token actually changes: re-registering with the same token
  // leaves it untouched, and comparing that alone warns about every reinstall forever.
  const entries = await fs.readdir(preferencesDirectory).catch(() => []);
  const written = entries.filter(
    (entry: string) =>
      entry === `io.customer.sdk.${bundleId}.shared.plist` ||
      entry.startsWith('com.segment.storage.')
  );
  const times = (
    await Promise.all(
      written.map((entry: string) =>
        fs
          .stat(path.join(preferencesDirectory, entry))
          .then((stat) => stat.mtime)
          .catch(() => undefined)
      )
    )
  ).filter((time): time is Date => Boolean(time));
  const storeWrittenAt = times.length
    ? new Date(Math.max(...times.map((time) => time.getTime())))
    : undefined;

  return {
    installedAt,
    storeWrittenAt,
    tokenPredatesInstall: Boolean(
      installedAt && storeWrittenAt && storeWrittenAt < installedAt
    ),
  };
}
