const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { parseLogcat, sdkLine } = require('../../dist/verify/platform/android/logcat');
const {
  androidSdkVersion,
  buildVariants,
  gradleSdkVersion,
  loadAndroidProject,
  sdkModulesFrom,
  wrapperNativeVersion,
} = require('../../dist/verify/platform/android/project');

/** Lays out a project in a temporary folder: `{ 'relative/path': 'contents' }`. */
function project(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cio-verify-'));
  for (const [relative, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
    fs.writeFileSync(path.join(root, relative), text);
  }
  return root;
}

test("React Native's forwarded SDK lines are the SDK's own, read as the native SDK writes them", () => {
  const forwarded = parseLogcat(
    '10-17 18:02:11.420 D/ReactNativeJS( 4242): [CIO] [Push] Received new message with deliveryId: dgS_abc'
  );
  assert.deepStrictEqual(sdkLine(forwarded), {
    at: '10-17 18:02:11.420',
    process: 'ReactNativeJS',
    pid: '4242',
    message: '[Push] Received new message with deliveryId: dgS_abc',
  });

  const native = parseLogcat('10-17 18:02:11.420 D/[CIO]( 4242): [Push] Received new message with deliveryId: dgS_abc');
  assert.strictEqual(sdkLine(native), native);

  // The app's own JavaScript logging is not the SDK's.
  assert.strictEqual(sdkLine(parseLogcat('10-17 18:02:11.420 I/ReactNativeJS( 4242): Running "main"')), undefined);
});

test("WorkManager's lines about the SDK's workers are kept, and its other lines are not", () => {
  const worker = parseLogcat(
    '10-17 23:17:50.248 I/WM-WorkerWrapper( 7267): Worker result SUCCESS for Work [ id=d371dd2c, tags={ io.customer.messagingpush.processor.PushDeliveryMetricsWorker,cio-requests,cio-push-delivery } ]'
  );
  assert.strictEqual(sdkLine(worker), worker);
  const other = parseLogcat(
    '10-17 23:17:50.248 I/WM-WorkerWrapper( 7267): Worker result SUCCESS for Work [ id=1, tags={ com.example.SyncWorker } ]'
  );
  assert.strictEqual(sdkLine(other), undefined);
});

test('a module the build only compiles against is not shipped with the app', () => {
  // As cio-core.gradle declares it: shipped only when a Gradle property turns it on.
  const gradle = [
    'api "io.customer.android:messaging-push-fcm:$cioAndroidSDKVersion"',
    'if (project.cioLocationEnabled) {',
    '    api "io.customer.android:location:$cioAndroidSDKVersion"',
    '} else {',
    '    compileOnly "io.customer.android:location:$cioAndroidSDKVersion"',
    '}',
  ].join('\n');
  assert.deepStrictEqual(sdkModulesFrom(gradle), ['messaging-push-fcm']);
});

test("a React Native app's SDK modules and permission come from the package's own build", async () => {
  const root = project({
    'package.json': JSON.stringify({ dependencies: { 'react-native': '0.83.6', 'customerio-reactnative': '6.13.1' } }),
    'node_modules/customerio-reactnative/package.json': JSON.stringify({ version: '6.13.1' }),
    'node_modules/customerio-reactnative/android/build.gradle': "apply from: 'cio-core.gradle'",
    'node_modules/customerio-reactnative/android/cio-core.gradle': [
      'dependencies {',
      '    api "io.customer.android:datapipelines:$cioAndroidSDKVersion"',
      '    api "io.customer.android:messaging-push-fcm:$cioAndroidSDKVersion"',
      '        compileOnly "io.customer.android:geofence:$cioAndroidSDKVersion"',
      '}',
    ].join('\n'),
    'node_modules/customerio-reactnative/android/src/main/AndroidManifest.xml':
      '<manifest><uses-permission android:name="android.permission.POST_NOTIFICATIONS" /></manifest>',
    'android/settings.gradle': "include ':app'",
    'android/app/build.gradle': "apply plugin: 'com.android.application'\nandroid { namespace 'io.customer.sample' }",
    'android/app/src/main/AndroidManifest.xml': '<manifest><application android:name=".MainApplication" /></manifest>',
  });

  const model = await loadAndroidProject(path.join(root, 'android', 'app'));
  assert.deepStrictEqual(model.sdkModules, []);
  assert.strictEqual(model.wrapper.name, 'customerio-reactnative');
  assert.deepStrictEqual(model.wrapper.sdkModules.sort(), ['datapipelines', 'messaging-push-fcm']);
  assert.match(model.wrapper.manifest, /POST_NOTIFICATIONS/);
  assert.strictEqual(model.wrapper.version, '6.13.1');
});

test("Flutter's build is found in the project's own build folder", async () => {
  const root = project({
    'pubspec.yaml': 'name: sample\n',
    'android/settings.gradle': '',
    'android/app/build.gradle': "apply plugin: 'com.android.application'",
    'build/app/outputs/apk/debug/output-metadata.json': JSON.stringify({
      applicationId: 'io.customer.flutter.sample',
      variantName: 'debug',
    }),
  });
  const variants = await buildVariants(path.join(root, 'android', 'app'));
  assert.deepStrictEqual(
    variants.map((variant) => [variant.applicationId, variant.variantName]),
    [['io.customer.flutter.sample', 'debug']]
  );
});

test('two flavor dimensions nest the build metadata one level deeper', async () => {
  const root = project({
    'settings.gradle': '',
    'app/build.gradle': "apply plugin: 'com.android.application'",
    'app/build/outputs/apk/free/arm/debug/output-metadata.json': JSON.stringify({
      applicationId: 'io.customer.free.arm',
      variantName: 'freeArmDebug',
    }),
  });
  const variants = await buildVariants(path.join(root, 'app'));
  assert.deepStrictEqual(
    variants.map((variant) => [variant.applicationId, variant.variantName]),
    [['io.customer.free.arm', 'freeArmDebug']]
  );
});

test("the CDP store read is the one for the SDK's configured key, not a stale one", () => {
  const { analyticsStore } = require('../../dist/verify/platform/android/device');
  const listing = 'analytics-android-localsmoke_key.xml\nanalytics-android-5f660a.xml\nio.customer.sdk.app.xml\n';
  assert.strictEqual(analyticsStore(listing, '5f660a'), 'analytics-android-5f660a.xml');
  // With no configured key to go by, the only store there is.
  assert.strictEqual(analyticsStore('analytics-android-abc.xml\n'), 'analytics-android-abc.xml');
  assert.strictEqual(analyticsStore('io.customer.sdk.app.xml\n', 'abc'), undefined);
  // A configured key that has no store of its own does not borrow another key's.
  assert.strictEqual(analyticsStore('analytics-android-OLDKEY.xml\n', 'NEWKEY'), undefined);
});

test('the native SDK version is read written out, from a variable, or from a version catalog', () => {
  assert.strictEqual(gradleSdkVersion('implementation "io.customer.android:messaging-push-fcm:4.23.2"'), '4.23.2');
  assert.strictEqual(
    gradleSdkVersion('def cio = "4.9.0"\nimplementation "io.customer.android:datapipelines:${cio}"'),
    '4.9.0'
  );
  assert.strictEqual(
    gradleSdkVersion(
      '[versions]\ncustomerio-sdk = "4.10.1"\n[libraries]\ncio-push = { module = "io.customer.android:messaging-push-fcm", version.ref = "customerio-sdk" }'
    ),
    '4.10.1'
  );
  assert.strictEqual(gradleSdkVersion('implementation project(":messagingpush")'), undefined);
});

test("a wrapper's native version is the package's pin, unless the app overrides it", async () => {
  assert.strictEqual(wrapperNativeVersion('customerio.reactnative.cioSDKVersionAndroid=4.23.2'), '4.23.2');
  assert.strictEqual(
    wrapperNativeVersion('def cioVersion = rootProject.findProperty("cioVersion") ?: "4.23.2"'),
    '4.23.2'
  );

  const files = {
    'package.json': JSON.stringify({ dependencies: { 'react-native': '0.83.6', 'customerio-reactnative': '6.13.1' } }),
    'node_modules/customerio-reactnative/package.json': JSON.stringify({ version: '6.13.1' }),
    'node_modules/customerio-reactnative/android/cio-core.gradle':
      'dependencies {\n    api "io.customer.android:messaging-push-fcm:$cioAndroidSDKVersion"\n}',
    'node_modules/customerio-reactnative/android/gradle.properties': 'customerio.reactnative.cioSDKVersionAndroid=4.23.2',
    'android/settings.gradle': "include ':app'",
    'android/app/build.gradle': "apply plugin: 'com.android.application'",
  };
  const pinned = await loadAndroidProject(path.join(project(files), 'android', 'app'));
  assert.strictEqual(pinned.wrapper.sdkModulesRead, true);
  assert.deepStrictEqual(await androidSdkVersion(pinned), {
    version: '4.23.2',
    source: "customerio-reactnative's Gradle files",
  });

  const overridden = await loadAndroidProject(
    path.join(project({ ...files, 'android/gradle.properties': 'customerio.reactnative.cioSDKVersionAndroid=4.24.0' }), 'android', 'app')
  );
  assert.strictEqual((await androidSdkVersion(overridden)).version, '4.24.0');
});

test("a wrapper whose Gradle files never name the SDK is unread, not empty", async () => {
  const root = project({
    'package.json': JSON.stringify({ dependencies: { 'react-native': '0.83.6', 'customerio-reactnative': '7.0.0' } }),
    'node_modules/customerio-reactnative/package.json': JSON.stringify({ version: '7.0.0' }),
    'node_modules/customerio-reactnative/android/build.gradle': 'dependencies { api(libs.cio.push) }',
    'android/settings.gradle': "include ':app'",
    'android/app/build.gradle': "apply plugin: 'com.android.application'",
  });
  const model = await loadAndroidProject(path.join(root, 'android', 'app'));
  assert.deepStrictEqual(model.wrapper.sdkModules, []);
  assert.strictEqual(model.wrapper.sdkModulesRead, false);
});

test("an app's own :core module is not the SDK", () => {
  assert.deepStrictEqual(sdkModulesFrom('implementation project(":core")'), []);
  assert.deepStrictEqual(sdkModulesFrom('implementation(project(":messagingpush"))'), ['messagingpush']);
});

test('a module opened as "." still finds the Gradle root above it and the scripts it applies', async () => {
  const root = project({
    'settings.gradle': "include ':app'",
    'shared/sdk.gradle': 'dependencies { implementation "io.customer.android:messaging-push-fcm:4.5.0" }',
    'app/build.gradle':
      "apply plugin: 'com.android.application'\napply from: \"${rootDir}/shared/sdk.gradle\"",
  });
  const before = process.cwd();
  process.chdir(path.join(root, 'app'));
  try {
    const model = await loadAndroidProject('.');
    assert.ok(model, 'no project found');
    assert.strictEqual(model.projectPath, fs.realpathSync(root));
    assert.ok(model.sdkModules.includes('messaging-push-fcm'), `modules: ${model.sdkModules}`);
  } finally {
    process.chdir(before);
  }
});

test('test and androidTest sources are not read as the app', async () => {
  const root = project({
    'settings.gradle': "include ':app'",
    'app/build.gradle': "apply plugin: 'com.android.application'",
    'app/src/main/java/com/example/MainActivity.kt': 'class MainActivity : AppCompatActivity()',
    'app/src/androidTest/java/com/example/TestActivity.kt':
      'class TestActivity : Activity() { fun setUp() { CustomerIO.initialize(this) } }',
    'app/src/test/java/com/example/UnitTest.kt': 'class UnitTest { val x = CustomerIOBuilder(app, "k") }',
  });
  const model = await loadAndroidProject(path.join(root, 'app'));
  assert.deepStrictEqual(
    model.sources.map((source) => source.path).sort(),
    [path.join('src', 'main', 'java', 'com', 'example', 'MainActivity.kt')]
  );
});

test('an SDK version pinned unquoted in gradle.properties is read', () => {
  assert.strictEqual(
    gradleSdkVersion('cioVersion=4.5.0\nimplementation "io.customer.android:messaging-push-fcm:${cioVersion}"'),
    '4.5.0'
  );
  assert.strictEqual(
    gradleSdkVersion('cioVersion = 4.6.1\nimplementation "io.customer.android:datapipelines:$cioVersion"'),
    '4.6.1'
  );
});

test('instrumentation test APKs are not offered as build variants', async () => {
  const root = project({
    'settings.gradle': '',
    'app/build.gradle': "apply plugin: 'com.android.application'",
    'app/build/outputs/apk/debug/output-metadata.json': JSON.stringify({
      applicationId: 'io.customer.app',
      variantName: 'debug',
    }),
    'app/build/outputs/apk/androidTest/debug/output-metadata.json': JSON.stringify({
      applicationId: 'io.customer.app.test',
      variantName: 'debugAndroidTest',
    }),
  });
  const variants = await buildVariants(path.join(root, 'app'));
  assert.deepStrictEqual(variants.map((variant) => variant.applicationId), ['io.customer.app']);
});

test("a Kotlin DSL apply(from = …) script is folded in like Groovy's apply from:", async () => {
  const root = project({
    'settings.gradle.kts': 'include(":app")',
    'shared/sdk.gradle': 'dependencies { implementation "io.customer.android:messaging-push-fcm:4.5.0" }',
    'app/build.gradle.kts': 'plugins { id("com.android.application") }\napply(from = "$rootDir/shared/sdk.gradle")',
  });
  const model = await loadAndroidProject(path.join(root, 'app'));
  assert.ok(model.sdkModules.includes('messaging-push-fcm'), `modules: ${model.sdkModules}`);
});

test('a commented-out pin above the live one is not read as the SDK version', () => {
  assert.strictEqual(
    gradleSdkVersion('#cioVersion=4.0.0\ncioVersion=4.6.0\nimplementation "io.customer.android:datapipelines:${cioVersion}"'),
    '4.6.0'
  );
  assert.strictEqual(
    gradleSdkVersion('// def cio = "4.0.0"\ndef cio = "4.9.0"\nimplementation "io.customer.android:datapipelines:${cio}"'),
    '4.9.0'
  );
  assert.strictEqual(
    gradleSdkVersion('ext {\n    cio = "4.7.0"\n}\nimplementation "io.customer.android:datapipelines:$cio"'),
    '4.7.0'
  );
});

test('a pin set on a qualified extra property is read', () => {
  assert.strictEqual(
    gradleSdkVersion('rootProject.ext.cioVersion = "4.8.0"\nimplementation "io.customer.android:datapipelines:${cioVersion}"'),
    '4.8.0'
  );
  assert.strictEqual(
    gradleSdkVersion("project.ext.cioVersion = '4.8.1'\nimplementation \"io.customer.android:datapipelines:$cioVersion\""),
    '4.8.1'
  );
  // Still not from a comment.
  assert.strictEqual(
    gradleSdkVersion('// rootProject.ext.cioVersion = "4.0.0"\nimplementation "io.customer.android:datapipelines:${cioVersion}"'),
    undefined
  );
});

test('SDK modules pulled in through a version catalog are read, and only when the build uses them', async () => {
  const root = project({
    'settings.gradle.kts': 'include(":app")',
    'gradle/libs.versions.toml': [
      '[versions]',
      'cio = "4.6.0"',
      '[libraries]',
      'customerio-push = { module = "io.customer.android:messaging-push-fcm", version.ref = "cio" }',
      'customerio-inapp = { group = "io.customer.android", name = "messaging-in-app", version.ref = "cio" }',
      'customerio-location = { module = "io.customer.android:location", version.ref = "cio" }',
    ].join('\n'),
    'app/build.gradle.kts': [
      'plugins { id("com.android.application") }',
      'dependencies {',
      '    implementation(libs.customerio.push)',
      '    implementation(libs.customerio.inapp)',
      '}',
    ].join('\n'),
  });
  const model = await loadAndroidProject(path.join(root, 'app'));
  assert.deepStrictEqual(model.sdkModules.sort(), ['messaging-in-app', 'messaging-push-fcm']);
});

test("Kotlin's block form apply { from(…) } is folded in, as the SDK's kotlin_compose sample writes it", async () => {
  const root = project({
    'settings.gradle.kts': 'include(":samples:kotlin_compose")',
    'samples/sample-app.gradle': 'dependencies { implementation "io.customer.android:messaging-push-fcm:4.5.0" }',
    'samples/kotlin_compose/build.gradle.kts': [
      'plugins { id("com.android.application") }',
      'apply {',
      '    ext.set("appConfigKeyPrefix", "kotlinCompose_")',
      '    from("$rootDir/samples/sample-app.gradle")',
      '}',
    ].join('\n'),
  });
  const model = await loadAndroidProject(path.join(root, 'samples', 'kotlin_compose'));
  assert.ok(model.sdkModules.includes('messaging-push-fcm'), `modules: ${model.sdkModules}`);
});

test('--android-module picks its module even when the path handed in is another app module', async () => {
  const root = project({
    'settings.gradle': "include ':samples:java_layout', ':samples:kotlin_compose'",
    'samples/java_layout/build.gradle': "apply plugin: 'com.android.application'",
    'samples/kotlin_compose/build.gradle.kts': 'plugins { id("com.android.application") }',
  });
  const model = await loadAndroidProject(path.join(root, 'samples', 'java_layout'), 'kotlin_compose');
  assert.strictEqual(model?.appModuleName, 'kotlin_compose');
  const here = await loadAndroidProject(path.join(root, 'samples', 'java_layout'));
  assert.strictEqual(here?.appModuleName, 'java_layout');
});

test('with no Application class, an init in an Activity is not at launch', async () => {
  const { resolveInitAtLaunch } = require('../../dist/verify/platform/android/project');
  const root = project({
    'settings.gradle': "include ':app'",
    'app/build.gradle': "apply plugin: 'com.android.application'",
    'app/src/main/AndroidManifest.xml': '<manifest><application><activity android:name=".MainActivity"/></application></manifest>',
    'app/src/main/java/com/example/MainActivity.kt': [
      'class MainActivity : AppCompatActivity() {',
      '    override fun onCreate(state: Bundle?) {',
      '        CustomerIO.initialize(this)',
      '    }',
      '}',
    ].join('\n'),
  });
  const model = await loadAndroidProject(path.join(root, 'app'));
  assert.strictEqual(model.initSites.length, 1, JSON.stringify(model.initSites));
  assert.strictEqual(resolveInitAtLaunch(model).verdict, false);
});

test("a self-closing service is not credited with the next service's messaging filter", async () => {
  const root = project({
    'settings.gradle': "include ':app'",
    'app/build.gradle': "apply plugin: 'com.android.application'",
    'app/src/main/AndroidManifest.xml': [
      '<manifest><application>',
      '<service android:name=".SyncService" android:exported="false"/>',
      '<service android:name=".PushService" android:exported="false">',
      '  <intent-filter><action android:name="com.google.firebase.MESSAGING_EVENT"/></intent-filter>',
      '</service>',
      '</application></manifest>',
    ].join('\n'),
    'app/src/main/java/com/example/PushService.kt':
      'class PushService : CustomerIOFirebaseMessagingService()',
  });
  const model = await loadAndroidProject(path.join(root, 'app'));
  assert.strictEqual(model.customMessagingService?.className, '.PushService');
  assert.strictEqual(model.customMessagingService?.forwardsToSdk, true);
});

test('an Application that only mentions the Activity does not make its init a launch init', async () => {
  const { resolveInitAtLaunch } = require('../../dist/verify/platform/android/project');
  const activity = [
    'class MainActivity : AppCompatActivity() {',
    '    override fun onCreate(state: Bundle?) {',
    '        CustomerIO.initialize(this)',
    '    }',
    '}',
  ].join('\n');
  const manifest = '<manifest><application android:name=".App"><activity android:name=".MainActivity"/></application></manifest>';
  const app = [
    'class App : Application() {',
    '    override fun onActivityCreated(activity: Activity) {',
    '        if (activity is MainActivity) { /* a screen-specific tweak */ }',
    '    }',
    '}',
  ].join('\n');
  // The Application names MainActivity, and the only init is in MainActivity.onCreate.
  const apart = await loadAndroidProject(
    path.join(
      project({
        'settings.gradle': "include ':app'",
        'app/build.gradle': "apply plugin: 'com.android.application'",
        'app/src/main/AndroidManifest.xml': manifest,
        'app/src/main/java/com/example/App.kt': app,
        'app/src/main/java/com/example/MainActivity.kt': activity,
      }),
      'app'
    )
  );
  assert.strictEqual(resolveInitAtLaunch(apart).verdict, false, 'reached only through a mention');
  // The same two classes in one file: the init is still the Activity's.
  const together = await loadAndroidProject(
    path.join(
      project({
        'settings.gradle': "include ':app'",
        'app/build.gradle': "apply plugin: 'com.android.application'",
        'app/src/main/AndroidManifest.xml': manifest,
        'app/src/main/java/com/example/App.kt': `${app}\n${activity}`,
      }),
      'app'
    )
  );
  assert.strictEqual(resolveInitAtLaunch(together).verdict, false, 'one file holding both classes');
  // A helper the Application calls still counts, and an init in the Application itself too.
  const helped = await loadAndroidProject(
    path.join(
      project({
        'settings.gradle': "include ':app'",
        'app/build.gradle': "apply plugin: 'com.android.application'",
        'app/src/main/AndroidManifest.xml': manifest,
        'app/src/main/java/com/example/App.kt': 'class App : Application() { fun onCreate() { Push.setup() } }',
        'app/src/main/java/com/example/Push.kt': 'class Push { fun setup() { CustomerIO.initialize(app) } }',
        'app/src/main/java/com/example/MainActivity.kt': 'class MainActivity : AppCompatActivity()',
      }),
      'app'
    )
  );
  assert.strictEqual(resolveInitAtLaunch(helped).verdict, true);
});

test('a Compose ComponentActivity or a FragmentActivity init is not at launch either', async () => {
  const { resolveInitAtLaunch } = require('../../dist/verify/platform/android/project');
  for (const base of ['ComponentActivity()', 'FragmentActivity()', 'androidx.activity.ComponentActivity()']) {
    const root = project({
      'settings.gradle': "include ':app'",
      'app/build.gradle': "apply plugin: 'com.android.application'",
      'app/src/main/AndroidManifest.xml': '<manifest><application><activity android:name=".MainActivity"/></application></manifest>',
      'app/src/main/java/com/example/MainActivity.kt': [
        `class MainActivity : ${base} {`,
        '    override fun onCreate(state: Bundle?) {',
        '        CustomerIO.initialize(this)',
        '    }',
        '}',
      ].join('\n'),
    });
    const model = await loadAndroidProject(path.join(root, 'app'));
    assert.strictEqual(resolveInitAtLaunch(model).verdict, false, base);
  }
});
