// access/create-board.ts: a try that stopped part way is finished on the next try, without a second board.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { StandaloneBoardCreator } from '../../access/create-board.ts';
import type { GitHubFetch } from '../../access/http.ts';
import type { TokenBroker } from '../../access/interface.ts';

interface Board { id: string; number: number; title: string; linked: string[]; items: number; columnSets: number; options?: Array<{ name: string }> }

function fakeGitHub(failures: Record<string, number>) {
  const boards: Board[] = [{ id: 'TEMPLATE', number: 1, title: 'Widgets', linked: [], items: 0, columnSets: 0 }];
  const fetchFn: GitHubFetch = async (_url, init) => {
    const { query: q, variables: v } = JSON.parse(init.body!) as { query: string; variables: Record<string, any> };
    const answer = (data: unknown, errors?: unknown) => ({ ok: true, status: 200, json: async () => ({ data, errors }) });
    const step = ['createProjectV2', 'copyProjectV2', 'updateProjectV2Field', 'linkProjectV2ToRepository'].find((s) => q.includes(s));
    if (step && (failures[step] ?? 0) > 0) { failures[step]! -= 1; return answer(null, [{ message: 'try later' }]); }
    if (q.includes('projectsV2(')) return answer({ organization: { projectsV2: { nodes: boards.map((b) => ({
      id: b.id, number: b.number, title: b.title, url: `u/${b.number}`, closed: false, items: { totalCount: b.items }, repositories: { nodes: b.linked.map((id) => ({ id })) },
    })) } } });
    if (q.includes('projectV2(number')) return answer({ organization: { projectV2: { id: 'TEMPLATE' } } });
    if (q.includes('organization(login:$l){id}')) return answer({ organization: { id: 'ORG' } });
    if (step === 'createProjectV2' || step === 'copyProjectV2') {
      const b = { id: `B${boards.length + 1}`, number: boards.length + 1, title: String(v.t), linked: v.r ? [String(v.r)] : [], items: 0, columnSets: 0 };
      boards.push(b);
      return answer({ [step]: { projectV2: { id: b.id, number: b.number, url: `u/${b.number}` } } });
    }
    if (q.includes('field(name:"Status")')) return answer({ node: { field: { id: `F:${v.p}`, options: boards.find((b) => b.id === v.p)!.options ?? [] } } });
    if (step === 'updateProjectV2Field') {
      const board = boards.find((b) => `F:${b.id}` === v.f)!;
      board.columnSets += 1;
      board.options = v.o;
      return answer({ updateProjectV2Field: { projectV2Field: { id: v.f } } });
    }
    const board = boards.find((b) => b.id === v.p)!;
    if (!board.linked.includes(String(v.r))) board.linked.push(String(v.r));
    return answer({ linkProjectV2ToRepository: { repository: { id: v.r } } });
  };
  return { fetchFn, boards };
}

const broker = { tokenForOrg: async () => ({ token: 't', expiresAt: '', org: 'acme', permissions: {} }) } as unknown as TokenBroker;
const input = { org: 'acme', repo: 'acme/widgets', repoNodeId: 'R1', title: 'Widgets', columns: ['Ready', 'Done'] };

for (const [name, template, fails] of [
  ['template copy, link fails', 'acme/projects/1', 'linkProjectV2ToRepository'],
  ['new board, link fails', undefined, 'linkProjectV2ToRepository'],
  ['new board, columns fail', undefined, 'updateProjectV2Field'],
] as const) {
  test(`${name}: the retry finishes the same board`, async () => {
    const gh = fakeGitHub({ [fails]: 1 });
    const boards = new StandaloneBoardCreator(broker, gh.fetchFn, 'https://api.github.test');
    const args = { ...input, ...(template ? { templateProject: template } : {}) };
    await assert.rejects(boards.createLinkedBoard('flow', args));
    const made = await boards.createLinkedBoard('flow', args);
    assert.equal(gh.boards.length, 2, 'one board besides the template');
    assert.deepEqual(gh.boards[1]!.linked, ['R1']);
    assert.equal(made.number, 2);
    // Asked again, the linked board is returned and its columns are not set over items.
    const sets = gh.boards[1]!.columnSets;
    await boards.createLinkedBoard('flow', args);
    assert.equal(gh.boards.length, 2);
    assert.equal(gh.boards[1]!.columnSets, sets);
  });
}

test('a new board never takes over an unlinked board that has its title', async () => {
  const gh = fakeGitHub({});
  const boards = new StandaloneBoardCreator(broker, gh.fetchFn, 'https://api.github.test');
  const made = await boards.createLinkedBoard('flow', input);
  assert.equal(made.number, 2);
  assert.deepEqual(gh.boards[0]!.linked, []);
});

test('an answer that is an error is not taken for "no earlier board"', async () => {
  for (const [status, body] of [[200, { data: null, errors: [{ message: 'did not list the boards: busy' }] }], [403, { message: 'secondary rate limit' }], [429, {}]] as const) {
    const gh = fakeGitHub({});
    const refusing: GitHubFetch = async (url, init) => (init.body!.includes('projectsV2(') ? { ok: status === 200, status, json: async () => body } : gh.fetchFn(url, init));
    await assert.rejects(new StandaloneBoardCreator(broker, refusing, 'https://api.github.test').createLinkedBoard('flow', input), /did not list the boards/);
    assert.equal(gh.boards.length, 1, 'only the template');
  }
});

test('when GitHub is down for the look at earlier boards, no second board is made; one temporary error is no problem', async () => {
  for (const [down, made] of [[1, true], [99, false]] as const) {
    const gh = fakeGitHub({});
    const first = await new StandaloneBoardCreator(broker, gh.fetchFn, 'https://api.github.test').createLinkedBoard('flow', input);
    let left: number = down;
    const flaky: GitHubFetch = async (url, init) => (init.body!.includes('projectsV2(') && left-- > 0 ? { ok: false, status: 502, json: async () => ({}) } : gh.fetchFn(url, init));
    const again = new StandaloneBoardCreator(broker, flaky, 'https://api.github.test').createLinkedBoard('flow', input);
    if (made) assert.equal((await again).number, first.number); else await assert.rejects(again, /did not list the boards/);
    assert.equal(gh.boards.length, 2, 'one board besides the template');
  }
});
