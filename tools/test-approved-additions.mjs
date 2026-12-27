import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { authorizationPhrase, readDecisionEventLog } from './decision-history.mjs';
import { referenceTuples, resolveEvidenceReferences } from './publication-lineage.mjs';
import { hashPublicContent, sha256 } from './publication-crypto.mjs';
import { validateSnapshot } from './data-schema.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const priorReviewRoot = process.env.LARI_APPEND_TEST_PRIOR_REVIEW_ROOT
  ? path.resolve(process.env.LARI_APPEND_TEST_PRIOR_REVIEW_ROOT)
  : null;
const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'whatslari-append-test-'));
const tempPrefix = path.resolve(os.tmpdir()) + path.sep;
assert.ok(path.resolve(tempRoot).startsWith(tempPrefix));
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const runNode = (script, env, input = '') => spawnSync(process.execPath, [path.join(repoRoot, 'tools', script)], {
  cwd: repoRoot, env: { ...process.env, ...env }, input, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024
});
const readOptional = async filePath => fs.readFile(filePath).catch(error => error.code === 'ENOENT' ? null : Promise.reject(error));
const snapshotPublicHash = (record, collection) => {
  const { collection: _collection, publishedAt: _publishedAt, ...fields } = { ...record, collection, publishedAt: null };
  return hashPublicContent({ ...fields, publishedAt: null });
};

try {
  const privateDir = path.join(tempRoot, 'private-review');
  const queueDir = path.join(tempRoot, 'data', 'review-queue');
  const approvedDir = path.join(tempRoot, 'data', 'approved');
  const historyDir = path.join(approvedDir, 'history');
  const sourceDir = path.join(tempRoot, 'source');
  await Promise.all([privateDir, queueDir, approvedDir, historyDir, sourceDir].map(dir => fs.mkdir(dir, { recursive: true })));

  const initialSnapshotBytes = await fs.readFile(path.join(repoRoot, 'data/approved/snapshot.json'));
  const initialSnapshot = JSON.parse(initialSnapshotBytes.toString('utf8'));
  const originalQueueBytes = await fs.readFile(path.join(repoRoot, 'data/review-queue/records.json'));
  const priorQueue = JSON.parse(originalQueueBytes.toString('utf8'));
  assert.deepEqual(validateSnapshot(initialSnapshot), []);
  assert.ok(initialSnapshot.entryCount > 0, 'The append fixture must begin with an approved public snapshot.');
  const priorSnapshotById = new Map();
  for (const collection of ['experiments', 'capabilities', 'milestones', 'metrics']) {
    for (const record of initialSnapshot[collection] || []) priorSnapshotById.set(record.id, { collection, record });
  }
  // Deliberately omit one previously published row: the approved snapshot,
  // not complete queue duplication, is the source for old public records.
  const stagedQueueBase = priorQueue.slice(0, Math.min(3, priorQueue.length));
  assert.ok(stagedQueueBase.length > 0 && stagedQueueBase.length < initialSnapshot.entryCount, 'The fixture should exercise a partial staging queue.');
  const expectedIgnoredExistingQueueChanges = stagedQueueBase.filter(record => {
    const prior = priorSnapshotById.get(record.id);
    return prior && (record.collection !== prior.collection || snapshotPublicHash(record, record.collection) !== snapshotPublicHash(prior.record, prior.collection));
  }).map(record => record.id).sort();
  await fs.writeFile(path.join(approvedDir, 'snapshot.json'), initialSnapshotBytes);

  const sourceFingerprint = 'a'.repeat(64);
  const reportText = `# Test source\n\nGenerated: 2026-12-27T00:00:00.000Z\nSource fingerprint: \`${sourceFingerprint}\`\n\n## Candidate section\n\nOne synthetic task receipt. [evidence](evidence.json)\n`;
  const reportPath = path.join(sourceDir, 'report.md');
  const evidencePath = path.join(sourceDir, 'evidence.json');
  const evidenceBytes = Buffer.from('{"test":"synthetic local receipt"}\n');
  await fs.writeFile(reportPath, reportText);
  await fs.writeFile(evidencePath, evidenceBytes);
  const reportSha256 = hash(reportText);
  const evidenceReferences = await resolveEvidenceReferences(['evidence.json'], sourceDir);
  const sectionBody = 'One synthetic task receipt. [evidence](evidence.json)';
  const sectionSha256 = hash(sectionBody);
  const evidenceDigest = hash(JSON.stringify(referenceTuples(evidenceReferences)));

  const newRecord = {
    id: 'append-test-local-receipt', collection: 'experiments', publishedAt: null,
    title: 'One synthetic local receipt was checked',
    summary: 'A synthetic fixture record used only to test the append workflow.',
    status: 'experimental', verificationStatus: 'verified', lifecycleStatus: 'candidate-only',
    sourceRecordId: 'fixture-addition', measuredAt: '2026-12-27',
    evaluationMethod: 'Synthetic CLI and source-reference test.',
    researchArea: 'Publication workflow', architectureComponent: 'governance',
    result: 'One synthetic receipt reference resolved to exact bytes.',
    limitations: 'Test fixture only; it is not a LARI result.',
    outcome: 'Synthetic fixture passed.', environment: 'Disposable local test data.',
    reportVersion: 'LARI research report fixture',
    publicProvenance: 'Synthetic test fixture.'
  };
  const recordContentSha256 = hashPublicContent(newRecord);
  const scanId = 'scan-test-append-addition';
  const scanEntry = {
    scanId, title: 'Candidate section', date: '2026-12-27',
    reportStatus: 'candidate/unpromoted (report-derived)', reportEvidenceClass: 'synthetic source check',
    referenceCount: 1, references: evidenceReferences, sectionSha256, evidenceDigest,
    excerpt: sectionBody, reviewDraft: newRecord, proposalContentSha256: recordContentSha256,
    disposition: 'new-for-review', sourceSectionTitle: 'Candidate section'
  };
  const scan = {
    schemaVersion: 1, status: 'ok', scannedAt: '2026-12-27T00:00:00.000Z',
    source: { reportSha256, sourceFingerprint }, headingsScanned: 1, meaningfulSectionsScanned: 1,
    entries: [scanEntry]
  };
  const scanPath = path.join(privateDir, 'research-scan.json');
  await fs.writeFile(scanPath, `${JSON.stringify(scan, null, 2)}\n`);
  const queuePath = path.join(queueDir, 'records.json');
  await fs.writeFile(queuePath, `${JSON.stringify([...stagedQueueBase, newRecord], null, 2)}\n`);
  const approvalPath = path.join(privateDir, 'approval-manifest.json');
  const decisionsPath = path.join(privateDir, 'research-decisions.json');
  const ledgerPath = path.join(privateDir, 'research-ledger.jsonl');
  const historyPath = path.join(privateDir, 'decision-events.jsonl');

  if (priorReviewRoot) {
    const priorApprovalBytes = await fs.readFile(path.join(priorReviewRoot, 'private-review/approval-manifest.json'));
    const priorDecisionsBytes = await readOptional(path.join(priorReviewRoot, 'private-review/research-decisions.json'));
    const priorLedgerBytes = await readOptional(path.join(priorReviewRoot, 'private-review/research-ledger.jsonl'));
    const priorHistoryBytes = await readOptional(path.join(priorReviewRoot, 'private-review/decision-events.jsonl'));
    const priorApproval = JSON.parse(priorApprovalBytes.toString('utf8'));
    await fs.writeFile(approvalPath, priorApprovalBytes);
    await fs.writeFile(decisionsPath, priorDecisionsBytes || Buffer.from('{"schemaVersion":1,"decisions":[]}\n'));
    await fs.writeFile(ledgerPath, priorLedgerBytes || Buffer.alloc(0));
    if (priorHistoryBytes) await fs.writeFile(historyPath, priorHistoryBytes);
  } else {
    const emptyApproval = {
      schemaVersion: 3, status: 'pending-current-source-authorization', approver: null, approvedAt: null,
      sourceReportSha256: reportSha256, sourceFingerprint, recordIds: [], records: [],
      decisionHistory: { path: 'decision-events.jsonl', eventCount: 0, lastEventId: null, headHashSha256: null, chainVerified: true }
    };
    await fs.writeFile(approvalPath, `${JSON.stringify(emptyApproval, null, 2)}\n`);
    await fs.writeFile(decisionsPath, '{"schemaVersion":1,"decisions":[]}\n');
    await fs.writeFile(ledgerPath, '');
  }

  const phrase = authorizationPhrase({ recordId: newRecord.id, sourceReportSha256: reportSha256, approvedContentSha256: recordContentSha256 });
  const review = runNode('research-review.mjs', {
    LARI_SITE_ROOT: tempRoot, LARI_PRIVATE_REVIEW_DIR: privateDir, LARI_REPORT_PATH: reportPath,
    LARI_SCAN_OUTPUT_PATH: scanPath, LARI_REVIEW_SCAN_IDS: scanId, LARI_REVIEWER: 'Synthetic fixture reviewer'
  }, `approve\n${phrase}\n`);
  assert.equal(review.status, 0, review.stderr || review.stdout);
  assert.match(review.stdout, /explicitly authorized/);
  const approvedProjection = JSON.parse(await fs.readFile(approvalPath, 'utf8'));
  assert.equal(approvedProjection.status, 'pending-current-source-authorization');
  assert.deepEqual(approvedProjection.recordIds, [newRecord.id]);
  assert.equal(approvedProjection.records.length, 1);
  assert.equal(approvedProjection.records[0].approvedContentSha256, recordContentSha256);
  assert.equal(approvedProjection.records[0].sourceReportSha256, reportSha256);
  const authorizedHistory = await readDecisionEventLog(historyPath);
  assert.deepEqual(authorizedHistory.errors, []);
  const newEvent = authorizedHistory.events.find(event => event.recordId === newRecord.id);
  assert.ok(newEvent);
  assert.equal(newEvent.explicitCurrentSourceAuthorization, true);
  assert.equal(newEvent.authorization.acceptedPhrase, phrase);
  assert.equal(newEvent.approvedContentSha256, recordContentSha256);
  assert.equal(newEvent.sourceReportSha256, reportSha256);
  assert.equal(newEvent.sequence, authorizedHistory.events.length);
  if (priorReviewRoot) {
    const legacyEvents = authorizedHistory.events.filter(event => event.legacyClassification);
    assert.ok(legacyEvents.every(event => event.explicitCurrentSourceAuthorization === false));
    assert.ok(legacyEvents.length > 0 || authorizedHistory.events.length > 1);
  }
  assert.equal(approvedProjection.decisionHistory.eventCount, authorizedHistory.events.length);
  assert.equal(approvedProjection.decisionHistory.lastEventId, authorizedHistory.events.at(-1)?.eventId || null);
  assert.equal(approvedProjection.decisionHistory.headHashSha256, authorizedHistory.events.at(-1)?.eventHashSha256 || null);

  const appendEnv = {
    LARI_SITE_ROOT: tempRoot, LARI_PRIVATE_REVIEW_DIR: privateDir, LARI_REPORT_PATH: reportPath,
    LARI_SCAN_OUTPUT_PATH: scanPath, LARI_EXPORT_PREFLIGHT_ONLY: '1'
  };
  const beforePreflight = {
    snapshot: await fs.readFile(path.join(approvedDir, 'snapshot.json')),
    queue: await fs.readFile(queuePath),
    approval: await fs.readFile(approvalPath),
    history: await fs.readFile(historyPath)
  };
  const preflight = runNode('export-approved-additions.mjs', appendEnv);
  assert.equal(preflight.status, 0, preflight.stderr || preflight.stdout);
  const preflightData = JSON.parse(preflight.stdout);
  assert.equal(preflightData.newRecordCount, 1);
  assert.equal(preflightData.outputRecordCount, initialSnapshot.entryCount + 1);
  assert.equal(preflightData.preservedSnapshotId, initialSnapshot.snapshotId);
  assert.equal(preflightData.preservedSnapshotSha256, hash(initialSnapshotBytes));
  assert.deepEqual([...preflightData.ignoredExistingQueueChanges].sort(), expectedIgnoredExistingQueueChanges);
  assert.deepEqual(await fs.readFile(path.join(approvedDir, 'snapshot.json')), beforePreflight.snapshot);
  assert.deepEqual(await fs.readFile(queuePath), beforePreflight.queue);
  assert.deepEqual(await fs.readFile(approvalPath), beforePreflight.approval);
  assert.deepEqual(await fs.readFile(historyPath), beforePreflight.history);

  const editedExistingQueue = JSON.parse(beforePreflight.queue.toString('utf8'));
  editedExistingQueue[0].title = 'Attempted old record edit';
  await fs.writeFile(queuePath, `${JSON.stringify(editedExistingQueue, null, 2)}\n`);
  const excludedExistingEdit = runNode('export-approved-additions.mjs', appendEnv);
  assert.equal(excludedExistingEdit.status, 0, excludedExistingEdit.stderr || excludedExistingEdit.stdout);
  const excludedData = JSON.parse(excludedExistingEdit.stdout);
  assert.ok(excludedData.ignoredExistingQueueChanges.includes(editedExistingQueue[0].id));
  assert.deepEqual(await fs.readFile(path.join(approvedDir, 'snapshot.json')), beforePreflight.snapshot);
  assert.deepEqual(await fs.readFile(queuePath), Buffer.from(`${JSON.stringify(editedExistingQueue, null, 2)}\n`));
  await fs.writeFile(queuePath, beforePreflight.queue);

  const editedNewQueue = JSON.parse(beforePreflight.queue.toString('utf8'));
  editedNewQueue[editedNewQueue.length - 1].summary = 'Changed after its synthetic exact-content approval.';
  await fs.writeFile(queuePath, `${JSON.stringify(editedNewQueue, null, 2)}\n`);
  const blockedNewEdit = runNode('export-approved-additions.mjs', appendEnv);
  assert.notEqual(blockedNewEdit.status, 0);
  assert.match(blockedNewEdit.stderr, /public content changed since approval/i);
  assert.deepEqual(await fs.readFile(path.join(approvedDir, 'snapshot.json')), beforePreflight.snapshot);
  await fs.writeFile(queuePath, beforePreflight.queue);

  const eventRows = beforePreflight.history.toString('utf8').trimEnd().split(/\r?\n/).map(line => JSON.parse(line));
  eventRows[0].reviewer = 'tampered synthetic event';
  await fs.writeFile(historyPath, `${eventRows.map(event => JSON.stringify(event)).join('\n')}\n`);
  const blockedChain = runNode('export-approved-additions.mjs', appendEnv);
  assert.notEqual(blockedChain.status, 0);
  assert.match(blockedChain.stderr, /decision history is invalid/i);
  assert.deepEqual(await fs.readFile(path.join(approvedDir, 'snapshot.json')), beforePreflight.snapshot);
  await fs.writeFile(historyPath, beforePreflight.history);

  delete appendEnv.LARI_EXPORT_PREFLIGHT_ONLY;
  const exported = runNode('export-approved-additions.mjs', appendEnv);
  assert.equal(exported.status, 0, exported.stderr || exported.stdout);
  assert.match(exported.stdout, new RegExp(`preserved ${initialSnapshot.entryCount} existing snapshot record`));
  const merged = JSON.parse(await fs.readFile(path.join(approvedDir, 'snapshot.json'), 'utf8'));
  assert.deepEqual(validateSnapshot(merged), []);
  assert.equal(merged.previousSnapshotId, initialSnapshot.snapshotId);
  assert.equal(merged.entryCount, initialSnapshot.entryCount + 1);
  for (const collection of ['experiments', 'capabilities', 'milestones', 'metrics']) {
    const mergedRows = new Map((merged[collection] || []).map(record => [record.id, record]));
    for (const priorRecord of initialSnapshot[collection] || []) {
      const preserved = mergedRows.get(priorRecord.id);
      assert.ok(preserved, `Prior record ${priorRecord.id} disappeared from ${collection}.`);
      assert.equal(snapshotPublicHash(preserved, collection), snapshotPublicHash(priorRecord, collection));
    }
  }
  assert.equal(snapshotPublicHash(merged.experiments.at(-1), 'experiments'), snapshotPublicHash(newRecord, 'experiments'));
  assert.deepEqual(await fs.readFile(path.join(historyDir, `${initialSnapshot.snapshotId}.json`)), initialSnapshotBytes);
  const finalHistory = await readDecisionEventLog(historyPath);
  assert.deepEqual(finalHistory.errors, []);
  assert.equal(finalHistory.events.at(-1)?.eventHashSha256, approvedProjection.decisionHistory.headHashSha256);
  assert.equal(await fs.readFile(path.join(repoRoot, 'data/approved/snapshot.json')).then(hash), hash(initialSnapshotBytes));
  assert.deepEqual(await fs.readFile(path.join(repoRoot, 'data/review-queue/records.json')), originalQueueBytes);

  process.stdout.write(`Append-export synthetic tests passed: exact current-source/content approval, partial-queue carry-forward of the ${initialSnapshot.entryCount}-record snapshot, byte-identical history archive, valid chained event hashes, no-write preflight, exclusion of existing staged edits, and rejection of approved-content edits and tampered history.\n`);
} finally {
  const resolvedTemp = path.resolve(tempRoot);
  assert.ok(resolvedTemp.startsWith(tempPrefix) && path.basename(resolvedTemp).startsWith('whatslari-append-test-'));
  await fs.rm(resolvedTemp, { recursive: true, force: true });
}
