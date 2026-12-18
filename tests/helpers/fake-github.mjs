import { createHash } from 'node:crypto';

const sha1 = value => createHash('sha1').update(value).digest('hex');

// A small stateful Git host. It implements the endpoints the implementation adapter calls with the
// documented behaviour: three-way merges, an asynchronous conditional update-branch, compare file
// caps and paginated pull request files.
export function createFakeGitHub({ repository = 'org/repo', pullNumber = 7 } = {}) {
  const commits = new Map(), branches = new Map(), log = [];
  const faults = [];
  const pr = { number: pullNumber, state: 'open', merged: false, draft: false, headRef: 'feature', author: 'author', headRepository: repository };
  let updateLag = 0, pendingUpdate = null, reads = 0;

  const treeOf = files => sha1('tree:' + JSON.stringify([...files].sort(([a], [b]) => a < b ? -1 : 1)));
  const blob = content => sha1('blob:' + content);
  function commit(parents, files, label = '') {
    const id = sha1(JSON.stringify([parents, [...files].sort(([a], [b]) => a < b ? -1 : 1), label, commits.size]));
    commits.set(id, { id, parents, files: new Map(files), tree: treeOf(files) });
    return id;
  }
  function ancestors(id, seen = new Set()) {
    if (seen.has(id)) return seen;
    seen.add(id);
    for (const parent of commits.get(id).parents) ancestors(parent, seen);
    return seen;
  }
  function mergeBase(a, b) {
    const left = ancestors(a), common = [...ancestors(b)].filter(id => left.has(id));
    const best = common.filter(id => !common.some(other => other !== id && ancestors(other).has(id)));
    return best[0];
  }
  function diff(from, to) {
    const left = commits.get(from).files, right = commits.get(to).files, out = [];
    for (const [path, content] of right) if (left.get(path) !== content) out.push({ filename: path, status: left.has(path) ? 'modified' : 'added' });
    for (const path of left.keys()) if (!right.has(path)) out.push({ filename: path, status: 'removed' });
    return out.sort((a, b) => a.filename < b.filename ? -1 : 1);
  }
  function merge(ours, theirs) {
    if (ancestors(ours).has(theirs)) return { upToDate: true };
    const baseFiles = commits.get(mergeBase(ours, theirs)).files, o = commits.get(ours).files, t = commits.get(theirs).files;
    const files = new Map();
    for (const path of new Set([...baseFiles.keys(), ...o.keys(), ...t.keys()])) {
      const b = baseFiles.get(path), x = o.get(path), y = t.get(path);
      const value = x === y ? x : x === b ? y : y === b ? x : Symbol.for('conflict');
      if (value === Symbol.for('conflict')) return { conflict: true };
      if (value !== undefined) files.set(path, value);
    }
    return { id: commit([ours, theirs], files, 'merge'), files };
  }
  const main = () => branches.get('main');
  const head = () => branches.get(pr.headRef);

  function applyUpdate() {
    const result = merge(head(), main());
    if (result.id) branches.set(pr.headRef, result.id);
    pendingUpdate = null;
  }

  async function fetch(url, options = {}) {
    const method = options.method ?? 'GET';
    const parsed = new URL(url);
    const prefix = '/repos/' + repository + '/';
    const path = decodeURIComponent(parsed.pathname.slice(prefix.length));
    const body = options.body ? JSON.parse(options.body) : undefined;
    log.push({ method, path, query: parsed.search, body });
    const fault = faults.find(item => !item.spent && item.method === method && item.pattern.test(path));
    if (fault) {
      if (--fault.times <= 0) fault.spent = true;
      if (fault.after) await respond(method, path, parsed, body);
      if (fault.status === 'network') throw new TypeError('network down');
      return Response.json({ message: 'fault' }, { status: fault.status });
    }
    return respond(method, path, parsed, body);
  }

  async function respond(method, path, parsed, body) {
    const json = (value, status = 200) => Response.json(value, { status });
    if (method === 'GET' && path === 'git/ref/heads/main') return json({ object: { sha: main() } });
    if (method === 'PATCH' && path === 'git/refs/heads/main') return json({}, 200);
    if (method === 'GET' && path === 'pulls/' + pullNumber) {
      if (pendingUpdate && ++reads > updateLag) applyUpdate();
      const base = mergeBase(main(), head());
      return json({
        state: pr.state, merged: pr.merged, draft: pr.draft, user: { login: pr.author }, body: '',
        head: { sha: head(), ref: pr.headRef, repo: { full_name: pr.headRepository } },
        base: { ref: 'main', sha: main(), repo: { full_name: repository } },
        changed_files: diff(base, head()).length,
      });
    }
    if (method === 'GET' && path === 'pulls/' + pullNumber + '/files') {
      const page = Number(parsed.searchParams.get('page') ?? 1), per = Number(parsed.searchParams.get('per_page') ?? 30);
      const files = diff(mergeBase(main(), head()), head()).slice(0, 3000);
      return json(files.slice((page - 1) * per, page * per));
    }
    if (method === 'PUT' && path === 'pulls/' + pullNumber + '/update-branch') {
      if (body.expected_head_sha !== head()) return json({ message: 'expected head sha didn’t match current head ref.' }, 422);
      const result = merge(head(), main());
      if (result.conflict) return json({ message: 'merge conflict between base and head' }, 422);
      if (result.upToDate) return json({ message: 'nothing to do' }, 422);
      pendingUpdate = true; reads = 0;
      if (updateLag === 0) applyUpdate();
      return json({ message: 'Updating pull request branch.', url: 'https://example.test' }, 202);
    }
    let match;
    if (method === 'GET' && (match = /^compare\/([0-9a-f]{40})\.\.\.([0-9a-f]{40})$/.exec(path))) {
      const [, a, b] = match, base = mergeBase(a, b);
      return json({ merge_base_commit: { sha: base }, files: diff(base, b).slice(0, 300) });
    }
    if (method === 'GET' && (match = /^git\/commits\/([0-9a-f]{40})$/.exec(path))) {
      const found = commits.get(match[1]);
      return found ? json({ sha: found.id, parents: found.parents.map(sha => ({ sha })), tree: { sha: found.tree } }) : json({}, 404);
    }
    if (method === 'GET' && (match = /^git\/trees\/([0-9a-f]{40})$/.exec(path))) {
      const found = commits.get(match[1]) ?? [...commits.values()].find(item => item.tree === match[1]);
      return found ? json({ sha: found.tree, truncated: false, tree: [...found.files].map(([p, c]) => ({ path: p, type: 'blob', mode: '100644', sha: blob(c) })) }) : json({}, 404);
    }
    if (method === 'POST' && path === 'git/refs') { branches.set(body.ref.replace('refs/heads/', ''), body.sha); return json({}, 201); }
    if (method === 'DELETE' && path.startsWith('git/refs/heads/')) { branches.delete(path.slice('git/refs/heads/'.length)); return new Response(null, { status: 204 }); }
    if (method === 'POST' && path === 'merges') {
      const result = merge(branches.get(body.base), body.head);
      if (result.conflict) return json({ message: 'Merge conflict' }, 409);
      if (result.upToDate) return new Response(null, { status: 204 });
      branches.set(body.base, result.id);
      return json({ sha: result.id, parents: commits.get(result.id).parents.map(sha => ({ sha })), commit: { tree: { sha: commits.get(result.id).tree } } }, 201);
    }
    return json({ message: 'unexpected ' + method + ' ' + path }, 500);
  }

  const files = entries => Object.entries(entries);
  const root = commit([], files({ 'README.md': 'root' }), 'root');
  branches.set('main', root);
  branches.set(pr.headRef, root);

  return {
    repository, pullNumber, fetch, log, pr, root,
    main, head,
    commit: (parents, entries, label) => commit(parents, files(entries), label),
    treeOf, mergeBase, diff, ancestors,
    setMain: id => branches.set('main', id), setHead: id => branches.set(pr.headRef, id),
    // Advance main by a commit that changes `entries`.
    advanceMain(entries, label) {
      const base = commits.get(main()), next = new Map(base.files);
      for (const [path, content] of Object.entries(entries)) content === null ? next.delete(path) : next.set(path, content);
      const id = commit([main()], [...next], label); branches.set('main', id); return id;
    },
    // Commit onto the PR branch.
    pushHead(entries, label) {
      const base = commits.get(head()), next = new Map(base.files);
      for (const [path, content] of Object.entries(entries)) content === null ? next.delete(path) : next.set(path, content);
      const id = commit([head()], [...next], label); branches.set(pr.headRef, id); return id;
    },
    filesAt: id => Object.fromEntries(commits.get(id).files),
    commitOf: id => commits.get(id),
    // `after` applies the effect and then loses the response, as a network drop would.
    fail(method, pattern, status, { times = 1, after = false } = {}) { faults.push({ method, pattern, status, times, after }); },
    lagUpdates(n) { updateLag = n; },
    calls: (method, pattern) => log.filter(entry => entry.method === method && pattern.test(entry.path)),
  };
}
