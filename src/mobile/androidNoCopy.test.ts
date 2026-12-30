/** The wallet's storage never goes to another Android phone: there it could not be opened (data_extraction_rules.xml). */
import { Glob } from 'bun';
import { expect, test } from 'bun:test';

const src = `${import.meta.dir}/../../android/app/src`;
const main = `${src}/main`;
const DOMAINS = ['root', 'file', 'database', 'sharedpref', 'external'];

test('nothing is copied, by cloud backup or from phone to phone', async () => {
  const manifest = await Bun.file(`${main}/AndroidManifest.xml`).text();
  expect(manifest).toContain('android:allowBackup="false"');
  expect(manifest).toContain('android:fullBackupContent="false"'); // Android 11 and older
  expect(manifest).toContain('android:dataExtractionRules="@xml/data_extraction_rules"');
  const rules = await Bun.file(`${main}/res/xml/data_extraction_rules.xml`).text();
  expect(rules).not.toContain('<include');
  for (const how of ['cloud-backup', 'device-transfer']) {
    const part = rules.split(`<${how}>`)[1].split(`</${how}>`)[0];
    for (const d of [...DOMAINS, ...DOMAINS.slice(0, 4).map((x) => `device_${x}`)])
      expect(part).toContain(`<exclude domain="${d}" path="." />`);
  }
});

test('no flavour or build type says otherwise', async () => {
  const others: string[] = [];
  for await (const f of new Glob('*/AndroidManifest.xml').scan(src)) if (!f.startsWith('main/')) others.push(f);
  expect(others).toContain('direct/AndroidManifest.xml');
  for (const f of others)
    expect([f, /allowBackup|fullBackupContent|dataExtractionRules/.test(await Bun.file(`${src}/${f}`).text())]).toEqual(
      [f, false],
    );
  // Nor has one a rules file of its own by the same name.
  const files: string[] = [];
  for await (const f of new Glob('*/res/xml*/data_extraction_rules.xml').scan(src)) files.push(f);
  expect(files).toEqual(['main/res/xml/data_extraction_rules.xml']);
});
