import { http, HttpResponse, type HttpHandler } from 'msw';

const ACTION = 'name: Example\nruns:\n  using: node24\n  main: index.js\n';
const API = 'https://api.github.com/repos/:owner/:repo';

/** The commits of each tag by action, the current one first and then older ones. */
export type FakeActions = Readonly<Record<string, Readonly<Record<string, readonly string[]>>>>;

type Variables = Readonly<Record<string, string>>;

/** Repeats one character, so that a commit is easy to recognize. */
export function commit(character: string): string {
  return character.repeat(40);
}

/** Answers the part of a query that is about one action. */
function answer(actions: FakeActions, variables: Variables, index: number): unknown {
  const value = (name: string): string => variables[`${name}${index}`] ?? '';
  const name = `${value('owner')}/${value('name')}`;
  const tags = actions[name];
  if (!tags) {
    return null;
  }
  const commits = Object.values(tags).flat();
  if (value('ref')) {
    const ref = value('ref').replace('^{commit}', '');
    const oid = tags[ref.replace('refs/tags/', '')]?.[0] ?? commits.find((sha) => sha === ref);
    const manifest = { object: { text: ACTION, isTruncated: false } };
    const object = oid ? { oid, yml: manifest, yaml: null, docker: null, dockerLower: null } : null;
    return { nameWithOwner: name, object };
  }
  const tag = tags[value('tagRef').replace('refs/tags/', '')]?.[0];
  return {
    nameWithOwner: name,
    databaseId: 2,
    owner: { databaseId: 1 },
    commit: commits.includes(value('oid')) ? { oid: value('oid') } : null,
    tag: tag ? { oid: tag } : null,
    head: null,
    tagRef: tag ? { name: value('tagRef') } : null,
    headRef: null,
  };
}

export function answerQuery(actions: FakeActions, variables: Variables): unknown {
  const count = Object.keys(variables).filter((name) => name.startsWith('owner')).length;
  return Object.fromEntries(
    Array.from({ length: count }, (_, index) => [`a${index}`, answer(actions, variables, index)]),
  );
}

export function actionHandlers(actions: FakeActions): readonly HttpHandler[] {
  const tagsOf = (params: Readonly<Record<string, unknown>>): FakeActions[string] =>
    actions[`${String(params['owner'])}/${String(params['repo'])}`] ?? {};
  return [
    http.get(API, ({ params }) =>
      HttpResponse.json({
        id: 2,
        full_name: `${String(params['owner'])}/${String(params['repo'])}`,
        default_branch: 'main',
        owner: { id: 1 },
      }),
    ),
    http.get(`${API}/tags`, ({ params }) =>
      HttpResponse.json(
        Object.entries(tagsOf(params)).map(([name, [sha]]) => ({ name, commit: { sha } })),
      ),
    ),
    http.get(`${API}/branches`, () => HttpResponse.json([])),
    http.get(`${API}/git/matching-refs/*`, () => HttpResponse.json([])),
    http.get(`${API}/releases`, () => HttpResponse.json([])),
    // Every older commit of a tag is in the history of its current one.
    http.get(`${API}/compare/:basehead`, ({ params }) => {
      const [base = '', head = ''] = String(params['basehead']).split('...');
      const commits = Object.values(tagsOf(params)).find((all) => all.includes(base)) ?? [];
      const ahead = commits.indexOf(base) - commits.indexOf(head);
      const status = ahead === 0 ? 'identical' : ahead > 0 ? 'ahead' : 'behind';
      return HttpResponse.json({
        status,
        ahead_by: Math.max(ahead, 0),
        behind_by: Math.max(-ahead, 0),
        merge_base_commit: { sha: ahead < 0 ? head : base },
      });
    }),
  ];
}
