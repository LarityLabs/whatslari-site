import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { validateSnapshot, scanPublicText } from './data-schema.mjs';
import { validateApprovalSet, hashPublicContent } from './approval-validation.mjs';
import { readDecisionEventLog } from './decision-history.mjs';

const root = path.resolve(process.env.LARI_SITE_ROOT || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'));
const privateDir = path.resolve(process.env.LARI_PRIVATE_REVIEW_DIR || path.join(root, 'private-review'));
const reportPath = process.env.LARI_REPORT_PATH && path.resolve(process.env.LARI_REPORT_PATH);
if (!reportPath) throw new Error('Set LARI_REPORT_PATH to the designated local source report.');
const hashBytes = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const digestSnapshot = value => hashBytes(JSON.stringify(value));
const [reportText, approval, queue, previous, previousBytes] = await Promise.all([
  fs.readFile(reportPath, 'utf8'),
  fs.readFile(path.join(privateDir, 'approval-manifest.json'), 'utf8').then(JSON.parse),
  fs.readFile(path.join(root, 'data/review-queue/records.json'), 'utf8').then(JSON.parse),
  fs.readFile(path.join(root, 'data/approved/snapshot.json'), 'utf8').then(JSON.parse),
  fs.readFile(path.join(root, 'data/approved/snapshot.json'))
]);
if (previous.status !== 'approved' || !previous.snapshotId || !previous.contentDigest) throw new Error('Incremental append requires a valid existing approved snapshot.');
const oldSnapshotProblems = [...validateSnapshot(previous), ...scanPublicText(previous)];
if (oldSnapshotProblems.length) throw new Error('Existing approved snapshot failed integrity/privacy validation: ' + oldSnapshotProblems.join('; '));
const reportSha256 = hashBytes(Buffer.from(reportText, 'utf8'));
const sourceFingerprint = reportText.match(/Source fingerprint:\s*`?([a-f0-9]{64})/i)?.[1] || null;
if (!/^[a-f0-9]{64}$/i.test(sourceFingerprint || '')) throw new Error('Current source fingerprint is unavailable.');
const scan = JSON.parse(await fs.readFile(process.env.LARI_SCAN_OUTPUT_PATH || path.join(privateDir, 'research-scan.json'), 'utf8'));
if (scan.source?.reportSha256 !== reportSha256 || scan.source?.sourceFingerprint !== sourceFingerprint) throw new Error('The private scan is stale against the canonical report.');
const eventLog = await readDecisionEventLog(process.env.LARI_DECISION_EVENTS_PATH || path.join(privateDir, 'decision-events.jsonl'));
if (eventLog.errors.length) throw new Error('Append export rejected: decision history is invalid: ' + eventLog.errors.join('; '));
if (!Array.isArray(queue) || !Array.isArray(approval.recordIds) || !Array.isArray(approval.records)) throw new Error('Review queue or current approval projection is malformed.');
if (new Set(queue.map(row => row?.id)).size !== queue.length) throw new Error('Review queue contains duplicate IDs.');

const collections = ['experiments', 'capabilities', 'milestones', 'metrics'];
const previousById = new Map();
for (const collection of collections) for (const record of previous[collection] || []) previousById.set(record.id, { collection, record });
const queueExisting = queue.filter(record => previousById.has(record.id));
const queueNew = queue.filter(record => !previousById.has(record.id));
if (!queueNew.length) throw new Error('No new records are staged for append.');
// The validated approved snapshot is authoritative for existing records. The
// staging queue may omit previously published rows; any rows it does contain
// are checked below and never replace the existing snapshot content here.
const publicHash = (record, collection) => {
  const { collection: _collection, publishedAt: _publishedAt, ...fields } = { ...record, collection, publishedAt: null };
  return hashPublicContent({ ...fields, publishedAt: null });
};
const ignoredExistingQueueChanges = [];
for (const record of queueExisting) {
  const prior = previousById.get(record.id);
  if (record.collection !== prior.collection || publicHash(record, record.collection) !== publicHash(prior.record, prior.collection)) {
    // Existing queue edits are not part of an additive publication. The output
    // keeps the already-approved snapshot row and reports the queue ID so an
    // owner can review that edit through the separate correction workflow.
    ignoredExistingQueueChanges.push(record.id);
  }
}
const newIds = queueNew.map(record => record.id).sort();
if (new Set(newIds).size !== newIds.length) throw new Error('New additions contain duplicate IDs.');
if (approval.recordIds.some(id => previousById.has(id))) throw new Error('Append export received a current approval for an existing snapshot ID; use the reviewed correction workflow.');
if (JSON.stringify([...approval.recordIds].sort()) !== JSON.stringify(newIds)) throw new Error('Current owner approvals must exactly cover all and only the new staged records.');
if (approval.records.length !== queueNew.length) throw new Error('Current approval receipt count must exactly match the new staged record count.');

let proposalManifest = null, proposalBytes = Buffer.alloc(0), editorialBytes = Buffer.alloc(0);
try {
  proposalBytes = await fs.readFile(path.join(privateDir, 'launch-proposals.json'));
  proposalManifest = JSON.parse(proposalBytes.toString('utf8'));
  editorialBytes = await fs.readFile(path.join(privateDir, proposalManifest.editorialFile || 'LARI_LIVE_LAUNCH_REVIEW.md'));
} catch { /* Non-editorial additions do not need the editorial proposal files. */ }
const validationErrors = await validateApprovalSet({
  records: queueNew, approval, scan, reportText, sourceRoot: path.dirname(reportPath), decisionEvents: eventLog.events,
  proposalManifest, proposalBytes, editorialBytes, allowPendingApprovalSubset: true
});
if (validationErrors.length) throw new Error('New addition approval validation failed:\n- ' + validationErrors.join('\n- '));
for (const record of queueNew) {
  const allowed = new Set(['id','title','summary','status','sourceRecordId','measuredAt','evaluationMethod','verificationStatus','reportVersion','publishedAt','collection','limitations','result','environment','measurements','researchQuestion','researchArea','researchAreas','revision','architectureComponent','whyItMatters','baseline','candidateMethod','comparisonConditions','outcome','lifecycleStatus','externalModelUsage','coldReloadResult','causalAblationResult','transferResult','relatedExperimentIds','relationships','publicProvenance','sourceFingerprint','lastReviewedAt','measurementConditions']);
  if (Object.keys(record).some(key => !allowed.has(key))) throw new Error('New addition has a field outside the public allowlist: ' + record.id);
  const privacyProblems = scanPublicText(record);
  if (privacyProblems.length) throw new Error('New addition failed the public privacy check: ' + record.id + ': ' + privacyProblems.join('; '));
}

const publishedAt = new Date().toISOString();
const generatedAt = publishedAt;
const generatedLabel = reportText.match(/Generated:\s*`?([^\r\n`]+)/i)?.[1]?.trim() || 'date not stated';
const output = {
  ...previous,
  snapshotId: `snapshot-${publishedAt.slice(0, 19).replace(/[-:T]/g, '')}`,
  status: 'approved',
  publishedAt,
  generatedAt,
  entryCount: previous.entryCount + queueNew.length,
  sourceReport: { version: `Owner-reviewed LARI source snapshot · ${generatedLabel}` },
  previousSnapshotId: previous.snapshotId,
  contentDigest: null
};
for (const record of queueNew) {
  const { collection, ...fields } = record;
  if (!collections.includes(collection)) throw new Error('New addition has an invalid collection: ' + record.id);
  fields.publishedAt = publishedAt;
  output[collection].push(fields);
}
output.contentDigest = digestSnapshot({ ...output, contentDigest: null });
const outputProblems = [...validateSnapshot(output), ...scanPublicText(output)];
if (outputProblems.length) throw new Error('Merged snapshot failed schema/privacy validation:\n- ' + outputProblems.join('\n- '));

const summary = {
  status: 'preflight-passed-no-write',
  mode: 'append-current-owner-approved-records',
  preservedSnapshotId: previous.snapshotId,
  preservedSnapshotSha256: hashBytes(previousBytes),
  preservedSnapshotRecordCount: previous.entryCount,
  ignoredExistingQueueChanges,
  newRecordCount: queueNew.length,
  newRecordIds: queueNew.map(record => record.id),
  outputRecordCount: output.entryCount,
  outputSnapshotId: output.snapshotId,
  outputContentDigest: output.contentDigest
};
if (process.env.LARI_EXPORT_PREFLIGHT_ONLY === '1') {
  process.stdout.write(JSON.stringify(summary) + '\n');
  process.exit(0);
}

const snapshotPath = path.join(root, 'data/approved/snapshot.json');
const historyPath = path.join(root, 'data/approved/history', `${previous.snapshotId}.json`);
const existingHistory = await fs.readFile(historyPath).catch(error => error.code === 'ENOENT' ? null : Promise.reject(error));
if (existingHistory && !existingHistory.equals(previousBytes)) throw new Error('Existing snapshot history path contains different bytes; append stopped before writing.');
if (!existingHistory) {
  await fs.mkdir(path.dirname(historyPath), { recursive: true });
  await fs.writeFile(historyPath, previousBytes, { flag: 'wx' });
}
const tempPath = snapshotPath + '.' + crypto.randomUUID() + '.tmp';
await fs.writeFile(tempPath, `${JSON.stringify(output, null, 2)}\n`, { flag: 'wx' });
await fs.rename(tempPath, snapshotPath);
process.stdout.write(`Appended ${queueNew.length} currently owner-authorized record(s); preserved ${previous.entryCount} existing snapshot record(s); excluded ${ignoredExistingQueueChanges.length} staged edit(s) to existing records${ignoredExistingQueueChanges.length ? ': ' + ignoredExistingQueueChanges.join(', ') : ''}. No remote publication was performed.\n`);
