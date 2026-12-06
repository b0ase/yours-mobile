#!/usr/bin/env node
/**
 * App Store Connect from the command line (owner, 18 Oct 2026: xcodebuild's own upload kept failing with
 * "Failed to Use Accounts" although Xcode was signed in).
 *
 * Key: an App Store Connect API key (App Manager) at ~/.appstoreconnect/private_keys/AuthKey_<keyId>.p8, with
 * ~/.appstoreconnect/config.json = { "keyId", "issuerId" }. Neither lives in this repo. The key file is only read
 * to sign a 20-minute token, never printed.
 *
 *   node scripts/asc.mjs auth                         check the key works
 *   node scripts/asc.mjs upload <archive.xcarchive>   export + upload with the key
 *   node scripts/asc.mjs builds [version]             recent builds and their processing state
 *   node scripts/asc.mjs submit <version> <build> [--notes "What's new"]
 *                                                     add the version, attach the build, submit for review;
 *                                                     after a rejection, resubmit the same review submission
 *   node scripts/asc.mjs review-status <version>      read-only: version state, review submissions + items,
 *                                                     App Review detail and attachments
 *   node scripts/asc.mjs review-notes <version> <notes-file>
 *                                                     set the App Review notes (max 4,000 bytes)
 *   node scripts/asc.mjs review-attach <version> <file> [--replace]
 *                                                     upload an App Review attachment (--replace deletes
 *                                                     existing ones with the same file name first)
 *
 * API shapes (checked 4 Dec 2026), https://developer.apple.com/documentation/appstoreconnectapi :
 *   app-store-review-details      GET /v1/appStoreVersions/{id}/appStoreReviewDetail,
 *                                 POST /v1/appStoreReviewDetails, PATCH /v1/appStoreReviewDetails/{id}
 *   app-store-review-attachments  POST /v1/appStoreReviewAttachments {fileName, fileSize} → uploadOperations
 *                                 [{method, url, offset, length, requestHeaders: [{name, value}]}];
 *                                 PATCH /v1/appStoreReviewAttachments/{id} {uploaded, sourceFileChecksum};
 *                                 GET (assetDeliveryState.state) and DELETE /v1/appStoreReviewAttachments/{id};
 *                                 GET /v1/appStoreReviewDetails/{id}/appStoreReviewAttachments
 *   review-submissions            GET /v1/apps/{id}/reviewSubmissions, PATCH /v1/reviewSubmissions/{id}
 *                                 {submitted: true}; GET /v1/reviewSubmissions/{id}/items?include=appStoreVersion
 */
import { createHash, createSign } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, join } from 'node:path';

const BUNDLE_ID = process.env.ASC_BUNDLE_ID || 'com.bitcoincorp.bwallet';
const TEAM_ID = 'ZQ4NX9NJ89';
const API = 'https://api.appstoreconnect.apple.com';
const DIR = join(homedir(), '.appstoreconnect');
const { keyId, issuerId } = JSON.parse(readFileSync(join(DIR, 'config.json'), 'utf8'));
const KEY_PATH = join(DIR, 'private_keys', `AuthKey_${keyId}.p8`);

const b64url = (b) => Buffer.from(b).toString('base64url');

function token() {
  const now = Math.floor(Date.now() / 1000);
  const head = b64url(JSON.stringify({ alg: 'ES256', kid: keyId, typ: 'JWT' }));
  const body = b64url(JSON.stringify({ iss: issuerId, iat: now, exp: now + 1200, aud: 'appstoreconnect-v1' }));
  const sig = createSign('SHA256')
    .update(`${head}.${body}`)
    .sign({ key: readFileSync(KEY_PATH, 'utf8'), dsaEncoding: 'ieee-p1363' });
  return `${head}.${body}.${b64url(sig)}`;
}

async function api(method, path, data, { allow404 = false } = {}) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { authorization: `Bearer ${token()}`, 'content-type': 'application/json' },
    body: data ? JSON.stringify({ data }) : undefined,
  });
  const text = await res.text();
  const json = text ? JSON.parse(text) : {};
  if (allow404 && res.status === 404) return { data: null };
  if (!res.ok) {
    const why =
      (json.errors ?? [])
        .map((e) => {
          // Apple lists what is missing (screenshots, privacy, age rating…) under meta.associatedErrors.
          const more = Object.values(e.meta?.associatedErrors ?? {})
            .flat()
            .map((a) => `\n    - ${a.detail ?? a.title}`)
            .join('');
          return `${e.title}: ${e.detail}${more}`;
        })
        .join('; ') || text;
    throw new Error(`${method} ${path} → ${res.status} ${why}`);
  }
  return json;
}

async function appId() {
  // filter[bundleId] also returns com.bitcoincorp.bwallet.private, in no fixed order: match exactly.
  const r = await api('GET', `/v1/apps?filter[bundleId]=${BUNDLE_ID}`);
  const app = r.data?.find((a) => a.attributes?.bundleId === BUNDLE_ID);
  if (!app) throw new Error(`No app with bundle id ${BUNDLE_ID}`);
  return app.id;
}

async function builds(version) {
  const app = await appId();
  const q = version ? `&filter[preReleaseVersion.version]=${version}` : '';
  const r = await api('GET', `/v1/builds?filter[app]=${app}${q}&sort=-uploadedDate&limit=10&include=preReleaseVersion`);
  const ver = Object.fromEntries((r.included ?? []).map((i) => [i.id, i.attributes.version]));
  return r.data.map((b) => ({
    id: b.id,
    version: ver[b.relationships?.preReleaseVersion?.data?.id] ?? '?',
    build: b.attributes.version,
    state: b.attributes.processingState,
    uploaded: b.attributes.uploadedDate,
  }));
}

function upload(archive) {
  const out = mkdtempSync(join(tmpdir(), 'asc-export-'));
  const plist = join(out, 'ExportOptions.plist');
  writeFileSync(
    plist,
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>method</key><string>app-store-connect</string><key>destination</key><string>upload</string><key>teamID</key><string>${TEAM_ID}</string></dict></plist>
`,
  );
  execFileSync(
    'xcodebuild',
    [
      '-exportArchive',
      '-archivePath',
      archive,
      '-exportOptionsPlist',
      plist,
      '-exportPath',
      join(out, 'export'),
      '-allowProvisioningUpdates',
      '-authenticationKeyPath',
      KEY_PATH,
      '-authenticationKeyID',
      keyId,
      '-authenticationKeyIssuerID',
      issuerId,
    ],
    { stdio: 'inherit' },
  );
}

async function submit(version, buildNumber, notes) {
  const app = await appId();
  const build = (await builds(version)).find((b) => b.build === String(buildNumber));
  if (!build) throw new Error(`Build ${version} (${buildNumber}) not found yet. Apple may still be processing it.`);
  if (build.state !== 'VALID') throw new Error(`Build ${version} (${buildNumber}) is ${build.state}, not VALID yet.`);

  // The version: reuse one that is still editable, else add it.
  const vs = await api('GET', `/v1/apps/${app}/appStoreVersions?filter[platform]=IOS&filter[versionString]=${version}`);
  let v = vs.data[0];
  // Apple allows one unreleased version at a time: an open draft (e.g. the first-ever 1.0) is renamed instead.
  const EDITABLE = ['PREPARE_FOR_SUBMISSION', 'DEVELOPER_REJECTED', 'REJECTED', 'METADATA_REJECTED'];
  if (!v) {
    const all = await api('GET', `/v1/apps/${app}/appStoreVersions?filter[platform]=IOS&limit=10`);
    const draft = all.data.find((d) => EDITABLE.includes(d.attributes.appStoreState));
    if (draft) {
      v = (
        await api('PATCH', `/v1/appStoreVersions/${draft.id}`, {
          type: 'appStoreVersions',
          id: draft.id,
          attributes: { versionString: version },
        })
      ).data;
      console.log(`✓ open version ${draft.attributes.versionString} renamed to ${version}`);
    }
  }
  if (!v) {
    v = (
      await api('POST', '/v1/appStoreVersions', {
        type: 'appStoreVersions',
        attributes: { platform: 'IOS', versionString: version },
        relationships: { app: { data: { type: 'apps', id: app } } },
      })
    ).data;
    console.log(`✓ added version ${version}`);
  }
  const current = (await api('GET', `/v1/appStoreVersions/${v.id}/build`, undefined, { allow404: true })).data;
  if (current?.id === build.id) console.log(`· build ${buildNumber} already attached`);
  else {
    await api('PATCH', `/v1/appStoreVersions/${v.id}/relationships/build`, { type: 'builds', id: build.id });
    console.log(
      `✓ build ${buildNumber} attached${current ? ` (was ${current.attributes?.version ?? current.id})` : ''}`,
    );
  }

  if (notes) {
    const locs = await api('GET', `/v1/appStoreVersions/${v.id}/appStoreVersionLocalizations`);
    try {
      for (const l of locs.data)
        await api('PATCH', `/v1/appStoreVersionLocalizations/${l.id}`, {
          type: 'appStoreVersionLocalizations',
          id: l.id,
          attributes: { whatsNew: notes },
        });
      console.log(`✓ What's New set (${locs.data.length} language${locs.data.length === 1 ? '' : 's'})`);
    } catch (e) {
      // The first release on the App Store has no What's New.
      if (!/whatsNew/.test(e.message)) throw e;
      console.log("· What's New skipped: not allowed on a first release");
    }
  }

  // After a rejection the version stays inside its review submission, which sits in UNRESOLVED_ISSUES. Apple
  // won't add the version to a new submission then; "Resubmit to App Review" is PATCH submitted:true on the
  // same one (review-submissions docs). The rejected item must first be marked resolved, or Apple answers 409
  // "Version is not ready to be submitted yet" with no other hint (6 Dec 2026, 5.2.67).
  const unresolved = (await submissionsWithItems(app, 'UNRESOLVED_ISSUES')).find((s) =>
    s.items.some((i) => i.versionId === v.id),
  );
  if (unresolved) {
    console.log(`· version ${version} is in review submission ${unresolved.id} (UNRESOLVED_ISSUES): resubmitting it`);
    for (const item of unresolved.items.filter((i) => i.state === 'REJECTED')) {
      await api('PATCH', `/v1/reviewSubmissionItems/${item.id}`, {
        type: 'reviewSubmissionItems',
        id: item.id,
        attributes: { resolved: true },
      });
      console.log(`✓ rejected item for ${item.version} marked resolved`);
    }
    await api('PATCH', `/v1/reviewSubmissions/${unresolved.id}`, {
      type: 'reviewSubmissions',
      id: unresolved.id,
      attributes: { submitted: true },
    });
    console.log(`✓ ${version} (${buildNumber}) resubmitted for review`);
    return;
  }

  // Reuse an open draft: a failed attempt used to leave an empty one behind each time, and Apple caps open
  // submissions at 5 (22 Oct 2026). Only create a new one when none is open.
  const open = (
    await api('GET', `/v1/apps/${app}/reviewSubmissions?filter[state]=READY_FOR_REVIEW&filter[platform]=IOS`)
  ).data;
  const sub =
    open[0] ??
    (
      await api('POST', '/v1/reviewSubmissions', {
        type: 'reviewSubmissions',
        attributes: { platform: 'IOS' },
        relationships: { app: { data: { type: 'apps', id: app } } },
      })
    ).data;
  if (open[0]) console.log(`· reusing open draft ${sub.id}`);
  await api('POST', '/v1/reviewSubmissionItems', {
    type: 'reviewSubmissionItems',
    relationships: {
      reviewSubmission: { data: { type: 'reviewSubmissions', id: sub.id } },
      appStoreVersion: { data: { type: 'appStoreVersions', id: v.id } },
    },
  });
  await api('PATCH', `/v1/reviewSubmissions/${sub.id}`, {
    type: 'reviewSubmissions',
    id: sub.id,
    attributes: { submitted: true },
  });
  console.log(`✓ ${version} (${buildNumber}) submitted for review`);
}

async function versionFor(app, version) {
  const vs = await api('GET', `/v1/apps/${app}/appStoreVersions?filter[platform]=IOS&filter[versionString]=${version}`);
  const v = vs.data[0];
  if (!v) throw new Error(`No iOS App Store version ${version}`);
  return v;
}

// Review submissions for the app (optionally one state), each with its items and the App Store version they hold.
async function submissionsWithItems(app, state) {
  const q = state ? `&filter[state]=${state}` : '';
  const subs = (await api('GET', `/v1/apps/${app}/reviewSubmissions?filter[platform]=IOS${q}&limit=50`)).data;
  const out = [];
  for (const s of subs) {
    const r = await api('GET', `/v1/reviewSubmissions/${s.id}/items?include=appStoreVersion&limit=50`);
    const vers = Object.fromEntries((r.included ?? []).map((i) => [i.id, i.attributes?.versionString]));
    out.push({
      id: s.id,
      state: s.attributes.state,
      submitted: s.attributes.submittedDate ?? null,
      items: r.data.map((i) => {
        const versionId = i.relationships?.appStoreVersion?.data?.id ?? null;
        return {
          id: i.id,
          state: i.attributes?.state,
          versionId,
          version: versionId ? (vers[versionId] ?? '?') : null,
        };
      }),
    });
  }
  return out;
}

// The App Review detail of a version, or null when it has none yet (Apple may answer 404 or data:null).
async function reviewDetail(versionId) {
  return (await api('GET', `/v1/appStoreVersions/${versionId}/appStoreReviewDetail`, undefined, { allow404: true }))
    .data;
}

async function reviewAttachments(detailId) {
  return (await api('GET', `/v1/appStoreReviewDetails/${detailId}/appStoreReviewAttachments?limit=50`)).data;
}

const md5hex = (buf) => createHash('md5').update(buf).digest('hex');

// Turn Apple's uploadOperations into the requests to send: each op's byte range of the file, its own headers,
// no bearer token (the URLs are pre-signed). Refuses ops that fall outside the file or leave bytes uncovered.
function uploadPlan(buf, ops) {
  if (!ops?.length) throw new Error('Apple returned no uploadOperations');
  const plan = ops.map((op) => {
    if (op.offset < 0 || op.length <= 0 || op.offset + op.length > buf.length)
      throw new Error(`upload operation ${op.offset}+${op.length} is outside the ${buf.length}-byte file`);
    return {
      method: op.method || 'PUT',
      url: op.url,
      headers: Object.fromEntries((op.requestHeaders ?? []).map((h) => [h.name, h.value])),
      body: buf.subarray(op.offset, op.offset + op.length),
    };
  });
  const covered = ops.reduce((n, op) => n + op.length, 0);
  if (covered !== buf.length) throw new Error(`upload operations cover ${covered} of ${buf.length} bytes`);
  return plan;
}

const NOTES_MAX_BYTES = 4000;

async function reviewStatus(version) {
  const app = await appId();
  const v = await versionFor(app, version);
  const a = v.attributes;
  console.log(
    `version ${a.versionString} · id ${v.id} · appStoreState ${a.appStoreState}${a.appVersionState ? ` · appVersionState ${a.appVersionState}` : ''}`,
  );

  const subs = await submissionsWithItems(app);
  console.log(`\nreview submissions (${subs.length}):`);
  for (const s of subs) {
    console.log(`  ${s.id} · ${s.state}${s.submitted ? ` · submitted ${s.submitted}` : ''}`);
    for (const i of s.items)
      console.log(
        `    item ${i.id} · ${i.state}${i.version ? ` · version ${i.version}${i.versionId === v.id ? ' (this one)' : ''}` : ''}`,
      );
    if (!s.items.length) console.log('    (no items)');
  }

  const d = await reviewDetail(v.id);
  if (!d) {
    console.log('\nApp Review detail: none yet (review-notes creates one)');
    return;
  }
  const notes = d.attributes.notes ?? '';
  console.log(
    `\nApp Review detail ${d.id} · notes ${Buffer.byteLength(notes)} bytes · demoAccountRequired ${d.attributes.demoAccountRequired}`,
  );
  const atts = await reviewAttachments(d.id);
  console.log(`attachments (${atts.length}):`);
  for (const t of atts)
    console.log(
      `  ${t.id} · ${t.attributes.fileName} · ${t.attributes.fileSize} bytes · ${t.attributes.assetDeliveryState?.state ?? '?'}`,
    );
}

async function reviewNotes(version, file) {
  const notes = readFileSync(file, 'utf8').trimEnd();
  const bytes = Buffer.byteLength(notes);
  if (bytes > NOTES_MAX_BYTES) throw new Error(`${file} is ${bytes} bytes; App Review notes allow ${NOTES_MAX_BYTES}`);
  const app = await appId();
  const v = await versionFor(app, version);
  const attributes = { notes, demoAccountRequired: false };
  const d = await reviewDetail(v.id);
  const r = d
    ? await api('PATCH', `/v1/appStoreReviewDetails/${d.id}`, { type: 'appStoreReviewDetails', id: d.id, attributes })
    : await api('POST', '/v1/appStoreReviewDetails', {
        type: 'appStoreReviewDetails',
        attributes,
        relationships: { appStoreVersion: { data: { type: 'appStoreVersions', id: v.id } } },
      });
  console.log(
    `✓ App Review notes ${d ? 'updated' : 'created'} on ${version} · detail ${r.data.id} · ${Buffer.byteLength(r.data.attributes.notes ?? '')} bytes · demoAccountRequired ${r.data.attributes.demoAccountRequired}`,
  );
}

async function reviewAttach(version, file, replace) {
  const buf = readFileSync(file);
  const fileName = basename(file);
  const app = await appId();
  const v = await versionFor(app, version);
  const d = await reviewDetail(v.id);
  if (!d) throw new Error(`${version} has no App Review detail yet: run review-notes first`);

  if (replace)
    for (const t of await reviewAttachments(d.id))
      if (t.attributes.fileName === fileName) {
        await api('DELETE', `/v1/appStoreReviewAttachments/${t.id}`);
        console.log(`✓ deleted old attachment ${t.id} (${fileName})`);
      }

  const created = (
    await api('POST', '/v1/appStoreReviewAttachments', {
      type: 'appStoreReviewAttachments',
      attributes: { fileName, fileSize: buf.length },
      relationships: { appStoreReviewDetail: { data: { type: 'appStoreReviewDetails', id: d.id } } },
    })
  ).data;
  console.log(`✓ reserved attachment ${created.id} (${fileName}, ${buf.length} bytes)`);

  const plan = uploadPlan(buf, created.attributes.uploadOperations);
  for (const [n, p] of plan.entries()) {
    const res = await fetch(p.url, { method: p.method, headers: p.headers, body: p.body });
    if (!res.ok) throw new Error(`upload part ${n + 1}/${plan.length} → ${res.status} ${await res.text()}`);
  }
  console.log(`✓ uploaded ${plan.length} part${plan.length === 1 ? '' : 's'}`);

  await api('PATCH', `/v1/appStoreReviewAttachments/${created.id}`, {
    type: 'appStoreReviewAttachments',
    id: created.id,
    attributes: { uploaded: true, sourceFileChecksum: md5hex(buf) },
  });

  const deadline = Date.now() + 5 * 60_000;
  for (;;) {
    const t = (await api('GET', `/v1/appStoreReviewAttachments/${created.id}`)).data;
    const st = t.attributes.assetDeliveryState ?? {};
    if (st.state === 'COMPLETE' || st.state === 'FAILED' || Date.now() > deadline) {
      const errs = (st.errors ?? []).map((e) => `\n    - ${e.code ?? ''} ${e.description ?? ''}`).join('');
      console.log(`${st.state === 'COMPLETE' ? '✓' : '✗'} attachment ${created.id} · ${st.state ?? 'unknown'}${errs}`);
      if (st.state !== 'COMPLETE') process.exitCode = 1;
      return;
    }
    await new Promise((r) => setTimeout(r, 5000));
  }
}

// Add a processed build to one TestFlight beta group by name (no Beta App Review is requested here).
async function addToGroup(version, buildNumber, groupName) {
  const app = await appId();
  const build = (await builds(version)).find((b) => b.build === String(buildNumber));
  if (!build || build.state !== 'VALID')
    throw new Error(`Build ${version} (${buildNumber}) is ${build?.state ?? 'not found'}`);
  const gs = await api('GET', `/v1/apps/${app}/betaGroups?limit=50`);
  // ASC shows "<name> internal/external"; the API name is just <name>, so match the suffix on isInternalGroup.
  const m = /^(.*) (internal|external)$/.exec(groupName);
  const g =
    gs.data.find((x) => x.attributes.name === groupName) ??
    (m && gs.data.find((x) => x.attributes.name === m[1] && x.attributes.isInternalGroup === (m[2] === 'internal')));
  if (!g)
    throw new Error(
      `No beta group "${groupName}" (have: ${gs.data.map((x) => JSON.stringify(x.attributes.name)).join(', ') || 'none'})`,
    );
  // An internal group set to "all builds" gets every processed build already; Apple refuses an explicit add.
  if (g.attributes.isInternalGroup && g.attributes.hasAccessToAllBuilds) {
    const d = await api('GET', `/v1/builds/${build.id}/buildBetaDetail`);
    console.log(
      `✓ "${groupName}" has access to all builds · ${version} (${buildNumber}) internal state ${d.data.attributes.internalBuildState}`,
    );
    return;
  }
  await api('POST', `/v1/betaGroups/${g.id}/relationships/builds`, [{ type: 'builds', id: build.id }]);
  console.log(
    `✓ ${version} (${buildNumber}) added to "${groupName}" (${g.attributes.isInternalGroup ? 'internal' : 'external'})`,
  );
}

const [cmd, ...args] = process.argv.slice(2);
try {
  if (cmd === 'auth') console.log(`✓ key works · app ${await appId()}`);
  else if (cmd === 'upload') upload(args[0]);
  else if (cmd === 'builds') console.table(await builds(args[0]));
  else if (cmd === 'group') await addToGroup(args[0], args[1], args[2]);
  else if (cmd === 'submit') {
    const i = args.indexOf('--notes');
    await submit(args[0], args[1], i >= 0 ? args[i + 1] : undefined);
  } else if (cmd === 'review-status' && args[0]) await reviewStatus(args[0]);
  else if (cmd === 'review-notes' && args[1]) await reviewNotes(args[0], args[1]);
  else if (cmd === 'review-attach' && args.filter((a) => a !== '--replace')[1]) {
    const pos = args.filter((a) => a !== '--replace');
    await reviewAttach(pos[0], pos[1], args.includes('--replace'));
  } else {
    console.log(
      'usage: asc.mjs auth | upload <archive> | builds [version] | group <version> <build> <group> | submit <version> <build> [--notes "…"] | review-status <version> | review-notes <version> <notes-file> | review-attach <version> <file> [--replace]',
    );
    process.exit(1);
  }
} catch (e) {
  console.error(`✗ ${e.message}`);
  process.exit(1);
}
