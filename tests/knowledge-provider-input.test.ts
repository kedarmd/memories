import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { RefreshProviderWork } from '../src/knowledge-contracts.ts';
import { buildRefreshProviderInput, MAX_REFRESH_INPUT_BYTES, validateRefreshProposal } from '../src/knowledge-provider-input.ts';
import { deriveAnalysisGroups, nextAnalysisBatch } from '../src/knowledge-topology.ts';

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'memories-provider-source-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  writeFileSync(join(root, 'billing.ts'), 'export const billingMode = "invoice";\nconst token = "SYNTHETIC-SECRET";\nconst config = {"token":"QUOTED-ASSIGNMENT-SECRET"};\n');
  writeFileSync(join(root, 'credentials.ts'), 'const privateData = "OMIT-SENSITIVE-FILE";\n');
  writeFileSync(join(root, 'second.ts'), 'export const unrelated = true;\n');
  symlinkSync('billing.ts', join(root, 'shortcut.ts'));
  git('add', '.');
  git('commit', '-qm', 'fixture source');
  const commit = git('rev-parse', 'HEAD');
  const citation = (path: string) => {
    const pinnedCommit = git('rev-parse', 'HEAD');
    return { path, commit: pinnedCommit, blob: git('rev-parse', `${pinnedCommit}:${path}`) };
  };
  const work: RefreshProviderWork = {
    root, commit, jobId: 'job', attemptId: 'attempt', projectId: 'project',
    model: 'fixture-only', consentVersion: 'consent', paths: [citation('billing.ts')], decisions: [],
  };
  const redact = (text: string) => text.replaceAll('SYNTHETIC-SECRET', '[REDACTED]');
  return { citation, work, redact };
}

test('builds only redacted pinned source and matching decision excerpts, and persists hashes without text', async (t) => {
  const { citation, work, redact } = fixture(t);
  work.paths.push(citation('credentials.ts'));
  writeFileSync(join(work.root, 'billing.ts'), 'DIRTY-WORKTREE-TEXT');
  const decisions = [
    { proposalId: 'decision-relevant', paths: ['billing.ts', 'credentials.ts'], text: 'Previously used SYNTHETIC-SECRET.' },
    { proposalId: 'decision-unrelated', paths: ['second.ts'], text: 'UNRELATED-DECISION-TEXT' },
    { proposalId: 'no-consent-text', paths: ['billing.ts'] },
  ];
  const result = await buildRefreshProviderInput({ ...work, decisions }, redact);
  assert.match(result.prompt, /billingMode/);
  assert.match(result.prompt, /Previously used \[REDACTED\]/);
  assert.doesNotMatch(result.prompt, /SYNTHETIC-SECRET|DIRTY-WORKTREE-TEXT|UNRELATED-DECISION-TEXT|OMIT-SENSITIVE-FILE|QUOTED-ASSIGNMENT-SECRET|no-consent-text|credentials\.ts/);
  assert.equal(result.bytes, Buffer.byteLength(result.prompt));
  assert.ok(result.bytes <= MAX_REFRESH_INPUT_BYTES);
  assert.equal(result.manifest.commit, work.commit);
  assert.equal(result.manifest.sources.length, 1);
  assert.equal(result.manifest.sources[0]?.endLine, 3);
  assert.match(result.manifest.sources[0]?.redactedSha256 ?? '', /^[a-f0-9]{64}$/);
  assert.deepEqual(result.manifest.decisions.map(({ proposalId, paths }) => ({ proposalId, paths })),
    [{ proposalId: 'decision-relevant', paths: ['billing.ts'] }]);
  assert.doesNotMatch(JSON.stringify(result.manifest), /billingMode|Previously/);
  assert.ok(result.manifest.omissions.length > 0);
});

test('rejects an untracked path, an incorrect blob, and a Git symlink', async (t) => {
  const { citation, work, redact } = fixture(t);
  for (const path of [{ ...citation('billing.ts'), path: 'missing.ts' },
    { ...citation('billing.ts'), blob: citation('second.ts').blob }, citation('shortcut.ts')]) {
    await assert.rejects(buildRefreshProviderInput({ ...work, paths: [path] }, redact), /matching regular file/);
  }
});

test('reports source excerpts removed by the final provider prompt budget', async (t) => {
  const { work, redact } = fixture(t);
  const directory = 'x'.repeat(237);
  mkdirSync(join(work.root, directory));
  for (let index = 0; index < 16; index += 1) {
    const filename = `${String(index).padStart(2, '0')}-${'y'.repeat(55)}.ts`;
    writeFileSync(join(work.root, directory, filename), `// ${index}\n${'export const value = "supported evidence";\n'.repeat(16)}`);
  }
  execFileSync('git', ['add', '.'], { cwd: work.root });
  execFileSync('git', ['commit', '-qm', 'large bounded prompt fixture'], { cwd: work.root });
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: work.root, encoding: 'utf8' }).trim();
  const paths = execFileSync('git', ['ls-tree', '-r', '--name-only', commit], { cwd: work.root, encoding: 'utf8' }).trim().split('\n')
    .filter((path) => path.startsWith(`${directory}/`));
  const citations = paths.map((path) => ({ path, commit,
    blob: execFileSync('git', ['rev-parse', `${commit}:${path}`], { cwd: work.root, encoding: 'utf8' }).trim() }));
  const groups = ['aaaaaaaaaaaaaaaa', 'bbbbbbbbbbbbbbbb', 'cccccccccccccccc', 'dddddddddddddddd']
    .map((id, index) => ({ id: `group_${id}`, paths: paths.slice(index * 4, index * 4 + 4) }));
  const { manifest, bytes } = await buildRefreshProviderInput({ ...work, commit, paths: citations,
    analysisGroups: groups, analysisGroupCount: groups.length, inventoryFileCount: paths.length }, redact);
  const preBudgetSources: Array<{ path: string; blob: string; startLine: number; endLine: number; text: string }> = [];
  for (let round = 0; round < 4; round += 1) for (let group = 0; group < 4; group += 1) {
    const citation = citations[group * 4 + round]!;
    const text = `// ${Number(citation.path.match(/\/(\d+)-/u)?.[1] ?? 0)}\n${'export const value = "supported evidence";\n'.repeat(16)}`.trimEnd();
    const source = { ...citation, startLine: 1, endLine: text.split('\n').length, text };
    if (Buffer.byteLength(JSON.stringify([...preBudgetSources, source])) <= MAX_REFRESH_INPUT_BYTES - 5_000) preBudgetSources.push(source);
  }
  const suppliedPaths = manifest.sources.map(({ path }) => path).sort();
  assert.ok(manifest.omittedPaths?.length, 'the fixture must reach the final prompt-budget trimming loop');
  assert.ok(Buffer.byteLength(JSON.stringify(preBudgetSources)) <= MAX_REFRESH_INPUT_BYTES - 5_000,
    'the independently reconstructed selection fits the earlier 19 KB source cap');
  assert.ok(preBudgetSources.some(({ path }) => manifest.omittedPaths?.includes(path)),
    `final prompt trimming must remove a path that survived the earlier source cap (preselected=${preBudgetSources.length}, final=${manifest.sources.length}, bytes=${bytes})`);
  assert.deepEqual(manifest.batchPaths, paths.slice().sort());
  assert.deepEqual(manifest.omittedPaths, paths.filter((path) => !suppliedPaths.includes(path)).sort());
  assert.deepEqual(manifest.deferredPaths, manifest.omittedPaths,
    'eligible excerpts trimmed from provider input remain candidates for a later batch');
  assert.deepEqual([...new Set(manifest.groups?.flatMap(({ paths: members }) => members) ?? [])].sort(), suppliedPaths);
  assert.equal(manifest.coverage?.suppliedFiles, suppliedPaths.length);
  assert.ok(bytes <= MAX_REFRESH_INPUT_BYTES);
});

test('discloses when the relevant existing-document index exceeds its 24-key bound', async (t) => {
  const { citation, work, redact } = fixture(t);
  const existingDocuments = Array.from({ length: 25 }, (_, index) => ({
    documentKey: `topic-${String(index).padStart(2, '0')}`, parentId: null,
    title: `Topic ${index}`, category: 'architecture' as const, markdown: 'Local-only body.', sourcePaths: ['billing.ts'],
    revisionHash: 'a'.repeat(64),
  }));
  const { manifest } = await buildRefreshProviderInput({ ...work, paths: [citation('billing.ts')], existingDocuments }, redact);
  assert.equal(manifest.existingDocuments?.length, 24);
  assert.ok(manifest.omissions.some((note) => /existing-document index was shortened/u.test(note)));
});

test('validates supplied citation ranges and isolates historical observations, while preserving epistemic status', async (t) => {
  const { citation, work, redact } = fixture(t);
  work.paths.push(citation('second.ts'));
  const decisions = [{ proposalId: 'decision-relevant', paths: ['billing.ts'], text: 'Old billing decision.' }];
  const { manifest } = await buildRefreshProviderInput({ ...work, decisions }, redact);
  const ref = { path: 'billing.ts', blob: citation('billing.ts').blob, startLine: 1, endLine: 2 };
  const section = { documentKey: 'billing', parentKey: null, title: 'Billing', category: 'business', markdown: 'The source selects invoice billing. SYNTHETIC-SECRET', citations: [ref] };
  const observation = { proposalId: 'decision-relevant', explanation: 'Potentially still applicable.', citations: [ref] };
  const proposal = { status: 'proposed-unverified', sections: [section], observations: [observation], uncertainties: [] };
  const accepted = validateRefreshProposal(proposal, manifest, redact);
  assert.equal(accepted.status, 'proposed-unverified');
  assert.match(accepted.sections[0]?.markdown ?? '', /\[REDACTED\]/);
  for (const invalid of [{ ...ref, endLine: 4 }, { ...ref, endLine: 1, startLine: 2 }, { ...ref, blob: citation('second.ts').blob }]) {
    assert.throws(() => validateRefreshProposal({ ...proposal, sections: [{ ...section, citations: [invalid] }] }, manifest, redact), /outside the supplied/);
  }
  assert.throws(() => validateRefreshProposal({ ...proposal, observations: [{ ...observation, proposalId: 'forged' }] }, manifest, redact), /out-of-scope/);
  const unrelated = { path: 'second.ts', blob: citation('second.ts').blob, startLine: 1, endLine: 1 };
  assert.throws(() => validateRefreshProposal({ ...proposal, observations: [{ ...observation, citations: [unrelated] }] }, manifest, redact), /out-of-scope/);
  assert.throws(() => validateRefreshProposal({ ...proposal, status: 'verified' }, manifest, redact));
});

test('keeps stable semantic keys and rejects unknown or cyclic topic parents', async (t) => {
  const { citation, work, redact } = fixture(t);
  const { manifest } = await buildRefreshProviderInput(work, redact);
  const ref = { path: 'billing.ts', blob: citation('billing.ts').blob, startLine: 1, endLine: 1 };
  const parent = { documentKey: 'billing', parentKey: null, title: 'Billing', category: 'business', markdown: 'Billing entry point.', citations: [ref] };
  const child = { documentKey: 'billing-invoices', parentKey: 'billing', title: 'Invoice flow', category: 'modules', markdown: 'Invoice flow details.', citations: [ref] };
  const valid = validateRefreshProposal({ status: 'proposed-unverified', sections: [parent, child], observations: [], uncertainties: [] }, manifest, redact);
  assert.equal(valid.sections[1]?.parentKey, 'billing');
  assert.throws(() => validateRefreshProposal({ status: 'proposed-unverified', sections: [{ ...child, parentKey: 'missing' }], observations: [], uncertainties: [] }, manifest, redact), /unknown parent/u);
  assert.throws(() => validateRefreshProposal({ status: 'proposed-unverified', sections: [
    { ...parent, parentKey: 'billing-invoices' }, child,
  ], observations: [], uncertainties: [] }, manifest, redact), /cyclic/u);
});

test('a language-agnostic multi-module fixture yields bounded cross-file proposals with exact citations', async (t) => {
  const { citation, work, redact } = fixture(t);
  const files = [
    ['modules/a-invoices/api.ts', 'export function createInvoice(orderId: string) { return orderId; }'],
    ['modules/a-invoices/store.py', 'def save_invoice(invoice):\n    return invoice.id'],
    ['modules/b-payments/ledger.rs', 'pub fn post_payment(invoice_id: u64) -> u64 { invoice_id }'],
    ['modules/b-payments/settlement.go', 'func settle(invoiceID string) string { return invoiceID }'],
    ['modules/c-identity/claims.java', 'class Claims { String issuer() { return "fixture"; } }'],
    ['modules/c-identity/policy.cs', 'public class Policy { public bool Allows() => true; }'],
    ['modules/x-alerts/events.rb', 'def publish_event(name)\n  name\nend'],
    ['modules/x-alerts/format.php', '<?php function format_alert($name) { return $name; }'],
    ['modules/y-audit/trail.py', 'def audit(record):\n    return record'],
    ['modules/y-audit/store.rs', 'pub fn record(id: u64) -> u64 { id }'],
  ] as const;
  writeFileSync(join(work.root, 'README.md'), '# Multi-module fixture\n\nInvoices, payments, identity and alerts are separate implementation areas.\n');
  for (const [path, contents] of files) {
    const target = join(work.root, path);
    mkdirSync(join(target, '..'), { recursive: true });
    writeFileSync(target, contents);
  }
  execFileSync('git', ['add', '.'], { cwd: work.root });
  execFileSync('git', ['commit', '-qm', 'multi-module fixture'], { cwd: work.root });
  const paths = [...files.map(([path]) => citation(path)), citation('README.md')];
  const groups = deriveAnalysisGroups(paths.map(({ path }) => path));
  const selected = nextAnalysisBatch(groups, new Set(), 4, 16);
  const supplied = selected.flatMap(({ paths: members }) => members);
  assert.equal(selected.length, 4);
  assert.equal(supplied.length, 7);
  assert.equal(groups.length, 6);
  assert.ok(selected.every(({ id }) => /^group_[a-f0-9]{16}$/u.test(id)));
  const { manifest } = await buildRefreshProviderInput({ ...work, commit: paths[0]!.commit,
    paths: paths.filter(({ path }) => supplied.includes(path)), analysisGroups: selected,
    inventoryFileCount: paths.length, analysisGroupCount: groups.length }, redact);
  const citations = ['modules/a-invoices/api.ts', 'modules/b-payments/ledger.rs'].map((path) => ({
    path, blob: citation(path).blob, startLine: 1, endLine: 1,
  }));
  const proposal = validateRefreshProposal({ status: 'proposed-unverified', sections: [{
    documentKey: 'invoice-settlement', parentKey: null, title: 'Invoice and settlement lifecycle', category: 'business',
    markdown: 'Invoice creation and payment settlement have distinct module responsibilities.', citations,
  }], observations: [], uncertainties: [] }, manifest, redact);
  assert.equal(proposal.sections[0]?.title, 'Invoice and settlement lifecycle');
  assert.deepEqual(proposal.sections[0]?.citations.map(({ path }) => path), citations.map(({ path }) => path));
  assert.equal(manifest.coverage?.inventoryGroups, 6);
  assert.equal(manifest.coverage?.suppliedGroups, 4);
  assert.ok(manifest.omissions.some((omission) => /other paths are outside this batch/u.test(omission)));
  const rest = nextAnalysisBatch(groups, new Set(supplied), 4, 16);
  assert.equal(rest.flatMap(({ paths: members }) => members).length, 4);
});
