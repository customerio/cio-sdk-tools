const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const FCM = 'eBQrau0ATXWvShXAL7oAjK:APA91b' + 'x'.repeat(120);
const APNS = 'ab'.repeat(32);
const FID = 'fL3n0Wq7TdKm2xYpA9bZcE';
const androidPayload = `Tracking push message opened with payload: CustomerIOParsedPushPayload(extras=Bundle[{}], deepLink=null, cioDeliveryId=abc123, cioDeliveryToken=${FID}, title=Hi, body=there)`;
const iosDelivery = `delivery id abc123 device token ${FID}`;
const stateLine = (token) => `[Push] sdk.state || ev=sdk.state version=4.18.0 user=person%40example.com token=${token} key=a898c135`;

/** An `adb` whose logcat prints one SDK state line carrying the whole token, then idles. */
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-adb-redact-'));
fs.writeFileSync(
  path.join(dir, 'adb'),
  `#!/bin/sh
case "$*" in
  *logcat*)
    printf '11-24 10:00:01.000 D/[CIO]( 100): ${stateLine(FCM)}\\n'
    printf '11-24 10:00:01.500 D/[CIO]( 100): ${androidPayload}\\n'
    sleep 4
    exit 0 ;;
  *"shell date"*) printf '11-24_10:00:00.000\\n'; exit 0 ;;
esac
exit 0
`,
  { mode: 0o755 }
);
process.env.PATH = `${dir}:${process.env.PATH}`;

const { startAndroidCapture } = require('../../dist/verify/platform/android/logcat');
const { createLineSink } = require('../../dist/verify/platform/ios/logs');
const { redactTokens } = require('../../dist/verify/core/redact');

test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

test('a Firebase Installation ID registered as the token is cut by the label the SDK logs it under', () => {
  const FID = 'fL3n0Wq7TdKm2xYpA9bZcE';
  const lines = [
    `D/[CIO]( 100): Storing device token: ${FID}`,
    `D/[CIO]( 100): Registering device token: ${FID} for the profile`,
    `D/[CIO]( 100): TrackPushMetricEvent(deliveryId=abc, deviceToken=${FID}, event=opened)`,
    `D/[CIO]( 100): Data: {deviceToken=${FID}, title=x}`,
  ];
  for (const line of lines) {
    const out = redactTokens(line);
    assert.ok(!out.includes(FID.slice(13)), `kept more than 12 characters: ${out}`);
    assert.ok(out.includes(`${FID.slice(0, 12)}…`), out);
  }
  assert.strictEqual(redactTokens('Storing device token: none'), 'Storing device token: none');
  assert.strictEqual(redactTokens('device token: registered'), 'device token: registered');
});

test('a token in an SDK line is cut to its first 12 characters wherever it sits', () => {
  assert.match(redactTokens(stateLine(FCM)), new RegExp(`token=${FCM.slice(0, 12)}…( |$)`));
  assert.ok(!redactTokens(stateLine(FCM)).includes(FCM.slice(13)), 'no more of the token than that');
  assert.strictEqual(redactTokens(stateLine('none')), stateLine('none'), 'token=none is not a token');
  assert.strictEqual(redactTokens(`registered ${FCM} for the app`), `registered ${FCM.slice(0, 12)}… for the app`);
  assert.strictEqual(redactTokens(`Data: {CIO-Delivery-Token=${APNS}, title=x}`), `Data: {CIO-Delivery-Token=${APNS.slice(0, 12)}…, title=x}`);
  assert.ok(redactTokens(stateLine(FCM)).includes('user=person%40example.com'), 'other fields stay');
});

test('the Android evidence file keeps the SDK line without the whole token', async () => {
  const evidence = fs.mkdtempSync(path.join(os.tmpdir(), 'evidence-redact-'));
  try {
    const capture = await startAndroidCapture('SER', evidence);
    assert.ok(capture.available, capture.unavailableReason);
    await new Promise((resolve) => setTimeout(resolve, 600));
    // Matching still sees the raw line.
    assert.ok(capture.lines.some((line) => line.message.includes(FCM)), 'the line in memory is whole');
    await capture.stop();
    const file = fs.readFileSync(capture.evidencePath, 'utf8');
    assert.match(file, /sdk\.state/, file);
    assert.ok(!file.includes(FCM.slice(13)), 'the retained file holds the whole token');
    assert.ok(file.includes(`token=${FCM.slice(0, 12)}…`), file);
  } finally {
    fs.rmSync(evidence, { recursive: true, force: true });
  }
});

test('the iOS evidence file is cut the same way', async () => {
  const evidence = fs.mkdtempSync(path.join(os.tmpdir(), 'evidence-redact-ios-'));
  try {
    const file = path.join(evidence, 'ios.log');
    const sink = createLineSink(file);
    sink.add({ at: '10:00:01', process: 'App', message: `[CIO] ${stateLine(APNS)}` });
    await sink.end();
    const written = fs.readFileSync(file, 'utf8');
    assert.ok(!written.includes(APNS.slice(13)), 'the retained file holds the whole token');
    assert.ok(written.includes(`token=${APNS.slice(0, 12)}…`), written);
  } finally {
    fs.rmSync(evidence, { recursive: true, force: true });
  }
});

test('a Firebase Installation ID in the SDK payload dump or the delivery line is cut in the evidence files', async () => {
  const evidence = fs.mkdtempSync(path.join(os.tmpdir(), 'evidence-redact-fid-'));
  try {
    const capture = await startAndroidCapture('SER', evidence);
    assert.ok(capture.available, capture.unavailableReason);
    await new Promise((resolve) => setTimeout(resolve, 600));
    await capture.stop();
    const android = fs.readFileSync(capture.evidencePath, 'utf8');
    assert.match(android, /cioDeliveryId=abc123/, android);
    assert.ok(!android.includes(FID.slice(13)), `Android file holds the whole ID: ${android}`);
    assert.ok(android.includes(`cioDeliveryToken=${FID.slice(0, 12)}…, title=Hi`), android);

    const file = path.join(evidence, 'ios.log');
    const sink = createLineSink(file);
    sink.add({ at: '10:00:01', process: 'App', message: iosDelivery });
    await sink.end();
    const ios = fs.readFileSync(file, 'utf8');
    assert.ok(!ios.includes(FID.slice(13)), `iOS file holds the whole ID: ${ios}`);
    assert.ok(ios.includes(`delivery id abc123 device token ${FID.slice(0, 12)}…`), ios);
  } finally {
    fs.rmSync(evidence, { recursive: true, force: true });
  }
});

test('ordinary words after "device token" and other "...Token=" values stay readable', () => {
  assert.strictEqual(redactTokens('device token registered for the profile'), 'device token registered for the profile');
  assert.strictEqual(redactTokens('delivery id abc123 device token unavailable'), 'delivery id abc123 device token unavailable');
  assert.strictEqual(redactTokens('cioDeliveryToken=none, title=x'), 'cioDeliveryToken=none, title=x');
});
