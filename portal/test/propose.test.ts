import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseEpicMap, checkEpicMap } from '../src/epicmap/validate.ts';
import { parseGroomingItem } from '../src/grooming/item.ts';
import { parsePrd } from '../src/grooming/prd.ts';
import { formatProposal, presentProposal, proposeFromPrd } from '../src/grooming/propose.ts';

const prdMd = readFileSync(new URL('../../process/templates/examples/prd.example.md', import.meta.url), 'utf8');
const multiMd = readFileSync(new URL('../../process/templates/examples/prd-multi.example.md', import.meta.url), 'utf8');
const skillYaml = readFileSync(new URL('../../skills/archie-groom/skill.yaml', import.meta.url), 'utf8');
const skillMd = readFileSync(new URL('../../skills/archie-groom/SKILL.md', import.meta.url), 'utf8');

test('a structured PRD parses with outcomes and capabilities', () => {
  const prd = parsePrd(prdMd);
  assert.equal(prd.product, 'widget-shop');
  assert.equal(prd.outcomes.length, 1);
  assert.equal(prd.outcomes[0]!.capabilities.length, 3);
});

test('Archie proposes one epic and a valid epic map from a single-outcome PRD', () => {
  const proposal = proposeFromPrd(prdMd);
  assert.equal(proposal.status, 'proposed');
  assert.equal(proposal.initiative, null);
  assert.equal(proposal.epics.length, 1);
  assert.equal(proposal.maps.length, 1);
  assert.match(proposal.packet, /^FLEET-PROPOSAL v1\nstatus: proposed/);
  assert.match(proposal.packet, /sent_to: product, design, engineering/);
  assert.doesNotMatch(proposal.packet, /status: approved/);
  assert.doesNotMatch(proposal.epics[0]!.markdown, /epic-map:approved/);

  const epic = parseGroomingItem(proposal.epics[0]!.markdown);
  assert.equal(epic.level, 'epic');
  assert.match(epic.outcome ?? '', /without contacting support/);
  assert.deepEqual(epic.stories, ['#2', '#3', '#4']);

  const map = parseEpicMap(proposal.maps[0]!.yaml);
  const checked = checkEpicMap(map, epic.stories);
  assert.equal(checked.ok, true, checked.errors.join('; '));
  assert.equal(map.slices.length, 3);
  assert.equal(map.phases.length, 2);
  assert.match(proposal.maps[0]!.svg, /<svg/);
  assert.match(proposal.maps[0]!.md, /slices \(demos\)/);
});

test('two outcomes become two epics, two maps, and an informational Initiative', () => {
  const proposal = proposeFromPrd(multiMd);
  assert.equal(proposal.epics.length, 2);
  assert.equal(proposal.maps.length, 2);
  assert.ok(proposal.initiative);
  assert.equal(proposal.initiative!.title, 'Self-serve orders and saved addresses');
  assert.deepEqual(proposal.initiative!.epics, [1, 4]);
  assert.match(proposal.packet, /initiative: Self-serve orders and saved addresses/);
  for (const map of proposal.maps) {
    const parsed = parseEpicMap(map.yaml);
    const checked = checkEpicMap(parsed, parsed.stories);
    assert.equal(checked.ok, true, checked.errors.join('; '));
  }
});

test('proposed epics and maps are presented through each role view', () => {
  const proposal = proposeFromPrd(prdMd);
  const views = presentProposal(proposal);
  const productEpic = views.find((v) => v.role === 'product' && v.level === 'epic');
  const designEpic = views.find((v) => v.role === 'design' && v.level === 'epic');
  const engineeringEpic = views.find((v) => v.role === 'engineering' && v.level === 'epic');
  const productMap = views.find((v) => v.role === 'product' && v.level === 'epic_map');
  const designMap = views.find((v) => v.role === 'design' && v.level === 'epic_map');
  const engineeringMap = views.find((v) => v.role === 'engineering' && v.level === 'epic_map');
  assert.ok(productEpic && designEpic && engineeringEpic && productMap && designMap && engineeringMap);
  assert.match(productEpic!.text, /without contacting support/);
  assert.match(productEpic!.text, /In scope/);
  assert.match(productEpic!.text, /Engineering summary/);
  assert.doesNotMatch(productEpic!.text, /## Architecture/);
  assert.match(designEpic!.text, /demo lines|user-facing|account page/i);
  assert.match(engineeringEpic!.text, /## Architecture/);
  assert.match(engineeringEpic!.text, /## Security and authorization/);
  assert.match(productMap!.text, /Working at end of each phase/);
  assert.match(designMap!.text, /Demo 2/);
  assert.match(engineeringMap!.text, /depends on api/);
  assert.notEqual(productEpic!.text, designEpic!.text);
  assert.notEqual(designMap!.text, engineeringMap!.text);
});

test('a PRD with no outcome is refused', () => {
  assert.throws(() => proposeFromPrd(prdMd.replace(/outcomes:[\s\S]*?(?=---\n\n# PRD)/, 'outcomes: []\n')), (err: unknown) => {
    assert.equal((err as { code?: string }).code, 'prd_invalid');
    return true;
  });
});

test('a secret-shaped PRD is refused and the secret is not echoed', () => {
  const secret = prdMd.replace('widget-shop', 'widget-shop').replace(
    'Order cancellation',
    'token ghp_abcdefghijklmnopqrstuvwxyz1234',
  );
  assert.throws(() => proposeFromPrd(secret), (err: unknown) => {
    assert.equal((err as { code?: string }).code, 'secret_rejected');
    assert.doesNotMatch(String(err), /ghp_/);
    return true;
  });
});

test('a capability cycle is refused', () => {
  const cyclic = prdMd.replace('depends_on: []\n        user_facing: false', 'depends_on: [reord]\n        user_facing: false');
  assert.throws(() => proposeFromPrd(cyclic), (err: unknown) => {
    assert.equal((err as { code?: string }).code, 'prd_invalid');
    assert.match(String(err), /cycle/);
    return true;
  });
});

test('the archie-groom skill pack proposes and never approves', () => {
  assert.match(skillYaml, /^id: archie-groom$/m);
  assert.match(skillYaml, /status is proposed; never approved/);
  assert.match(skillYaml, /Archie never approves a proposal/);
  assert.match(skillMd, /Never approve your own proposal/);
  assert.match(skillMd, /role views/);
});

test('CLI propose prints the packet and a role view; --out writes proposed files', () => {
  const cli = fileURLToPath(new URL('../src/grooming/cli.ts', import.meta.url));
  const prdPath = fileURLToPath(new URL('../../process/templates/examples/prd.example.md', import.meta.url));
  const out = mkdtempSync(join(tmpdir(), 'archie-prd-'));
  const run = spawnSync(process.execPath, [cli, 'propose', prdPath, '--role', 'product', '--out', out], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /FLEET-PROPOSAL v1/);
  assert.match(run.stdout, /status: proposed/);
  assert.match(run.stdout, /product view of epic #1/);
  assert.match(run.stdout, /product view of epic_map #1/);
  assert.doesNotMatch(run.stdout, /design view of/);
  assert.doesNotMatch(run.stdout, /status: approved/);
  assert.equal(existsSync(join(out, 'proposal.md')), true);
  assert.equal(existsSync(join(out, 'epics', 'epic-1.md')), true);
  assert.equal(existsSync(join(out, 'maps', 'epic-1.yaml')), true);
  assert.equal(existsSync(join(out, 'maps', 'epic-1.svg')), true);
  assert.match(readFileSync(join(out, 'proposal.md'), 'utf8'), /status: proposed/);

  const all = spawnSync(process.execPath, [cli, 'propose', prdPath], { encoding: 'utf8' });
  assert.equal(all.status, 0, all.stderr);
  assert.match(all.stdout, /product view of epic #1/);
  assert.match(all.stdout, /design view of epic #1/);
  assert.match(all.stdout, /engineering view of epic #1/);
});

test('formatProposal includes the packet, artifacts, and views', () => {
  const text = formatProposal(proposeFromPrd(prdMd), 'engineering');
  assert.match(text, /FLEET-PROPOSAL v1/);
  assert.match(text, /proposed epic #1/);
  assert.match(text, /engineering view of epic #1/);
  assert.match(text, /engineering view of epic_map #1/);
});
