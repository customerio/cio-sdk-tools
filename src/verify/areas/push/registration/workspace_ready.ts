import { CioContext } from '../../../platform/cio/cli';
import { PushCredential, PushProvider, pushCredential } from '../credentials';
import {
  Workspace,
  WorkspaceResolution,
} from '../../../platform/cio/workspace';
import { SourceKey, shortKey, workspaceKeys } from '../../../platform/cio/keys';
import { KeyLiteral } from '../../../platform/ios/source';
import { fail, pass, skipped, warn } from '../../../core/report/ladder';
import { Check, Rung } from '../../../core/report/types';
import { RUNG_TITLES } from '../types';
import { compareVersions } from '../../../platform/sdk_version';

export interface WorkspaceFacts {
  cio: CioContext;
  platform: 'ios' | 'android';
  provider: PushProvider;
  resolution?: WorkspaceResolution;
  credential?: PushCredential;
  credentialError?: string;
  keys?: KeyFacts;
}

/** The keys the app and its extension run with, and whose they are. */
export interface KeyFacts {
  /** Read from the SDK's store on the device. */
  sdkKey?: string;
  /** The first characters of the key, as the SDK's own state line gives them. */
  sdkKeyPrefix?: string;
  /**
   * The SDK key came from where this SDK version keeps it. A key read from a store whose
   * layout the tool hasn't checked may be no key at all, so it can't convict the app.
   */
  sdkKeyChecked?: boolean;
  /** Read from the extension's sources. */
  extensionKey?: KeyLiteral;
  workspaceKeys: SourceKey[];
  error?: string;
}

/**
 * The credential half of the pipeline, which the project on disk cannot see and the device
 * cannot see either. A workspace with no APNs key accepts every send and delivers none.
 */
export async function gatherWorkspace(options: {
  cio: CioContext;
  platform: 'ios' | 'android';
  provider: PushProvider;
  /** Settled by the selection phase — this rung checks the choice, it does not make it. */
  resolution: WorkspaceResolution;
  sdkKey?: string;
  sdkKeyPrefix?: string;
  sdkKeyChecked?: boolean;
  extensionKey?: KeyLiteral;
}): Promise<WorkspaceFacts> {
  const base = {
    cio: options.cio,
    platform: options.platform,
    provider: options.provider,
  };
  if (!options.cio.authenticated) return base;

  const resolution = options.resolution;
  const workspace = resolution.workspace;
  if (!workspace) return { ...base, resolution };

  const [credential, keys] = await Promise.all([
    pushCredential(workspace.id, options.provider),
    gatherKeys(workspace, options),
  ]);
  return {
    ...base,
    resolution,
    credential: credential.credential,
    credentialError: credential.ok ? undefined : credential.error,
    keys,
  };
}

async function gatherKeys(
  workspace: Workspace,
  options: {
    sdkKey?: string;
    sdkKeyPrefix?: string;
    sdkKeyChecked?: boolean;
    extensionKey?: KeyLiteral;
  }
): Promise<KeyFacts | undefined> {
  if (!options.sdkKey && !options.sdkKeyPrefix && !options.extensionKey) {
    return undefined;
  }
  const listed = await workspaceKeys(workspace.id);
  return {
    sdkKey: options.sdkKey,
    sdkKeyPrefix: options.sdkKey ? undefined : options.sdkKeyPrefix,
    sdkKeyChecked: options.sdkKeyChecked,
    extensionKey: options.extensionKey,
    workspaceKeys: listed.keys,
    error: listed.error,
  };
}

export function workspaceReady(
  facts: WorkspaceFacts,
  apsEnvironment?: string,
  /** The iOS SDK's version, which says whether it reports its APNs environment. */
  sdkVersion?: string
): Rung {
  const rung: Rung = {
    id: 'workspace_ready',
    title: RUNG_TITLES.workspace_ready,
    checks: [],
  };

  // Without the CLI there is no workspace half at all. That is a skip, never a pass: the
  // run degrades to what can be seen locally and says so.
  if (!facts.cio.authenticated) {
    const reason = facts.cio.reason ?? 'the cio CLI is unavailable';
    rung.skipped = reason;
    // Named, so the report has a cause to act on: a run that skips the whole workspace half
    // is inconclusive for a reason the reader can fix.
    rung.checks.push({
      ...skipped(
        'cio_available',
        'The cio CLI is installed and logged in',
        reason
      ),
      cause: 'workspace.cio_unavailable',
    });
    return rung;
  }

  const resolution = facts.resolution;
  if (!resolution?.workspace) {
    rung.skipped = describeUnresolved(resolution);
    return rung;
  }

  rung.checks.push(
    pass(
      'workspace_selected',
      `Workspace: ${resolution.workspace.name ?? resolution.workspace.id} (${
        resolution.workspace.id
      })`,
      workspaceEvidence(resolution)
    )
  );

  rung.checks.push(credentialCheck(facts));
  rung.summary = `${
    resolution.workspace?.name ?? resolution.workspace?.id ?? 'unresolved'
  } · ${facts.provider === 'fcm' ? 'FCM' : 'APNs'}`;
  const environment = environmentCheck(facts, apsEnvironment, sdkVersion);
  if (environment) rung.checks.push(environment);
  rung.checks.push(...keyChecks(facts));

  return rung;
}

/**
 * The keys decide where the app and its extension report, which nothing else in the run can
 * see: a push sent to the device's token arrives whichever workspace the app talks to.
 */
function keyChecks(facts: WorkspaceFacts): Check[] {
  const keys = facts.keys;
  if (!keys) return [];
  const checks: Check[] = [];
  const name = facts.resolution?.workspace?.name ?? 'this workspace';

  const sdkKey = keys.sdkKey ?? keys.sdkKeyPrefix;
  if (sdkKey) {
    const label = `App reports to ${name}`;
    const check = judgedKey(keys, sdkKey, {
      id: 'sdk_key',
      label,
      where: 'the SDK on the device',
      cause: 'workspace.sdk_key_foreign',
      prefix: !keys.sdkKey,
    });
    // The SDK said its key itself, or the tool read it where this SDK version keeps it.
    const trusted = !keys.sdkKey || keys.sdkKeyChecked;
    checks.push(
      check.verdict === 'fail' && !trusted
        ? {
            ...skipped(
              'sdk_key',
              label,
              `the key read off the device (${shortKey(
                sdkKey
              )}) came from a store this tool hasn't checked for this SDK version`
            ),
            cause: 'device.sdk_state_unreadable',
          }
        : check
    );
  }
  if (keys.extensionKey) {
    const label = `Extension reports to ${name}`;
    checks.push(
      judgedKey(keys, keys.extensionKey.value, {
        id: 'extension_key',
        label,
        where: `the extension, at ${keys.extensionKey.site}`,
        cause: 'workspace.extension_key_foreign',
      })
    );
  }
  return checks;
}

/**
 * Unproven, with a cause so the run ends inconclusive. A skip with no cause exits 0 as
 * "registered for push", while the key that could not be checked may be the foreign one.
 */
/**
 * The keys that loaded still settle a match. A key missing from them is only unproven when
 * some source's keys could not be read, since it may be one of those.
 */
function judgedKey(
  keys: KeyFacts,
  key: string,
  check: Parameters<typeof keyCheck>[2]
): Check {
  const judged = keyCheck(keys, key, check);
  return keys.error && judged.verdict !== 'pass'
    ? keysUnreadable(check.id, check.label, keys.error)
    : judged;
}

function keysUnreadable(id: string, label: string, error: string): Check {
  return {
    ...skipped(id, label, `the workspace's keys could not be read: ${error}`),
    cause: 'workspace.lookup_failed',
  };
}

function keyCheck(
  keys: KeyFacts,
  key: string,
  check: {
    id: string;
    label: string;
    where: string;
    cause: string;
    /** Only the key's first characters are known. */
    prefix?: boolean;
  }
): Check {
  const held = keys.workspaceKeys.find((entry) =>
    check.prefix ? entry.key.startsWith(key) : entry.key === key
  );
  if (held) {
    return pass(check.id, check.label, [
      `key ${shortKey(key)}, from source "${held.source}"`,
    ]);
  }
  const foreign = `${check.where} runs with key ${shortKey(
    key
  )}, which no source in this workspace issued`;
  return fail(check.id, check.label, check.cause, [foreign], foreign);
}

function workspaceEvidence(resolution: WorkspaceResolution): string[] {
  switch (resolution.how) {
    case 'explicit':
      return ['chosen with --workspace'];
    case 'chosen':
      return [`chosen from ${resolution.candidates.length} workspaces`];
    case 'only_environment':
      return ['the account has one workspace'];
    default:
      return [];
  }
}

function describeUnresolved(resolution?: WorkspaceResolution): string {
  return resolution?.unresolvedReason ?? 'no account id in the cio CLI config';
}

function credentialCheck(facts: WorkspaceFacts): Check {
  const label =
    facts.provider === 'fcm'
      ? 'Workspace has an FCM push credential'
      : 'Workspace has an APNs push credential';

  if (facts.credentialError) {
    // Unproven, never a warning: the credential that could not be read may be the missing
    // one, and a warning exits 0 with "registered for push".
    return {
      ...skipped('push_credential', label, facts.credentialError),
      cause: 'workspace.lookup_failed',
    };
  }
  if (!facts.credential) {
    return fail(
      'push_credential',
      label,
      facts.provider === 'fcm'
        ? 'workspace.fcm_credential_missing'
        : 'workspace.apns_credential_missing',
      [`no push_${facts.provider} credential on this environment`]
    );
  }
  // An iOS token from Firebase goes out through Firebase only when the credential says it
  // may; otherwise Customer.io refuses every send with NoProviderConfigured.
  if (
    facts.platform === 'ios' &&
    facts.provider === 'fcm' &&
    facts.credential.config !== 'allow_ios'
  ) {
    return fail(
      'push_credential',
      'Workspace sends iOS pushes through Firebase',
      'workspace.fcm_ios_not_enabled',
      [
        'the app links MessagingPushFCM, so its iOS token comes from Firebase',
        `the FCM credential's config is ${
          facts.credential.config ? `"${facts.credential.config}"` : 'empty'
        }, not "allow_ios"`,
      ]
    );
  }
  return pass('push_credential', label, [
    facts.credential.username
      ? `key: ${facts.credential.username}`
      : 'key uploaded',
  ]);
}

/**
 * A sandbox credential cannot deliver to a production build and the reverse is equally
 * silent, so the pair is compared rather than each side reported on its own.
 */
function environmentCheck(
  facts: WorkspaceFacts,
  apsEnvironment?: string,
  sdkVersion?: string
): Check | undefined {
  // FCM has no sandbox and production split, so there is no pair to compare. Inventing a
  // check here would mean inventing a distinction Firebase does not make.
  if (facts.provider === 'fcm') return undefined;
  if (!facts.credential) return undefined;

  // An empty `config` is what the API returns for a credential whose environment was never
  // recorded. Silently skipping the comparison would leave the developer believing it was
  // checked, so the gap is named instead.
  const config = facts.credential.config;
  if (!config) {
    return warn(
      'credential_environment',
      "Credential environment matches the build's",
      'workspace.credential_config_unknown',
      [
        'the workspace credential declares no environment',
        apsEnvironment
          ? `build aps-environment: ${apsEnvironment}`
          : 'the build declares no aps-environment either',
      ]
    );
  }

  if (!apsEnvironment) {
    return warn(
      'credential_environment',
      "Credential environment matches the build's",
      'workspace.build_environment_unknown',
      [
        `credential is ${config}`,
        'the build declares no aps-environment, so there is nothing to compare',
      ]
    );
  }

  const expected = apsEnvironment === 'production' ? 'production' : 'sandbox';
  if (config === 'auto') {
    return autoCheck(expected, apsEnvironment, sdkVersion);
  }
  const evidence = [
    `credential: ${config}`,
    `build aps-environment: ${apsEnvironment}`,
  ];

  return config === expected
    ? pass(
        'credential_environment',
        "Credential environment matches the build's",
        evidence
      )
    : fail(
        'credential_environment',
        "Credential environment matches the build's",
        'workspace.env_mismatch',
        [
          ...evidence,
          `a ${apsEnvironment} build needs a ${expected} credential`,
        ],
        `a ${apsEnvironment} build needs a ${expected} credential`
      );
}

/**
 * An `auto` credential sends a development build to sandbox only to a device whose saved
 * APNs environment is sandbox, so such a device has to be checked for the saved value.
 */
export function needsSandboxReport(
  facts: Pick<WorkspaceFacts, 'provider' | 'credential'>,
  apsEnvironment?: string
): boolean {
  return (
    facts.provider !== 'fcm' &&
    facts.credential?.config === 'auto' &&
    Boolean(apsEnvironment) &&
    apsEnvironment !== 'production'
  );
}

/** The iOS SDK reports its APNs environment as a device attribute from this version. */
const REPORTS_ENVIRONMENT_SINCE = '5.3.0';

/**
 * An `auto` credential sends to sandbox only a device that reports the sandbox environment,
 * and to production otherwise. A production build is sent to production either way. A
 * development build needs the report, which the SDK makes from the signing profile.
 */
function autoCheck(
  expected: 'sandbox' | 'production',
  apsEnvironment: string | undefined,
  sdkVersion: string | undefined
): Check {
  const label = "Credential environment matches the build's";
  const evidence = [
    'credential: auto',
    `build aps-environment: ${apsEnvironment}`,
  ];
  if (expected === 'production') {
    return pass('credential_environment', label, [
      ...evidence,
      'auto sends to production unless the device reports the sandbox environment',
    ]);
  }
  if (
    sdkVersion &&
    compareVersions(sdkVersion, REPORTS_ENVIRONMENT_SINCE) >= 0
  ) {
    return pass('credential_environment', label, [
      ...evidence,
      `iOS SDK ${sdkVersion} reports the sandbox environment of a development build, which auto sends to sandbox`,
    ]);
  }
  return warn(
    'credential_environment',
    label,
    'workspace.credential_auto_unconfirmed',
    [
      ...evidence,
      `auto sends a development build to sandbox only when the device reports the sandbox environment, which the iOS SDK does from ${REPORTS_ENVIRONMENT_SINCE}`,
      sdkVersion
        ? `this app is on ${sdkVersion}`
        : "this app's SDK version is unknown",
    ]
  );
}
