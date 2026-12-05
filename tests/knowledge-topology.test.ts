import assert from 'node:assert/strict';
import test from 'node:test';
import { deriveAnalysisGroups, nextAnalysisBatch } from '../src/knowledge-topology.ts';

test('analysis grouping uses language-agnostic path metadata without publishing directory labels', () => {
  const groups = deriveAnalysisGroups([
    'README.md', 'src/main.ts', 'src/player/Avatar.ts', 'src/player/movement.ts',
    'src/world/createWorld.ts', 'src/world/terrain.ts', 'packages/physics/package.json',
    'packages/physics/src/step.rs', 'packages/physics/src/tests.rs',
  ]);
  assert.deepEqual(groups.map((group) => group.paths), [
    ['README.md'], ['packages/physics/package.json', 'packages/physics/src/step.rs', 'packages/physics/src/tests.rs'],
    ['src/main.ts'], ['src/player/Avatar.ts', 'src/player/movement.ts'], ['src/world/createWorld.ts', 'src/world/terrain.ts'],
  ]);
  assert.ok(groups.every(({ id }) => /^group_[a-f0-9]{16}$/u.test(id)));
});

test('next analysis batch is deterministic, bounded, and leaves later source paths for a subsequent refresh', () => {
  const groups = deriveAnalysisGroups([
    ...Array.from({ length: 10 }, (_, index) => `src/a/file-${index}.ts`),
    ...Array.from({ length: 10 }, (_, index) => `src/b/file-${index}.ts`),
    'src/c/file.ts',
  ]);
  const first = nextAnalysisBatch(groups, new Set(), 2, 7);
  assert.equal(first.length, 1);
  assert.equal(first[0]?.paths.length, 7);
  const supplied = new Set(first.flatMap(({ paths }) => paths));
  const second = nextAnalysisBatch(groups, supplied, 2, 7);
  assert.equal(second.reduce((count, group) => count + group.paths.length, 0), 7);
  assert.ok(second.flatMap(({ paths }) => paths).every((path) => !supplied.has(path)));
  const third = nextAnalysisBatch(groups, new Set([...supplied, ...second.flatMap(({ paths }) => paths)]), 2, 7);
  assert.equal(third.reduce((count, group) => count + group.paths.length, 0), 7);
  assert.equal(new Set([...supplied, ...second.flatMap(({ paths }) => paths), ...third.flatMap(({ paths }) => paths)]).size, 21);
});
