import { CioContext } from '../../platform/cio/cli';
import { stopwatch } from '../../core/clock';
import { Reporter } from '../../core/report/render';
import { Asker } from '../../core/prompt';
import { freshness, watchFor } from '../../platform/observe';
import { startAndroidCapture } from '../../platform/android/logcat';
import { Selection } from './select';
import { AndroidProjectModel } from '../../platform/android/project';
import { whyNoSend } from './on_device/send';
import { runAndroidDeliveredMatrix } from './on_device/android';
import { ALL_STATES, AppState } from '../../platform/app_state';
import {
  describeAndroidTarget,
  listAndroidTargets,
  packageInstalled,
  readAndroidSdkState,
  selectAndroidTarget,
} from '../../platform/android/device';
import {
  AndroidDeviceFacts,
  androidDeviceReady,
  gatherAndroidDevice,
  stoppedBeforeRun,
} from './registration/android_device';
import { androidWiring } from './registration/android_wiring';
import { profileLinked } from './registration/profile_linked';
import { launchAndroidApp } from '../../platform/android/app_state';
import {
  gatherWorkspace,
  workspaceReady,
} from './registration/workspace_ready';
import { PushLadder, RUNG_TITLES } from './types';
import { VerifyPushOptions, evidenceDirectoryFor } from './options';
import { ClimbResult, skipRest, skipSending } from './climb';
import { addSent, askToSend, tapPlanFor } from './sending';
import { watchProgress } from '../../platform/observe';
import { sdkKeyTrusted } from '../../platform/sdk_version';
import { profileToken, readAndroidStateLine } from './state_line';

/**
 * What the device says about the key the app runs with, for the workspace rung. A key guessed
 * from a CDP store's name proves nothing on SDK 5, where another Segment SDK may own the
 * store, so it is not trusted to settle a foreign-key finding.
 */
export function workspaceKeyInput(
  device: Pick<AndroidDeviceFacts, 'sdk' | 'sdkVersion' | 'stateLine'>
): { sdkKey?: string; sdkKeyPrefix?: string; sdkKeyChecked: boolean } {
  return {
    sdkKey: device.sdk?.writeKey,
    sdkKeyPrefix: device.stateLine?.keyPrefix,
    sdkKeyChecked: sdkKeyTrusted(
      'android',
      device.sdkVersion?.version,
      device.sdk?.writeKeyInferred
    ),
  };
}

/**
 * The Android climb.
 *
 * The same four rungs and the same cause-code vocabulary, because the plugin reading this
 * should not need to learn a second contract. What differs is the evidence: no extension to
 * prove ran, a stopped state that blocks delivery outright, and a permission that gates
 * display without touching delivery at all.
 */
export async function climbAndroid(
  ladder: PushLadder,
  projectPath: string,
  options: VerifyPushOptions,
  reporter: Reporter,
  cio: CioContext,
  selection: Selection,
  model: AndroidProjectModel,
  asker: Asker
): Promise<ClimbResult> {
  const wiringRung = reporter.rung(RUNG_TITLES.project_wiring);
  wiringRung.phase('reading the project');
  const wiring = await androidWiring({
    projectPath,
    appModuleName: selection.appModuleName,
    packageName: selection.packageName,
    variantName: selection.variant?.variantName,
    model,
  });
  wiringRung.done(wiring.rung);
  ladder.adopt(wiring.rung);
  if (ladder.halted || !wiring.model) {
    skipRest(
      ladder,
      reporter,
      ['workspace_ready', 'device_ready', 'profile_linked'],
      options
    );
    return { projectName: wiring.model?.appModuleName };
  }

  // The project says which ids it *can* build; the chosen variant says which one is
  // installed, and they differ the moment an applicationIdSuffix is in play.
  const packageName = selection.packageName ?? wiring.applicationId;

  let observed = false;
  if (options.observe && selection.targetSelector && packageName) {
    // Matched the way `--device` matched it, so a model name watches that device's serial.
    const { target: chosen } = selectAndroidTarget(
      await listAndroidTargets(),
      selection.targetSelector
    );
    if (chosen) {
      const watch = await observeAndroid({
        serial: chosen.serial,
        packageName,
        reporter,
        evidenceDirectory: options.evidence,
      });
      observed = watch.observed;
    }
  }

  const deviceTimer = stopwatch();
  const deviceRung = reporter.rung(RUNG_TITLES.device_ready);
  deviceRung.phase('reading the target');
  const device = await gatherAndroidDevice({
    packageName,
    selector: selection.targetSelector,
    sdkVersion: wiring.sdkVersion,
    given: options.given,
    readStateLine: (target) => {
      deviceRung.phase("starting the app to read the SDK's state from logcat");
      return readAndroidStateLine(target.serial, packageName as string);
    },
  });
  const deviceMs = deviceTimer();

  const workspaceTimer = stopwatch();
  const workspaceRung = reporter.rung(RUNG_TITLES.workspace_ready);
  workspaceRung.phase('resolving the workspace');
  const workspace = await gatherWorkspace({
    cio,
    platform: 'android',
    provider: 'fcm',
    resolution: selection.resolution,
    ...workspaceKeyInput(device),
  });
  const ready = workspaceReady(workspace);
  ladder.adopt(ready, workspaceTimer());
  workspaceRung.done(ready);
  if (ladder.halted) {
    skipRest(ladder, reporter, ['device_ready', 'profile_linked'], options);
    return { projectName: wiring.model.appModuleName };
  }

  // A user the SDK identified, and a token store the tool couldn't find: Customer.io's own
  // record of the app's one device on that profile stands in.
  const environmentId = workspace.resolution?.workspace?.id;
  // The profile's token answers the registration checks. It is not sent to: the profile's one
  // device for the app can be another phone, and a push to it proves nothing about this one.
  let tokenFromProfile = false;
  if (
    device.sdk &&
    !device.sdk.deviceToken &&
    device.sdk.userId &&
    !device.sdk.stores.sdk &&
    !device.sdk.notDebuggable &&
    environmentId
  ) {
    const token = await profileToken(
      environmentId,
      device.sdk.userId,
      'android',
      packageName
    );
    if (token) {
      device.sdk.deviceToken = token;
      device.sdk.tokenFromProfile = true;
      tokenFromProfile = true;
      device.sdk.sources.push(
        "Customer.io: the profile's one Android device for this app"
      );
    }
  }
  // Told a send is coming only when one can be: opening the app for the pushes is what
  // clears the stopped state, so a run that will not send must still warn about it.
  const deviceRungResult = androidDeviceReady(
    device,
    packageName,
    sendsPlanned({
      send: options.send,
      dryRun: options.dryRun,
      serial: device.target?.serial,
      packageName,
      environmentId,
      token: tokenFromProfile ? undefined : device.sdk?.deviceToken,
    })
  );
  ladder.adopt(deviceRungResult, deviceMs);
  deviceRung.done(deviceRungResult);
  if (ladder.halted) {
    skipRest(ladder, reporter, ['profile_linked'], options);
    return { projectName: wiring.model.appModuleName };
  }

  const profileTimer = stopwatch();
  const profileRung = reporter.rung(RUNG_TITLES.profile_linked);
  profileRung.phase('checking the profile');
  const profile = await profileLinked({
    cio,
    environmentId: workspace.resolution?.workspace?.id,
    userId: device.sdk?.userId,
    anonymousId: device.sdk?.anonymousId,
    token: device.sdk?.deviceToken,
    tokenFromProfile,
    candidates: selection.resolution.candidates,
    onSweep: (workspace) =>
      profileRung.phase(`looking in ${workspace.name ?? workspace.id}`),
    onWait: (text) => profileRung.phase(text),
    foreground: async () => {
      if (!device.target || !packageName) return undefined;
      profileRung.phase(
        'opening the app, so what it queued in the background can go out'
      );
      const launched = await launchAndroidApp(
        device.target.serial,
        packageName
      );
      return launched.ok ? launched.how : undefined;
    },
    bundleId: packageName,
  });
  ladder.adopt(profile, profileTimer());
  profileRung.done(profile);
  // The last rung: nothing after it to skip, but a blocker here still stops the sends.
  if (ladder.halted) {
    skipRest(ladder, reporter, [], options);
    return { projectName: wiring.model.appModuleName };
  }

  const androidFreshness = freshness({
    installedAt: device.installedAt,
    observed,
  });

  // Android's delivered cells never re-send, so there are no retries to announce.
  const consent = await askToSend(ladder, options, reporter, asker, {
    target:
      device.target &&
      `${describeAndroidTarget(device.target)} · ${device.target.serial}`,
    app: packageName,
    workspace: workspace.resolution?.workspace,
    login: cio.profile,
    token: tokenFromProfile ? undefined : device.sdk?.deviceToken,
    delivered: selection.states,
    retries: false,
  });
  let sent = false;
  if (consent?.granted !== false) {
    sent = await androidMatrix(
      ladder,
      options,
      reporter,
      asker,
      selection.states,
      {
        serial: device.target?.serial,
        deviceName: device.target?.model,
        packageName,
        environmentId: workspace.resolution?.workspace?.id,
        workspaceReason: workspace.resolution?.unresolvedReason ?? cio.reason,
        token: tokenFromProfile ? undefined : device.sdk?.deviceToken,
        tokenFromProfile,
        sdkVersion: device.sdkVersion?.version,
      }
    );
  }

  return {
    projectName: wiring.model.appModuleName,
    observed,
    notes: [...(sent ? [stoppedBeforeRun(device)] : [])].filter(
      (note): note is string => Boolean(note)
    ),
    freshnessNote: androidFreshness.note,
    consent,
  };
}

/**
 * Observed mode, Android.
 *
 * A capture opens before anything else, because the interesting failures are the ones
 * where nothing appears — a token that never arrives has its reason in the log, and that
 * is exactly the run where an after-the-fact read has nothing to show. The capture is
 * stopped before the climb continues: two concurrent log streams on one target return
 * nothing at all, and the matrix opens its own.
 */
async function observeAndroid(input: {
  serial: string;
  packageName: string;
  reporter: Reporter;
  evidenceDirectory?: string;
}): Promise<{ observed: boolean; evidencePath?: string; notes: string[] }> {
  const handle = input.reporter.rung('Observing');
  const capture = await startAndroidCapture(
    input.serial,
    input.evidenceDirectory
  );
  const notes: string[] = [];
  let observed = false;

  try {
    const installed = await watchFor(
      {
        label: 'app installed',
        instruction: `Install and launch the build on ${input.serial}.`,
        probe: async () =>
          (await packageInstalled(input.serial, input.packageName))
            ? true
            : undefined,
      },
      watchProgress(input, handle)
    );
    if (installed.timedOut) {
      notes.push('the app was never installed while watching');
      return { observed, evidencePath: capture.evidencePath, notes };
    }
    if (installed.at) {
      observed = true;
      notes.push('watched the app appear on the target');
    }

    const token = await watchFor(
      {
        label: 'push token',
        instruction:
          'Launch the app, and allow notifications, so the SDK registers a token.',
        probe: async () =>
          (await readAndroidSdkState(input.serial, input.packageName))
            .deviceToken,
      },
      watchProgress(input, handle)
    );
    if (token.at) {
      observed = true;
      notes.push('watched the SDK register a push token');
    } else if (token.timedOut) {
      notes.push('no push token appeared while watching');
    }

    const identity = await watchFor(
      {
        label: 'login',
        instruction: 'Log in on the device so the SDK identifies a profile.',
        probe: async () =>
          (await readAndroidSdkState(input.serial, input.packageName)).userId,
      },
      watchProgress(input, handle)
    );
    if (identity.at) {
      observed = true;
      notes.push(`watched a login as ${identity.value}`);
    } else if (identity.timedOut) {
      notes.push('nobody logged in while watching');
    }
  } finally {
    await capture.stop();
    handle.done({
      id: 'device_ready',
      title: 'Observing',
      checks: [],
      skipped: notes.join('; ') || 'nothing left to watch',
    });
  }

  return { observed, evidencePath: capture.evidencePath, notes };
}

async function androidMatrix(
  ladder: PushLadder,
  options: VerifyPushOptions,
  reporter: Reporter,
  asker: Asker,
  states: AppState[] | undefined,
  inputs: {
    serial?: string;
    deviceName?: string;
    packageName?: string;
    environmentId?: string;
    workspaceReason?: string;
    token?: string;
    tokenFromProfile?: boolean;
    sdkVersion?: string;
  }
): Promise<boolean> {
  // Registration sends nothing, and says so in its closing line rather than as a skipped
  // section: nothing it asked for was left unproven.
  if (!options.send) return false;
  if (
    !inputs.serial ||
    !inputs.packageName ||
    !inputs.environmentId ||
    !inputs.token
  ) {
    const skipped =
      whyNoSend({
        target: inputs.serial,
        app: inputs.packageName,
        workspaceId: inputs.environmentId,
        workspaceReason: inputs.workspaceReason,
        token: inputs.token,
        tokenFromProfile: inputs.tokenFromProfile,
      }) ?? 'no push was sent';
    skipSending(ladder, options, skipped);
    return false;
  }

  const plan = tapPlanFor(options, asker, states ?? ALL_STATES);
  const { delivered, opened } = await runAndroidDeliveredMatrix({
    serial: inputs.serial,
    deviceName: inputs.deviceName,
    packageName: inputs.packageName,
    environmentId: inputs.environmentId,
    token: inputs.token,
    sdkVersion: inputs.sdkVersion,
    states,
    dryRun: options.dryRun,
    reporter,
    evidenceDirectory: evidenceDirectoryFor(options),
    tap: plan.tap,
  });
  await addSent(
    ladder,
    options,
    { delivered, opened },
    {
      environmentId: inputs.environmentId,
      reporter,
      tapSkipped: plan.skipped,
    }
  );
  // A dry run goes through the matrix and sends nothing.
  return !options.dryRun;
}

/** Whether this run will send pushes: asked to, and holding everything a send needs. */
export function sendsPlanned(input: {
  send?: boolean;
  dryRun?: boolean;
  serial?: string;
  packageName?: string;
  environmentId?: string;
  token?: string;
}): boolean {
  return Boolean(
    input.send &&
      !input.dryRun &&
      input.serial &&
      input.packageName &&
      input.environmentId &&
      input.token
  );
}
