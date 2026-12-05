import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import Database from 'better-sqlite3';
import { SharedCoreClient } from '../src/shared-core.ts';

type RefreshRequest = { jobId: string; status: string };
type RefreshResult = RefreshRequest & {
  error?: string | null;
  providerProposal?: { status: string; sections?: Array<{ documentKey?: string; previous?: { markdown: string; omittedSourcePaths: string[] } }>; observations: Array<{ proposalId: string; explanation: string }> };
  attempts: Array<{ manifest?: string | null }>;
};

async function waitFor<T>(callback: () => Promise<T | undefined>, description: string): Promise<T> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const value = await callback();
    if (value !== undefined) return value;
    await delay(50);
  }
  throw new Error(`Timed out waiting for ${description}`);
}

test('provider-backed refresh runs through the real shared worker and requires scoped consent and human review', { timeout: 100_000 }, async (t) => {
  if (process.platform !== 'linux') {
    t.skip('The production shared executor is tested on Linux only');
    return;
  }

  const temp = mkdtempSync(join(tmpdir(), 'memories-provider-workflow-'));
  const root = join(temp, 'data');
  const repo = join(temp, 'repo');
  const fakeCodex = join(temp, 'synthetic-codex.mjs');
  const received = join(temp, 'fixture-received');
  const behavior = join(temp, 'fixture-behavior');
  const secret = 'sk-fixtureSyntheticToken123456';
  const checkpointText = 'fixture checkpoint content stays out of repository refresh';
  const decisionText = 'Historically the billing service must enable invoices.';
  const decisionProposalId = 'fixture-billing-decision';
  mkdirSync(repo);
  writeFileSync(behavior, 'valid');
  writeFileSync(fakeCodex, `#!/usr/bin/env node
import { readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
const args=process.argv.slice(2);
if (args[0] !== 'exec' || !['fixture-repository-model','replacement-global-model'].includes(args[args.indexOf('--model')+1])) process.exit(7);
if (readdirSync(process.cwd()).length) process.exit(8);
let prompt='';
for await (const bytes of process.stdin) prompt+=bytes;
const marker='Pinned source evidence and accepted-document index follow as JSON data.\\n';
const index=prompt.lastIndexOf(marker);
if (index < 0) process.exit(9);
const input=JSON.parse(prompt.slice(index+marker.length));
const mode=readFileSync(${JSON.stringify(behavior)}, 'utf8');
const moduleMode=mode==='multi-batch'||mode==='budget-batch';
const moduleSources=moduleMode ? input.sources.filter(({path})=>mode==='multi-batch'?path.startsWith('module-'):path.startsWith('budget-')) : [];
const source=moduleMode ? moduleSources[0] : input.sources.find(({path})=>path==='billing.ts');
if (!source || (mode==='multi-batch' ? !source.text.includes('fixtureModule') : mode==='budget-batch' ? !source.text.includes('fixtureBudgetModule') : !source.text.includes('fixturePinnedBilling') || !source.text.includes('REDACTED'))) process.exit(10);
if (input.sources.some(({path})=>path==='.env') || prompt.includes('fixtureDirtyBilling') ||
    prompt.includes(${JSON.stringify(secret)}) || prompt.includes(${JSON.stringify(checkpointText)})) process.exit(11);
if (mode === 'scoped' && input.sources.some(({path})=>path!=='billing.ts')) process.exit(14);
if (mode === 'forged' && input.decisions.length) process.exit(12);
const decision=input.decisions.find(({proposalId})=>proposalId===${JSON.stringify(decisionProposalId)});
if (mode === 'semantic' && (!decision || !decision.text.includes(${JSON.stringify(decisionText)}))) process.exit(13);
const signalPath=${JSON.stringify(received)};
writeFileSync(signalPath+'.tmp', JSON.stringify({commit:input.commit, blob:source.blob, mode,
  ...(mode==='scoped'||mode==='budget-batch' ? {paths:input.sources.map(({path})=>path)} : {}), ...(mode==='crash' ? {pid:process.pid} : {})}));
renameSync(signalPath+'.tmp', signalPath);
if (mode === 'block' || mode === 'crash') await delay(30_000);
const cite={path:source.path, blob:source.blob, startLine:source.startLine,
  endLine:mode==='forged' ? source.endLine+1_000_000 : source.startLine};
const priorTopic=mode==='multi-batch' && input.existingDocuments?.some(({documentKey})=>documentKey==='module-overview');
const documentKey=mode==='multi-batch' ? priorTopic || source.path==='module-000.ts' ? 'module-overview' : source.path.replace(/[^a-z0-9]+/giu,'-').toLowerCase()
  : mode==='budget-batch' ? source.path.replace(/[^a-z0-9]+/giu,'-').toLowerCase() : 'billing-overview';
const second=moduleSources[1];
const citations=mode==='multi-batch' && !priorTopic && source.path==='module-000.ts' && second
  ? [cite,{path:second.path,blob:second.blob,startLine:second.startLine,endLine:second.startLine}] : [cite];
const proposal={status:'proposed-unverified', sections:[{documentKey,parentKey:null,title:moduleMode ? source.path : 'Billing overview', category:'business',
  markdown:mode==='multi-batch' ? priorTopic ? 'Updated using one changed module only.' : source.path==='module-000.ts' ? 'Cross-file module overview from two source files.' : 'This module exports one fixture function.'
    : mode==='budget-batch' ? 'This bounded source exports one fixture module.' : 'Invoice lifecycle uses the billing gateway in the committed implementation.', citations}],
  observations:mode==='semantic' ? [{proposalId:decision.proposalId,
    explanation:'The pinned invoice flag is false, which may conflict with the prior invoice requirement.',
    citations:[cite]}] : [],uncertainties:[]};
const output=args[args.indexOf('--output-last-message')+1];
writeFileSync(output,JSON.stringify(proposal));
`, { mode: 0o700 });

  const env = process.env.MEMORIES_TEST_CODEX_EXECUTABLE;
  process.env.MEMORIES_TEST_CODEX_EXECUTABLE = fakeCodex;
  let client = new SharedCoreClient(root);
  t.after(async () => {
    client.close();
    if (env === undefined) delete process.env.MEMORIES_TEST_CODEX_EXECUTABLE;
    else process.env.MEMORIES_TEST_CODEX_EXECUTABLE = env;
    await delay(1_100);
    rmSync(temp, { recursive: true, force: true });
  });

  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-b', 'main');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  writeFileSync(join(repo, 'billing.ts'), `export const fixturePinnedBilling = true;\nconst api_key = "${secret}";\n`);
  writeFileSync(join(repo, 'architecture.ts'), 'export const fixtureArchitecture = "keep outside explicit scope";\n');
  writeFileSync(join(repo, '.env'), `api_key=${secret}\n`);
  git('add', '.env', 'billing.ts', 'architecture.ts');
  git('commit', '-m', 'Initial billing evidence');
  const otherRepo = join(temp, 'other-repo');
  execFileSync('git', ['worktree', 'add', '-b', 'other-project', otherRepo, 'main'], { cwd: repo, stdio: 'ignore' });
  const first = git('rev-parse', 'HEAD');
  const blob = git('rev-parse', 'HEAD:billing.ts');
  writeFileSync(join(repo, 'billing.ts'), 'export const fixtureDirtyBilling = true;\n');

  await client.connect();
  const scope = { projectId: 'provider-fixture' };
  const task = { ...scope, taskId: 'isolated-task' };
  const other = { projectId: 'other-provider-fixture' };
  await client.call('register-project', { id: scope.projectId, name: 'Provider fixture', gitRoot: repo });
  await client.call('register-project', { id: other.projectId, name: 'Other project', gitRoot: otherRepo });
  await client.call('refresh-configure', { ...other, branch: 'main' });
  await client.call('refresh-configure', { ...scope, branch: 'main' });
  await client.call('task-create', { ...scope, id: task.taskId, objective: 'Test checkpoint isolation' });
  const checkpoint = await client.call('checkpoint-save', {
    ...task, dedupeKey: 'isolated-checkpoint', summary: 'Checkpoint workspace details', details: checkpointText,
    sessionAgent: 'codex', workspace: repo, coverage: { status: 'partial', notes: '' }, sources: [],
  }) as { id: string };
  const providerInput = { ...scope, mode: 'provider' };
  await assert.rejects(client.call('refresh-enqueue', { ...scope, paths: ['billing.ts'] }), /provider mode/i);
  await client.call('executor-configure', {
    provider: 'codex-cli', model: 'fixture-repository-model', consentCategories: [], enabled: true,
  });
  await assert.rejects(client.call('refresh-enqueue', providerInput), /consent|authorize|provider/i);
  assert.equal(existsSync(received), false, 'checkpoint provider consent never starts project inference');
  const configure = (shareDecisions = false, model = 'fixture-repository-model') => client.call('refresh-provider-configure', {
    ...scope, provider: 'codex-cli', model,
    consentCategories: shareDecisions
      ? ['pinned-repository-source', 'historical-decision-proposals']
      : ['pinned-repository-source'],
  });
  await configure();
  const secondProjectWrongModel = client.call('refresh-provider-configure', {
    ...other, provider: 'codex-cli', model: 'unapproved-project-model', consentCategories: ['pinned-repository-source'],
  });
  await assert.rejects(secondProjectWrongModel, /globally configured/i);
  await client.call('refresh-provider-configure', { ...other, provider: 'codex-cli', consentCategories: ['pinned-repository-source'] });
  await assert.rejects(client.call('extraction-enqueue', {
    ...task, checkpointId: checkpoint.id, idempotencyKey: 'consent-scope',
  }), /consent|authorize|config|disabled/i);
  assert.equal(existsSync(received), false, 'project provider consent never starts checkpoint inference');

  const local = await client.call('refresh-enqueue', scope) as RefreshRequest;
  const locallyVerified = await waitFor(async () => {
    const result = await client.call('refresh-inspect', { ...scope, jobId: local.jobId }) as RefreshResult;
    return ['queued', 'running'].includes(result.status) ? undefined : result;
  }, 'the deterministic local refresh to complete');
  assert.equal(locallyVerified.status, 'completed');
  const verifiedBeforeScoped = (await client.call('knowledge-inspect', scope) as { verifiedCommit: string | null }).verifiedCommit;
  assert.equal(verifiedBeforeScoped, first);
  writeFileSync(behavior, 'scoped');
  const scoped = await client.call('refresh-enqueue', { ...scope, mode: 'provider', paths: ['billing.ts'] }) as RefreshRequest;
  const scopedReview = await waitFor(async () => {
    const result = await client.call('refresh-inspect', { ...scope, jobId: scoped.jobId }) as RefreshResult;
    return ['queued', 'running'].includes(result.status) ? undefined : result;
  }, 'the scoped provider proposal to complete');
  assert.equal(scopedReview.status, 'review-required', JSON.stringify(scopedReview));
  assert.deepEqual(JSON.parse(readFileSync(received, 'utf8')), { commit: first, blob, mode: 'scoped', paths: ['billing.ts'] });
  await client.call('knowledge-review', {
    ...scope, reviewId: scoped.jobId, resolution: 'accept', reviewer: 'fixture-reviewer',
    rationale: 'Reviewed the explicitly selected billing source only.',
  });
  assert.equal((await client.call('refresh-inspect', { ...scope, jobId: scoped.jobId }) as RefreshResult).status, 'completed');
  assert.equal((await client.call('knowledge-inspect', scope) as { verifiedCommit: string | null }).verifiedCommit, verifiedBeforeScoped,
    'accepting a scoped proposal does not advance the whole-repository verified marker');
  const scopedKnowledge = await client.call('knowledge-inspect', scope) as { coverage: {
    inventory: { status: string; eligibleFiles: number; totalFiles: number };
    providerInput: { status: string; sourceFiles: number };
    documentation: { status: string; citedFiles: number; totalEligibleFiles: number };
    verification: { status: string; proposedDocuments: number };
  } };
  assert.equal(scopedKnowledge.coverage.inventory.status, 'complete');
  assert.equal(scopedKnowledge.coverage.inventory.eligibleFiles, 2);
  assert.equal(scopedKnowledge.coverage.inventory.totalFiles, 2);
  assert.equal(scopedKnowledge.coverage.providerInput.status, 'partial');
  assert.equal(scopedKnowledge.coverage.documentation.status, 'partial', 'file citation counts never claim semantic documentation is complete');
  assert.equal(scopedKnowledge.coverage.documentation.totalEligibleFiles, 2);
  assert.equal(scopedKnowledge.coverage.verification.proposedDocuments, 0, 'accepted proposals stop counting as open proposals');
  assert.match(JSON.stringify(await client.call('knowledge-search', { ...scope, query: 'invoice lifecycle' })), /human-review/);

  const enqueue = () => client.call('refresh-enqueue', providerInput) as Promise<RefreshRequest>;
  async function inspect(job: RefreshRequest) {
    return await client.call('refresh-inspect', { ...scope, jobId: job.jobId }) as RefreshResult;
  }
  const terminal = (job: RefreshRequest) => waitFor(async () => {
    const result = await inspect(job);
    return ['queued', 'running'].includes(result.status) ? undefined : result;
  }, 'the provider job to reach a terminal state');

  writeFileSync(behavior, 'valid');
  const candidate = await enqueue();
  const proposal = await terminal(candidate);
  assert.equal(proposal.status, 'review-required', JSON.stringify(proposal));
  assert.equal(proposal.providerProposal?.status, 'proposed-unverified', JSON.stringify(proposal));
  assert.equal((await enqueue()).jobId, candidate.jobId, 'same-pin pending proposals do not call the provider again');
  assert.deepEqual(JSON.parse(readFileSync(received, 'utf8')), { commit: first, blob, mode: 'valid' });
  assert.ok(proposal.attempts.some(({ manifest }) => manifest?.includes(blob)), 'manifest is available after the runner exits');
  assert.doesNotMatch(JSON.stringify(proposal.attempts), /fixturePinnedBilling|fixtureSyntheticToken123456/);
  assert.equal(await client.call('refresh-inspect', { ...other, jobId: candidate.jobId }), null);
  const query = { ...scope, query: 'invoice lifecycle' };
  assert.match(JSON.stringify(await client.call('knowledge-search', query)), /Invoice lifecycle uses the billing gateway/,
    'the separately accepted scoped proposal remains searchable while the whole-repository marker is unchanged');
  const revisionDb = new Database(join(root, 'memories.sqlite'));
  const acceptedDocument = revisionDb.prepare("SELECT id,markdown FROM knowledge_sections WHERE project_id=? AND title='Billing overview'")
    .get(scope.projectId) as { id: string; markdown: string };
  revisionDb.prepare('UPDATE knowledge_sections SET markdown=? WHERE project_id=? AND id=?')
    .run(`${acceptedDocument.markdown}\nConcurrent review edit.`, scope.projectId, acceptedDocument.id);
  assert.match(JSON.stringify(await client.call('knowledge-search', { ...scope, query: 'concurrent review edit' })), /Concurrent review edit/,
    'document updates refresh the lexical index');
  await assert.rejects(client.call('knowledge-review', {
    ...scope, reviewId: candidate.jobId, resolution: 'accept', reviewer: 'fixture-reviewer',
    rationale: 'The accepted base changed concurrently.',
  }), /changed while this proposal was pending/u);
  revisionDb.prepare('UPDATE knowledge_sections SET markdown=? WHERE project_id=? AND id=?')
    .run(acceptedDocument.markdown, scope.projectId, acceptedDocument.id);
  revisionDb.close();
  await client.call('knowledge-review', {
    ...scope, reviewId: candidate.jobId, resolution: 'accept', reviewer: 'fixture-reviewer',
    rationale: 'Compared the proposed technical description against the pinned source fixture.',
  });
  const accepted = JSON.stringify(await client.call('knowledge-search', query));
  assert.match(accepted, /Invoice lifecycle uses the billing gateway/);
  assert.match(accepted, /human-review/);
  assert.equal((await client.call('knowledge-inspect', scope) as { coverage: { verification: { proposedDocuments: number } } }).coverage.verification.proposedDocuments, 0);
  const exhausted = await terminal(await enqueue());
  assert.equal(exhausted.status, 'completed', 'a subsequent same-pin refresh records that no unprocessed provider input remains');
  assert.equal(existsSync(received), true, 'the exhausted batch does not invoke the provider again');

  // Start from a different commit after accepting the initial provider result.
  writeFileSync(join(repo, 'billing.ts'), `export const fixturePinnedBilling = false;\nconst api_key = "${secret}";\n`);
  git('add', 'billing.ts');
  git('commit', '-m', 'Change the pinned billing source');
  const historical = await client.call('checkpoint-save', {
    ...task, dedupeKey: 'historical-checkpoint', summary: 'A billing decision', details: checkpointText,
    sessionAgent: 'codex', workspace: repo, coverage: { status: 'partial', notes: '' },
    sources: [{ kind: 'file', reference: 'billing.ts' }],
  }) as { id: string };
  const db = new Database(join(root, 'memories.sqlite'));
  try {
    db.pragma('foreign_keys = ON');
    const extractionJobId = 'fixture-decision-origin';
    db.prepare(`INSERT INTO extraction_jobs(id,project_id,task_id,checkpoint_id,idempotency_key,request_hash,status,created_at,updated_at)
      VALUES(?,?,?,?,'fixture','fixture','completed','2026-01-01','2026-01-01')`)
      .run(extractionJobId, scope.projectId, task.taskId, historical.id);
    db.prepare(`INSERT INTO extraction_proposals(id,project_id,task_id,job_id,checkpoint_id,payload,created_at)
      VALUES(?,?,?,?,?,?,'2026-01-01')`)
      .run(decisionProposalId, scope.projectId, task.taskId, extractionJobId, historical.id, JSON.stringify({
        checkpointId: historical.id, status: 'proposed-unverified', uncertainties: [],
        claims: [{ kind: 'decision', text: decisionText, epistemicStatus: 'reported', sourceReferences: ['billing.ts'], uncertainty: null }],
      }));
  } finally { db.close(); }
  writeFileSync(behavior, 'forged');
  const forged = await terminal(await enqueue());
  assert.deepEqual(JSON.parse(readFileSync(received, 'utf8')), {
    commit: git('rev-parse', 'HEAD'), blob: git('rev-parse', 'HEAD:billing.ts'), mode: 'forged',
  }, 'the source-only request reached the fixture without the seeded historical proposal');
  assert.equal(forged.status, 'review-required', JSON.stringify(forged));
  assert.ok(!forged.providerProposal, 'out-of-manifest lines never become a stored proposal');
  async function verifiedCommit() {
    return (await client.call('knowledge-inspect', scope) as { verifiedCommit: string | null }).verifiedCommit;
  }
  assert.equal(await verifiedCommit(), first, 'forged output preserves the accepted commit');

  await configure(true);
  await assert.rejects(client.call('refresh-retry', { ...scope, jobId: forged.jobId }), /consent changed/i,
    'an earlier failed proposal cannot retry under a changed project data-category grant');
  writeFileSync(behavior, 'semantic');
  const reconciled = await terminal(await enqueue());
  assert.equal(reconciled.status, 'review-required', JSON.stringify(reconciled));
  assert.deepEqual(reconciled.providerProposal?.observations.map(({ proposalId }) => proposalId), [decisionProposalId]);
  assert.match(reconciled.providerProposal?.observations[0]?.explanation ?? '', /may conflict/);
  assert.doesNotMatch(JSON.stringify(reconciled.attempts), /Historically the billing service/);
  await client.call('knowledge-review', {
    ...scope, reviewId: reconciled.jobId, resolution: 'accept', reviewer: 'fixture-reviewer',
    rationale: 'Reviewed the changed billing source and its historical decision observation.',
  });
  const verifiedAfterSemantic = await verifiedCommit();
  assert.ok(verifiedAfterSemantic && verifiedAfterSemantic !== first);

  const modulePaths = Array.from({ length: 20 }, (_, index) => `module-${String(index).padStart(3, '0')}.ts`);
  for (const [index, path] of modulePaths.entries()) writeFileSync(join(repo, path), `export const fixtureModule${index} = ${index};\n`);
  writeFileSync(join(repo, 'a-token.ts'), 'export const fixtureUnshared = true;\n');
  git('add', ...modulePaths, 'a-token.ts');
  git('commit', '-m', 'Add bounded provider modules');
  writeFileSync(behavior, 'multi-batch');
  const covered = new Set<string>();
  for (let batch = 0; batch < 3 && covered.size < modulePaths.length; batch += 1) {
    const request = await client.call('refresh-enqueue', { ...providerInput, paths: modulePaths }) as RefreshRequest;
    const review = await terminal(request);
    assert.equal(review.status, 'review-required', JSON.stringify(review));
    const manifest = JSON.parse(review.attempts.find(({ manifest }) => manifest)?.manifest ?? '{}') as { batchPaths?: string[]; omittedPaths?: string[]; deferredPaths?: string[] };
    assert.ok(manifest.batchPaths?.length && manifest.batchPaths.length <= 16);
    assert.deepEqual(manifest.omittedPaths, []);
    for (const path of manifest.batchPaths) assert.ok(!covered.has(path), `batch repeated ${path}`);
    manifest.batchPaths.forEach((path) => covered.add(path));
    await client.call('knowledge-review', {
      ...scope, reviewId: request.jobId, resolution: 'accept', reviewer: 'fixture-reviewer',
      rationale: `Reviewed bounded explicit-source batch ${batch + 1}.`,
    });
    assert.equal((await inspect(request)).status, 'completed');
  }
  assert.equal(covered.size, modulePaths.length, 'repeated refreshes advance across the same explicit path scope');
  assert.equal((await client.call('knowledge-inspect', scope) as { verifiedCommit: string | null }).verifiedCommit, verifiedAfterSemantic,
    'accepting scoped batches never advances the whole-repository verified marker');

  const irrelevantDb = new Database(join(root, 'memories.sqlite'));
  const architectureBlob = git('rev-parse', 'HEAD:architecture.ts');
  const architectureCitation = { commit: git('rev-parse', 'HEAD'), path: 'architecture.ts', blob: architectureBlob };
  const filler = irrelevantDb.prepare(`INSERT INTO knowledge_sections(project_id,id,document_key,title,parent_id,source_paths,category,markdown,citation,review_evidence)
    VALUES(?,?,?,?,?,?,?,?,?,?)`);
  for (let index = 0; index < 30; index += 1) {
    const key = `irrelevant-topic-${String(index).padStart(2, '0')}`;
    filler.run(scope.projectId, key, key, key, null, JSON.stringify(['architecture.ts']), 'architecture',
      `### ${key}\n\nUnrelated accepted topic.`, JSON.stringify(architectureCitation),
      JSON.stringify({ method: 'human-review', reviewer: 'fixture-reviewer', rationale: 'Fixture seed.', jobId: `seed-${index}`,
        citations: [{ ...architectureCitation, startLine: 1, endLine: 1 }] }));
  }
  irrelevantDb.close();

  writeFileSync(join(repo, 'module-000.ts'), 'export const fixtureModule0 = 100;\n');
  symlinkSync('module-001.ts', join(repo, 'unsupported.ts'));
  git('add', 'module-000.ts', 'unsupported.ts');
  git('commit', '-m', 'Change one module and add unsupported path');
  const unscopedCovered = new Set<string>();
  for (let batch = 0; batch < 2; batch += 1) {
    const request = await enqueue();
    const review = await terminal(request);
    assert.equal(review.status, 'review-required', JSON.stringify(review));
    const manifest = JSON.parse(review.attempts.find(({ manifest }) => manifest)?.manifest ?? '{}') as {
      batchPaths?: string[]; omittedPaths?: string[]; deferredPaths?: string[]; existingDocuments?: Array<{ documentKey: string }>;
    };
    assert.ok(manifest.batchPaths?.length);
    if (batch === 0) {
      assert.ok(manifest.batchPaths.includes('a-token.ts'));
      assert.deepEqual(manifest.omittedPaths, ['a-token.ts'], 'a path excluded from provider input does not block eligible later paths');
      assert.deepEqual(manifest.deferredPaths, [], 'terminally ineligible paths are not marked budget-deferred');
      assert.ok(manifest.batchPaths.includes('module-000.ts'));
      assert.ok(manifest.existingDocuments?.some(({ documentKey }) => documentKey === 'module-overview'),
        'reconciliation considers the relevant document even after 30 unrelated topics');
      assert.ok(manifest.existingDocuments?.every(({ documentKey }) => !documentKey.startsWith('irrelevant-topic-')),
        'unrelated accepted topics do not crowd relevant keys out of the bounded review index');
    } else assert.ok(!manifest.batchPaths.includes('a-token.ts'), 'accepted omission receipt advances past the ineligible path');
    manifest.batchPaths.forEach((path) => unscopedCovered.add(path));
    if (batch === 0) {
      const replacement = review.providerProposal?.sections?.find(({ documentKey }) => documentKey === 'module-overview') as {
        previous?: { markdown: string; omittedSourcePaths: string[] };
      } | undefined;
      assert.equal(replacement?.previous?.markdown, '### module-000.ts\n\nCross-file module overview from two source files.', JSON.stringify(review));
      assert.ok(replacement?.previous?.omittedSourcePaths.includes('module-001.ts'),
        'the review makes the previously cited cross-file evidence that is not in the replacement visible');
      const reviewCard = (await client.call('knowledge-inspect', scope) as { reviews: Array<{ id: string; providerProposal: string | null }> }).reviews
        .find(({ id }) => id === request.jobId);
      assert.ok(JSON.parse(reviewCard?.providerProposal ?? '{}').sections[0]?.previous,
        'the browser review payload carries the prior accepted version for side-by-side inspection');
    }
    await client.call('knowledge-review', {
      ...scope, reviewId: request.jobId, resolution: 'accept', reviewer: 'fixture-reviewer',
      rationale: `Reviewed incremental repository batch ${batch + 1}.`,
    });
    assert.equal((await inspect(request)).status, 'completed');
  }
  assert.ok(unscopedCovered.has('module-000.ts'));
  const beforeExhausted = readFileSync(received, 'utf8');
  const exhaustedPartial = await terminal(await enqueue());
  assert.equal(exhaustedPartial.status, 'completed', JSON.stringify(exhaustedPartial));
  assert.match(exhaustedPartial.error ?? '', /Evidence coverage is partial/u);
  assert.equal(readFileSync(received, 'utf8'), beforeExhausted, 'the partial terminal batch does not invoke the provider again');
  assert.equal(await verifiedCommit(), verifiedAfterSemantic, 'partial inventory batches do not advance the verified inventory marker');
  assert.match(JSON.stringify(await client.call('task-load', task)), new RegExp(historical.id));

  const budgetPaths = Array.from({ length: 16 }, (_, index) => `budget-${String(index).padStart(3, '0')}.ts`);
  for (const [index, path] of budgetPaths.entries()) {
    writeFileSync(join(repo, path), `export const fixtureBudgetModule${index} = ${index};\nexport const payload = '${'x'.repeat(2_200)}';\n`);
  }
  git('add', ...budgetPaths);
  git('commit', '-m', 'Add provider input budget fixture');
  writeFileSync(behavior, 'budget-batch');
  const budgetCovered = new Set<string>();
  let previousDeferred = new Set<string>();
  for (let batch = 0; batch < 4 && budgetCovered.size < budgetPaths.length; batch += 1) {
    const request = await client.call('refresh-enqueue', { ...providerInput, paths: budgetPaths }) as RefreshRequest;
    const review = await terminal(request);
    assert.equal(review.status, 'review-required', JSON.stringify(review));
    const manifest = JSON.parse(review.attempts.find(({ manifest }) => manifest)?.manifest ?? '{}') as {
      batchPaths?: string[]; omittedPaths?: string[]; deferredPaths?: string[]; sources?: Array<{ path: string }>;
    };
    const actuallySent = (JSON.parse(readFileSync(received, 'utf8')) as { paths: string[] }).paths;
    assert.deepEqual(actuallySent, manifest.sources?.map(({ path }) => path), 'the manifest records the paths actually sent to the provider');
    assert.ok(manifest.batchPaths?.length);
    assert.ok(manifest.sources?.length);
    const deferredPaths = manifest.deferredPaths ?? [];
    assert.deepEqual(deferredPaths, manifest.omittedPaths,
      'these files have eligible excerpts and are deferred only because the current input is full');
    if (batch === 0) assert.ok(deferredPaths.length > 0, 'the first batch must defer eligible source files');
    else assert.ok(manifest.sources.some(({ path }) => previousDeferred.has(path)),
      'a previously deferred eligible path must reach a later provider input');
    for (const { path } of manifest.sources) {
      assert.ok(!budgetCovered.has(path), `provider input repeated already supplied path ${path}`);
      budgetCovered.add(path);
    }
    previousDeferred = new Set(deferredPaths);
    await client.call('knowledge-review', {
      ...scope, reviewId: request.jobId, resolution: 'accept', reviewer: 'fixture-reviewer',
      rationale: `Reviewed provider-input-budget batch ${batch + 1}.`,
    });
    assert.equal((await inspect(request)).status, 'completed');
  }
  assert.deepEqual([...budgetCovered].sort(), budgetPaths.slice().sort(),
    'repeated accepted batches eventually supply every eligible explicit path despite the per-call byte limit');

  writeFileSync(behavior, 'block');
  const running = await client.call('refresh-enqueue', { ...providerInput, paths: ['billing.ts'] }) as RefreshRequest;
  await waitFor(async () => {
    const current = JSON.parse(readFileSync(received, 'utf8')) as { mode: string };
    return current.mode === 'block' ? current : undefined;
  }, 'the blocked provider fixture to receive its input');
  await client.call('refresh-provider-disable', other);
  assert.equal((await inspect(running)).status, 'running', 'revoking another project does not revoke this grant');
  await client.call('refresh-provider-configure', { ...other, provider: 'codex-cli', consentCategories: ['pinned-repository-source'] });
  const queuedOtherProject = await client.call('refresh-enqueue', { ...other, mode: 'provider' }) as RefreshRequest;
  assert.equal((await client.call('refresh-inspect', { ...other, jobId: queuedOtherProject.jobId }) as RefreshResult).status, 'queued');
  await client.call('executor-configure', {
    provider: 'codex-cli', model: 'replacement-global-model', consentCategories: [], enabled: true,
  });
  const revoked = await terminal(running);
  assert.equal(revoked.status, 'review-required', JSON.stringify(revoked));
  assert.ok(!revoked.providerProposal, 'a revoked attempt never contributes content');
  assert.equal((await client.call('refresh-inspect', { ...other, jobId: queuedOtherProject.jobId }) as RefreshResult).status, 'review-required',
    'a global model change invalidates queued provider work across projects');
  await assert.rejects(client.call('refresh-enqueue', providerInput), /consent|authorize|provider/i);
  await assert.rejects(client.call('refresh-enqueue', { ...other, mode: 'provider' }), /consent|authorize|provider/i);
  await assert.rejects(client.call('refresh-provider-configure', {
    ...scope, provider: 'codex-cli', model: 'fixture-repository-model', consentCategories: ['pinned-repository-source'],
  }), /globally configured/i);

  await client.call('executor-disable');
  await assert.rejects(client.call('refresh-provider-configure', {
    ...scope, provider: 'codex-cli', consentCategories: ['pinned-repository-source'],
  }), /global Codex/i);

  // Kill the owning core after the same isolated executor actually receives the prompt.
  await client.call('executor-configure', {
    provider: 'codex-cli', model: 'replacement-global-model', consentCategories: [], enabled: true,
  });
  await configure(true, 'replacement-global-model');
  writeFileSync(behavior, 'crash');
  const interrupted = await client.call('refresh-enqueue', { ...providerInput, paths: ['billing.ts'] }) as RefreshRequest;
  const { pid: providerPid } = await waitFor(async () => {
    const current = JSON.parse(readFileSync(received, 'utf8')) as { mode: string; pid?: number };
    return current.mode === 'crash' && current.pid ? { pid: current.pid } : undefined;
  }, 'the crash fixture to receive its input');
  const originalCore = client.identity;
  assert.ok(originalCore);
  process.kill(originalCore.pid, 'SIGKILL');
  client.close();
  client = new SharedCoreClient(root);
  await client.connect();
  assert.notEqual(client.identity?.coreId, originalCore.coreId);
  const recovered = await terminal(interrupted);
  assert.equal(recovered.status, 'review-required', JSON.stringify(recovered));
  assert.ok(!recovered.providerProposal, 'core restart never publishes or automatically reruns an interrupted provider attempt');
  assert.equal(await verifiedCommit(), verifiedAfterSemantic);
  await waitFor(async () => {
    try {
      const stat = readFileSync(`/proc/${providerPid}/stat`, 'utf8');
      if (stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/)[0] === 'Z') return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
      throw error;
    }
    return undefined;
  }, 'orphaned provider process cleanup');

  writeFileSync(behavior, 'multi-batch');
  const staleProposal = await terminal(await client.call('refresh-enqueue', {
    ...scope, mode: 'provider', paths: ['module-002.ts'],
  }) as RefreshRequest);
  assert.equal(staleProposal.status, 'review-required', JSON.stringify(staleProposal));
  await client.call('refresh-configure', { ...scope, branch: 'other-project' });
  const staleReview = await client.call('refresh-inspect', { ...scope, jobId: staleProposal.jobId }) as {
    providerProposal?: { coverage?: { inventory: { status: string; omissions: string[] } } };
  } | null;
  const staleCoverage = staleReview?.providerProposal?.coverage;
  assert.equal(staleCoverage?.inventory.status, 'partial');
  assert.ok(staleCoverage?.inventory.omissions.some((note) => /last verified branch/u.test(note)));

  const moved = `${repo}-moved`;
  renameSync(repo, moved);
  symlinkSync(moved, repo, 'dir');
  await assert.rejects(enqueue(), /canonical|identity|consent/i);
});
