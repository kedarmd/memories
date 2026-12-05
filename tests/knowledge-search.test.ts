import assert from 'node:assert/strict';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { searchKnowledge } from '../src/knowledge-search.ts';

test('knowledge search applies scope, lifecycle, freshness and lexical relevance', () => {
  const db = new Database(':memory:');
  try {
    db.exec(`
      CREATE TABLE projects(id TEXT PRIMARY KEY);
      INSERT INTO projects VALUES ('mine'), ('other');
      CREATE TABLE tasks(project_id TEXT, id TEXT);
      INSERT INTO tasks VALUES ('mine','payments'), ('mine','shipping'), ('other','private');
      CREATE TABLE knowledge_projects(project_id TEXT, branch TEXT, verified_branch TEXT, verified_commit TEXT);
      INSERT INTO knowledge_projects VALUES ('mine','main','main','pinned');
      CREATE TABLE knowledge_sections(project_id TEXT, id TEXT, category TEXT, markdown TEXT, citation TEXT, review_evidence TEXT);
      CREATE TABLE knowledge_inventory(project_id TEXT, path TEXT, category TEXT, markdown TEXT, citation TEXT);
      CREATE VIRTUAL TABLE knowledge_fts USING fts5(project_id UNINDEXED, section_id UNINDEXED, markdown, tokenize='porter unicode61');
      CREATE VIRTUAL TABLE knowledge_inventory_fts USING fts5(project_id UNINDEXED, path UNINDEXED, markdown, tokenize='porter unicode61');
      CREATE TABLE checkpoints(id TEXT, project_id TEXT, task_id TEXT, status TEXT, summary TEXT, details TEXT, coverage TEXT, sources TEXT, created_at TEXT);
      CREATE VIRTUAL TABLE knowledge_task_fts USING fts5(checkpoint_id UNINDEXED, summary, details, tokenize='porter unicode61');
    `);
    const addSection = (project: string, id: string, markdown: string, commit = 'pinned') => {
      const citation = JSON.stringify({ commit, path: 'src/payments.ts', blob: 'fixture-blob' });
      db.prepare('INSERT INTO knowledge_sections(project_id,id,category,markdown,citation) VALUES (?, ?, ?, ?, ?)').run(project, id, 'modules', markdown, citation);
      db.prepare('INSERT INTO knowledge_fts VALUES (?, ?, ?)').run(project, id, markdown);
    };
    addSection('mine', 'refund', 'Payment refunds are settled through the card ledger.');
    addSection('mine', 'duplicate', 'Payment refunds are settled through the card ledger.');
    addSection('mine', 'terrain-doc', 'Terrain generation uses a shared height function and samples a spawn point.');
    addSection('mine', 'stale', 'Refund routing rules.', 'older');
    addSection('mine', 'boilerplate', 'Tracked source at the cited Git commit. Lexical observations from the committed file.');
    addSection('other', 'refund', 'Refund routing belongs to a private project.');
    const observation = 'Deterministic source observation for the terrain generator entry point.';
    db.prepare('INSERT INTO knowledge_inventory VALUES (?, ?, ?, ?, ?)').run('mine', 'src/world.ts', 'modules', observation, JSON.stringify({ commit: 'pinned', path: 'src/world.ts', blob: 'inventory-blob' }));
    db.prepare('INSERT INTO knowledge_inventory_fts VALUES (?, ?, ?)').run('mine', 'src/world.ts', observation);
    db.prepare('INSERT INTO knowledge_fts VALUES (?, ?, ?)').run('mine', 'removed', 'Old refund provider.');
    const addCheckpoint = (id: string, projectId: string, taskId: string, summary: string, createdAt: string) => {
      db.prepare('INSERT INTO checkpoints VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        id, projectId, taskId, 'saved', summary, 'Fixture details', '{"status":"partial"}',
        '[{"reference":"src/payments.ts","kind":"file","verification":"unverified"}]', createdAt,
      );
      db.prepare('INSERT INTO knowledge_task_fts VALUES (?, ?, ?)').run(id, summary, 'Fixture details');
    };
    addCheckpoint('old', 'mine', 'payments', 'Historical refund estimate', '2026-01-01');
    addCheckpoint('latest', 'mine', 'payments', 'Current refund experiment', '2026-02-01');
    addCheckpoint('shipping', 'mine', 'shipping', 'Unrelated refund tracker', '2026-03-01');
    addCheckpoint('private', 'other', 'private', 'Private refund tracker', '2026-03-01');

    const request = { projectId: 'mine', taskId: 'payments', query: 'Where does refunding happen?' };
    const fresh = searchKnowledge(db, request, 'pinned');
    assert.equal(fresh.freshness, 'at-observed-primary');
    assert.deepEqual(fresh.matches.map((match) => match.id).sort(), ['duplicate', 'latest', 'old', 'stale']);
    const currentCheckpoint = fresh.matches.find((match) => match.kind === 'task-checkpoint');
    assert.equal(currentCheckpoint?.verification, 'caller-reported-unverified');
    assert.equal(currentCheckpoint?.citations.length, 1);
    const stale = fresh.matches.find((match) => match.kind === 'project-section' && match.id === 'stale');
    assert.equal(stale?.kind === 'project-section' && stale.freshness, 'citation-commit-mismatch');
    assert.deepEqual(searchKnowledge(db, request, 'pinned'), fresh);
    assert.equal(searchKnowledge(db, request, 'later').freshness, 'primary-ref-moved');
    assert.equal(searchKnowledge(db, request, null).freshness, 'primary-ref-unavailable');
    assert.ok(searchKnowledge(db, { ...request, history: false }).matches.some((match) => match.id === 'old'));
    assert.ok(searchKnowledge(db, { projectId: 'mine', query: 'Settling a card' }).matches.some((match) => match.id === 'duplicate'));
    assert.deepEqual(searchKnowledge(db, { ...request, query: 'the OR and ???' }).matches, []);
    assert.deepEqual(searchKnowledge(db, { ...request, query: 'frobnicator' }).matches, []);
    assert.deepEqual(searchKnowledge(db, { ...request, query: 'Where can I find the tracked source commit?' }).matches, []);
    assert.deepEqual(searchKnowledge(db, { ...request, query: 'observed' }).matches, []);
    const terrainResults = searchKnowledge(db, { projectId: 'mine', query: 'terrain generator' }, 'pinned').matches;
    const sourceMatch = terrainResults.find((match) => match.kind === 'source-observation');
    assert.equal(terrainResults[0]?.kind, 'project-section', 'accepted documentation ranks before raw observations when both match');
    assert.equal(sourceMatch?.kind, 'source-observation');
    assert.equal(sourceMatch?.verification, 'deterministic-source-observation');
    assert.throws(() => searchKnowledge(db, { ...request, taskId: 'private' }), /scope/);
    addSection('mine', 'reviewed', 'Invoice settlement window.');
    const reviewEvidence = { method: 'human-review', reviewer: 'Fixture owner', rationale: 'Checked both source ranges.', jobId: 'review-job', citations: [
      { path: 'src/invoice.ts', blob: 'a'.repeat(40), commit: 'pinned', startLine: 4, endLine: 7 },
      { path: 'src/ledger.ts', blob: 'b'.repeat(40), commit: 'pinned', startLine: 20, endLine: 24 },
    ] };
    db.prepare("UPDATE knowledge_sections SET review_evidence=? WHERE id='reviewed'").run(JSON.stringify(reviewEvidence));
    const reviewedQuery = { projectId: 'mine', query: 'invoice window' };
    assert.equal(searchKnowledge(db, reviewedQuery, 'pinned').matches[0]?.verification, 'human-review');
    const reviewedHit = searchKnowledge(db, reviewedQuery, 'pinned').matches[0];
    assert.equal(reviewedHit?.kind === 'project-section' && reviewedHit.reviewEvidence?.reviewer, 'Fixture owner');
    assert.deepEqual(reviewedHit?.kind === 'project-section' && reviewedHit.citations?.map(({ path, startLine, endLine }) => [path, startLine, endLine]), [
      ['src/invoice.ts', 4, 7], ['src/ledger.ts', 20, 24],
    ]);
    const movedReviewed = searchKnowledge(db, reviewedQuery, 'moved').matches[0];
    assert.equal(movedReviewed?.verification, 'human-review');
    assert.equal(movedReviewed?.kind === 'project-section' && movedReviewed.freshness, 'primary-ref-moved');
    const uncheckedReviewed = searchKnowledge(db, reviewedQuery, null).matches[0];
    assert.equal(uncheckedReviewed?.verification, 'human-review');
    assert.equal(uncheckedReviewed?.kind === 'project-section' && uncheckedReviewed.freshness, 'primary-ref-unchecked');

    db.prepare("UPDATE knowledge_projects SET branch='trunk'").run();
    assert.equal(searchKnowledge(db, request, 'pinned').freshness, 'primary-branch-changed');
  } finally {
    db.close();
  }
});

test('knowledge search limits result count and context bytes', () => {
  const db = new Database(':memory:');
  try {
    db.exec(`
      CREATE TABLE projects(id TEXT PRIMARY KEY);
      INSERT INTO projects VALUES ('mine');
      CREATE TABLE knowledge_projects(project_id TEXT, branch TEXT, verified_branch TEXT, verified_commit TEXT);
      CREATE TABLE knowledge_sections(project_id TEXT, id TEXT, category TEXT, markdown TEXT, citation TEXT, review_evidence TEXT);
      CREATE VIRTUAL TABLE knowledge_fts USING fts5(project_id UNINDEXED, section_id UNINDEXED, markdown);
    `);
    for (let index = 0; index < 25; index += 1) {
      const id = String(index);
      const markdown = `refund ${'é'.repeat(900)} ${id}`;
      db.prepare('INSERT INTO knowledge_sections(project_id,id,category,markdown,citation) VALUES (?, ?, ?, ?, ?)').run('mine', id, 'modules', markdown, '{}');
      db.prepare('INSERT INTO knowledge_fts VALUES (?, ?, ?)').run('mine', id, markdown);
    }
    const result = searchKnowledge(db, { projectId: 'mine', query: 'refund' });
    assert.equal(result.truncated, true);
    assert.ok(result.matches.length > 0 && result.matches.length <= 8);
    assert.ok(Buffer.byteLength(JSON.stringify(result.matches)) <= 12_000);
  } finally {
    db.close();
  }
});
