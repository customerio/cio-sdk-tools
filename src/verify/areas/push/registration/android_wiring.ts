import * as path from 'path';
import {
  AndroidProjectModel,
  AndroidWrapper,
  GoogleServicesFile,
  PUSH_MODULE_NAMES,
  androidSdkVersion,
  googleServicesFolders,
  googleServicesFor,
  loadAndroidProject,
  resolveInitAtLaunch,
} from '../../../platform/android/project';
import { SdkVersion } from '../../../platform/sdk_version';
import { fail, pass, skipped, warn } from '../../../core/report/ladder';
import { Check, Rung } from '../../../core/report/types';
import { RUNG_TITLES } from '../types';

export interface AndroidWiringResult {
  rung: Rung;
  model?: AndroidProjectModel;
  applicationId?: string;
  /** The native SDK's version the app builds with, when the build files say. */
  sdkVersion?: SdkVersion;
}

/**
 * Rung 1 for Android.
 *
 * The same question as on iOS — could this project ever report a push? — with different
 * furniture. There is no extension to find, and in its place sit the two things Android
 * gets wrong most often: a google-services.json that belongs to a different app, and
 * initialization that happens in an Activity a push will never start.
 */
export async function androidWiring(input: {
  projectPath: string;
  appModuleName?: string;
  /** Already parsed by the selection phase, which needed it to list the variants. */
  model?: AndroidProjectModel;
  /** The installed variant's package, `applicationIdSuffix` and flavor included. */
  packageName?: string;
  /** The installed variant's name, when the selection settled on one. */
  variantName?: string;
}): Promise<AndroidWiringResult> {
  const rung: Rung = {
    id: 'project_wiring',
    title: RUNG_TITLES.project_wiring,
    checks: [],
  };

  const model =
    input.model ??
    (await loadAndroidProject(input.projectPath, input.appModuleName));
  if (!model) {
    rung.skipped = `no Gradle app module found at or above ${input.projectPath}`;
    return { rung };
  }

  rung.checks.push(
    pass('app_module', `App module: ${model.appModuleName}`, [
      model.applicationId
        ? `applicationId ${model.applicationId}`
        : 'applicationId could not be resolved from the build files',
      `${model.sources.length} source files`,
    ])
  );

  rung.checks.push(sdkCheck(model));
  rung.checks.push(pushModuleCheck(model));
  rung.checks.push(initCheck(model));
  rung.checks.push(
    googleServicesCheck(model, input.packageName, input.variantName)
  );
  rung.checks.push(notificationPermissionCheck(model));

  const forwarding = messagingServiceCheck(model);
  if (forwarding) rung.checks.push(forwarding);

  rung.summary = `${model.appModuleName} · ${
    shippedModules(model).find((name) => name.includes('push')) ??
    'no push module'
  }`;
  return {
    rung,
    model,
    applicationId: model.applicationId,
    sdkVersion: await androidSdkVersion(model),
  };
}

/** The app's own SDK modules, and those its wrapper package brings. */
/** Modules that depend on Firebase Messaging, whose manifest declares POST_NOTIFICATIONS. */
const FIREBASE_PUSH_MODULES = ['messaging-push-fcm', 'messagingpush'];

function shippedModules(model: AndroidProjectModel): string[] {
  return [
    ...new Set([...model.sdkModules, ...(model.wrapper?.sdkModules ?? [])]),
  ];
}

function describeWrapper(wrapper: AndroidWrapper): string {
  return wrapper.version ? `${wrapper.name} ${wrapper.version}` : wrapper.name;
}

function sdkCheck(model: AndroidProjectModel): Check {
  const wrapper = model.wrapper;
  if (model.sdkModules.length === 0 && wrapper?.declared) {
    return pass('sdk_present', 'Customer.io SDK is a dependency', [
      wrapper.sdkModules.length > 0
        ? `through ${describeWrapper(wrapper)}: ${wrapper.sdkModules
            .sort()
            .join(', ')}`
        : `${wrapper.name} is declared`,
    ]);
  }
  return model.sdkModules.length > 0
    ? pass('sdk_present', 'Customer.io SDK is a dependency', [
        model.sdkModules.sort().join(', '),
      ])
    : fail(
        'sdk_present',
        'Customer.io SDK is a dependency',
        'wiring.sdk_absent',
        ['no io.customer.android dependency in the build files']
      );
}

export function pushModuleCheck(model: AndroidProjectModel): Check {
  const modules = shippedModules(model);
  const found = PUSH_MODULE_NAMES.filter((name) => modules.includes(name));
  const wrapper = model.wrapper;
  if (found.length === 0 && wrapper?.declared && !wrapper.directory) {
    return {
      ...skipped(
        'push_module',
        'Push module is a dependency',
        `${wrapper.name} is not installed, so the modules it brings could not be read`
      ),
      cause: 'wiring.wrapper_not_installed',
    };
  }
  // A warning, not a skip: the run still proves push end to end, which needs the module.
  if (found.length === 0 && wrapper?.directory && !wrapper.sdkModulesRead) {
    return warn(
      'push_module',
      'Push module is a dependency',
      'wiring.wrapper_build_unread',
      [
        `${wrapper.name}'s Gradle files declare the SDK in a way this tool doesn't read`,
      ]
    );
  }
  return found.length > 0
    ? pass(
        'push_module',
        'Push module is a dependency',
        found.map((name) =>
          wrapper && !model.sdkModules.includes(name)
            ? `${name}, through ${describeWrapper(wrapper)}`
            : name
        )
      )
    : fail(
        'push_module',
        'Push module is a dependency',
        'wiring.push_module_missing',
        [`modules found: ${model.sdkModules.join(', ') || 'none'}`],
        `Customer.io modules found: ${model.sdkModules.join(', ') || 'none'}`
      );
}

function initCheck(model: AndroidProjectModel): Check {
  if (model.wrapper) return wrapperInitCheck(model, model.wrapper);
  const resolution = resolveInitAtLaunch(model);
  if (resolution.verdict === true) {
    return pass(
      'init_at_launch',
      'SDK initialization runs from Application',
      resolution.evidence
    );
  }
  if (resolution.verdict === false) {
    return fail(
      'init_at_launch',
      'SDK initialization runs from Application',
      model.initSites.length === 0
        ? 'wiring.init_absent'
        : 'wiring.init_not_at_launch',
      resolution.evidence
    );
  }
  return warn(
    'init_at_launch',
    'SDK initialization runs from Application',
    'wiring.init_launch_unproven',
    resolution.evidence
  );
}

/**
 * A wrapper app calls `CustomerIO.initialize` from JavaScript or Dart, and only the call has
 * to be there. The native SDK starts with the app's process and handles a push before any of
 * that code runs, so the rule that initialization belongs in Application is not the
 * wrapper's to follow. Expo's plugin writes a native call instead, which counts the same.
 */
function wrapperInitCheck(
  model: AndroidProjectModel,
  wrapper: AndroidWrapper
): Check {
  const sites = [
    ...wrapper.initSites.map((site) => `${site.file}:${site.line}`),
    ...model.initSites.map(
      (site) => `${site.file}:${site.line} in ${site.scope}`
    ),
  ];
  const language =
    wrapper.framework === 'flutter' ? 'Dart' : 'JavaScript and TypeScript';
  return sites.length > 0
    ? pass('init_present', 'CustomerIO.initialize is called', sites)
    : fail(
        'init_present',
        'CustomerIO.initialize is called',
        'wiring.init_absent',
        [
          `searched ${wrapper.searchedFiles} ${language} files under ${wrapper.root}`,
          `and ${model.sources.length} Kotlin and Java files`,
        ]
      );
}

export function googleServicesCheck(
  model: AndroidProjectModel,
  /** The installed variant's package; the build files' applicationId otherwise. */
  packageName?: string,
  /** The installed variant's name (`debug`, `fidDebug`), which says which file the build reads. */
  variantName?: string
): Check {
  const services = model.googleServices;
  if (!services) {
    return fail(
      'google_services',
      'google-services.json is present and matches this app',
      'wiring.google_services_missing',
      [
        `looked in ${model.appModuleName}`,
        ...(googleServicesFolders(variantName)
          ? [
              `the ${variantName} build searches ${googleServicesFolders(
                variantName
              )!
                .map((folder) => folder || 'the module root')
                .join(', ')}`,
            ]
          : []),
      ]
    );
  }

  const applicationId = packageName ?? model.applicationId;
  if (!applicationId) {
    return warn(
      'google_services',
      'google-services.json is present and matches this app',
      'wiring.google_services_unverified',
      [
        'google-services.json found, but the applicationId could not be resolved to compare against',
        `packages in file: ${services.packageNames.join(', ')}`,
      ]
    );
  }

  const label = 'google-services.json is present and matches this app';
  const files = model.googleServicesFiles ?? [services];
  const where = (file: GoogleServicesFile) =>
    path.relative(model.appModulePath, file.path);
  const lists = (file: GoogleServicesFile) =>
    file.packageNames.includes(applicationId);
  const listed = (file: GoogleServicesFile) =>
    `packages in ${where(file)}: ${file.packageNames.join(', ') || 'none'}`;

  // The build reads one file, and which one is Gradle's to say: a `src/debug/` file beats the
  // module-level one for the debug build, whatever the module-level one lists.
  const used = googleServicesFor(files, model.appModulePath, variantName);
  if (used.identified && used.file) {
    return lists(used.file)
      ? pass('google_services', label, [
          `${applicationId} is listed among ${used.file.packageNames.length} packages`,
          `in ${where(used.file)}, the file the ${variantName} build reads`,
        ])
      : mismatch(applicationId, label, [used.file], listed);
  }
  // A known variant with no file where Gradle looks: the build has none to read, whatever
  // other source sets hold.
  if (used.identified && used.searched) {
    return fail(
      'google_services',
      label,
      'wiring.google_services_missing',
      [
        `the ${variantName} build searches ${used.searched
          .map((folder) => folder || 'the module root')
          .join(', ')} under ${model.appModuleName}, and finds none`,
        ...(files.length > 0
          ? [`files elsewhere in the module: ${files.map(where).join(', ')}`]
          : []),
      ]
    );
  }

  // The variant is not known, so any of the files could be the one: all of them listing the
  // package is a pass and none is a failure, but files that disagree cannot be settled here.
  const agreeing = files.filter(lists);
  if (agreeing.length === files.length) {
    return pass('google_services', label, [
      `${applicationId} is listed in ${files.map(where).join(', ')}`,
    ]);
  }
  if (agreeing.length === 0) {
    return mismatch(applicationId, label, files, listed);
  }
  return warn('google_services', label, 'wiring.google_services_unverified', [
    `${applicationId} is listed in ${agreeing
      .map(where)
      .join(', ')}, and not in ${files
      .filter((file) => !lists(file))
      .map(where)
      .join(', ')}`,
    "which file the build reads depends on its variant, and the installed variant could not be told from the build's output",
    ...files.map(listed),
  ]);
}

function mismatch(
  applicationId: string,
  label: string,
  files: GoogleServicesFile[],
  listed: (file: GoogleServicesFile) => string
): Check {
  return fail(
    'google_services',
    label,
    'wiring.google_services_package_mismatch',
    [`applicationId: ${applicationId}`, ...files.map(listed)],
    `the app is ${applicationId}; google-services.json lists ${
      [...new Set(files.flatMap((file) => file.packageNames))].join(', ') ||
      'none'
    }`
  );
}

/**
 * POST_NOTIFICATIONS gates display, not delivery — the distinction matters, because a
 * developer who sees no notification concludes push is broken while every delivery is
 * being counted.
 */
export function notificationPermissionCheck(model: AndroidProjectModel): Check {
  const declared = /POST_NOTIFICATIONS/.test(model.manifest ?? '');
  // The build merges a library's manifest into the app's, so a wrapper's declaration is the
  // app's too.
  const declaredByWrapper =
    model.wrapper && /POST_NOTIFICATIONS/.test(model.wrapper.manifest ?? '');
  const targetSdk = Number(
    model.gradle.match(/targetSdk(?:Version)?\s*(?:=|\s)\s*(\d+)/)?.[1] ?? '0'
  );

  // The push module brings in Firebase Messaging as an `api` dependency, and its manifest
  // declares the permission, so the build merges it into every app that ships the module.
  const firebaseModule = shippedModules(model).find((name) =>
    FIREBASE_PUSH_MODULES.includes(name)
  );
  if (declared || declaredByWrapper || firebaseModule) {
    return pass('post_notifications', 'POST_NOTIFICATIONS is declared', [
      ...(declared
        ? []
        : declaredByWrapper && model.wrapper
        ? [
            `by ${model.wrapper.name}'s manifest, which the build merges into the app's`,
          ]
        : [
            `by Firebase Messaging's manifest, which ${firebaseModule} brings in and the build merges into the app's`,
          ]),
      targetSdk ? `targetSdk ${targetSdk}` : 'targetSdk unknown',
    ]);
  }
  // A wrapper this tool could not read may bring the push module, and Firebase with it.
  const wrapper = model.wrapper;
  if (targetSdk >= 33 && wrapper?.declared && !wrapper.directory) {
    return {
      ...skipped(
        'post_notifications',
        'POST_NOTIFICATIONS is declared',
        `${wrapper.name} is not installed, so whether its modules declare it could not be read`
      ),
      cause: 'wiring.wrapper_not_installed',
    };
  }
  // Installed, with Gradle files this tool cannot read: the same warning the module check
  // gives, so the run goes on.
  if (targetSdk >= 33 && wrapper?.directory && !wrapper.sdkModulesRead) {
    return warn(
      'post_notifications',
      'POST_NOTIFICATIONS is declared',
      'wiring.wrapper_build_unread',
      [
        `${wrapper.name}'s Gradle files declare the SDK in a way this tool doesn't read, so whether its modules declare it is unknown`,
      ]
    );
  }
  if (targetSdk >= 33) {
    return fail(
      'post_notifications',
      'POST_NOTIFICATIONS is declared',
      'wiring.post_notifications_undeclared',
      [`targetSdk ${targetSdk} requires it before a notification can be shown`]
    );
  }
  return warn(
    'post_notifications',
    'POST_NOTIFICATIONS is declared',
    'wiring.post_notifications_not_yet_required',
    [
      targetSdk
        ? `targetSdk ${targetSdk}, so it is not required yet — it will be on the next bump`
        : 'targetSdk could not be read from the build files',
    ]
  );
}

function messagingServiceCheck(model: AndroidProjectModel): Check | undefined {
  const service = model.customMessagingService;
  if (!service) return undefined;

  if (service.forwardsToSdk === true) {
    return pass(
      'fcm_service_forwards',
      'Custom FirebaseMessagingService forwards to the SDK',
      [service.className]
    );
  }
  return warn(
    'fcm_service_forwards',
    'Custom FirebaseMessagingService forwards to the SDK',
    'wiring.fcm_service_does_not_forward',
    [
      service.className,
      service.forwardsToSdk === undefined
        ? 'no source found for the class, so the forwarding could not be read'
        : 'no call into the SDK found in the class',
    ]
  );
}
