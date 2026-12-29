# Copied unchanged, below this note, from SKILL_CHECK_SCRIPT in packages/registrar/src/skill-checks.ts of the public
# agent-factory repository (Apache License 2.0) at commit b50037db. The factory runs it on every skill version and refuses
# one that fails, so the fleet runs it on its own skills first. Take a new copy when the factory changes its check.
"""Factory checks on one skill version's code, read and never run (DESIGN_AUTHORITY.md 6.14 SK1)."""
import argparse, ast, base64, json, os, re, sys

SKIP_DIRS = {'.git', 'node_modules', '.venv', 'venv', '__pycache__', '.pytest_cache', '.mypy_cache', '.tox', '.github'}
DOC_EXT = {'.md', '.rst', '.txt', '.adoc'}
CONFIG_EXT = {'.js', '.mjs', '.cjs', '.ts', '.sh', '.json', '.yaml', '.yml', '.cfg', '.ini', '.toml', '.env'}
METADATA_FILES = {'skill.yaml', 'pyproject.toml', 'setup.cfg', 'package.json', 'package-lock.json'}

KNOWN = re.compile(r'github_pat_[A-Za-z0-9_]{20,}|ghp_[A-Za-z0-9]{30,}|xox[baprs]-[A-Za-z0-9-]{10,}|sk-ant-[A-Za-z0-9_-]{20,}|xai-[A-Za-z0-9]{30,}|AKIA[0-9A-Z]{16}|ntn_[A-Za-z0-9]{30,}|secret_[A-Za-z0-9]{30,}|-----BEGIN [A-Z ]*PRIVATE KEY-----')
GENERIC = re.compile(r'(secret|password|passwd|api_?key|token|client_secret)[A-Za-z0-9_]*["\']?\s*[:=]\s*["\']([A-Za-z0-9_/+=.-]{20,})["\']', re.IGNORECASE)
PLACEHOLDER = re.compile(r'example|EXAMPLE|placeholder|your[-_]|changeme|<[a-z_]+>')

SDK_MODULES = ('boto3', 'botocore', 'aiobotocore', 'aioboto3', 'anthropic', 'openai', 'xai', 'xai_sdk', 'vertexai', 'google.cloud', 'google.genai', 'google.generativeai', 'google.ai.generativelanguage')
SDK_PACKAGES = re.compile(r'^(boto3|botocore|aiobotocore|aioboto3|anthropic|openai|xai|xai-sdk|vertexai|google-genai|google-generativeai|google-ai-generativelanguage|google-cloud(-[a-z0-9-]+)?)$')

URL = re.compile(r'\b(?:https?|wss?|ftp)://([^/\s"\'<>:]+)', re.IGNORECASE)
# GAP-430, TSK-525: namespace identifiers that are names, never fetched (the JSON Schema meta-schema, W3C XML namespaces).
# The whole URI must match, and it must sit where a namespace id goes (after xmlns= or xmlns:x=, or as a $schema
# value), so a call that fetches one of these URIs, or any other path on these hosts, is still a hard-coded host.
NS_URI = re.compile(r'^https?://(?:json-schema\.org/(?:draft-0[0-9]/|draft/[0-9]{4}-[0-9]{2}/)?schema#?|www\.w3\.org/(?:2000/svg|1999/xlink|1999/xhtml|XML/1998/namespace|2000/xmlns/?|1998/Math/MathML))$', re.IGNORECASE)
NS_BEFORE = re.compile(r'(?:\bxmlns(?::[A-Za-z_][A-Za-z0-9_.-]*)?\s*=\s*|[\x22\x27]\$schema[\x22\x27]\s*:\s*)[\x22\x27]$')
URI_AT = re.compile(r'(?:https?|wss?|ftp)://[^\s\x22\x27<>]+', re.IGNORECASE)
HOST = re.compile(r'^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:com|net|org|io|ai|dev|app|gg|co|cloud|xyz|uk|eu)(?::\d+)?(?:/.*)?$', re.IGNORECASE)
IPV4 = re.compile(r'^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?::\d+)?(?:/.*)?$')

MAX_FAILURES, MAX_RESULT_CHARS = 20, 1000

def rel_files(root):
    out = []
    for base, dirs, files in os.walk(root):
        dirs[:] = sorted(d for d in dirs if d not in SKIP_DIRS)
        for name in sorted(files): out.append(os.path.relpath(os.path.join(base, name), root).replace(os.sep, '/'))
    return out

def read_text(root, rel):
    try:
        with open(os.path.join(root, rel), 'rb') as f: data = f.read()
    except OSError: return None
    return None if b'\0' in data[:8192] else data.decode('utf-8', errors='replace')

def is_vendor(rel): parts = rel.split('/'); return len(parts) > 1 and parts[0] == 'vendor'
def is_doc(rel): parts = rel.split('/'); return os.path.splitext(rel)[1].lower() in DOC_EXT or any(p in ('docs', 'doc', 'examples') for p in parts[:-1])
def is_test(rel):
    if is_vendor(rel): return False
    parts = rel.split('/'); name = parts[-1]
    return any(p in ('test', 'tests', 'testing') for p in parts[:-1]) or name.startswith('test_') or name.endswith('_test.py') or name == 'conftest.py'

def external_host(host):
    h = host.lower().rstrip('.')
    if h in ('localhost', '0.0.0.0') or h.endswith(('.internal', '.local', '.localhost', '.example', '.invalid', '.test')): return False
    if h in ('example.com', 'example.org', 'example.net') or any(h.endswith('.' + z) for z in ('example.com', 'example.org', 'example.net')): return False
    m = IPV4.match(h)
    if m:
        a, b = int(m.group(1)), int(m.group(2))
        return not (a in (0, 10, 127) or (a == 169 and b == 254) or (a == 172 and 16 <= b <= 31) or (a == 192 and b == 168))
    return True

def namespace_uri(text, at):
    m = URI_AT.match(text, at)
    return bool(m) and bool(NS_BEFORE.search(text[max(0, at - 80):at])) and bool(NS_URI.match(m.group(0).rstrip('.,;)]\x7d')))

def url_hosts(text):
    return [m.group(1) for m in URL.finditer(text) if external_host(m.group(1)) and not namespace_uri(text, m.start())]

def hosts_in(text):
    found = url_hosts(text)
    s = text.strip()
    if not found and (HOST.match(s) or IPV4.match(s)) and external_host(s.split('/')[0].split(':')[0]): found.append(s.split('/')[0])
    return found

def check_secrets(root, files, failures):
    for rel in files:
        text = read_text(root, rel)
        if text is None: continue
        for n, line in enumerate(text.splitlines(), 1):
            g = GENERIC.search(line)
            generic = g and re.search(r'[a-z]', g.group(2)) and re.search(r'[0-9]', g.group(2)) and not PLACEHOLDER.search(line)
            if KNOWN.search(line) or generic: failures.append('secrets: %s:%d looks like a hard-coded credential' % (rel, n))

def module_of(node):
    names = []
    if isinstance(node, ast.Import): names = [a.name for a in node.names]
    elif isinstance(node, ast.ImportFrom) and node.module and not node.level: names = [node.module] + [node.module + '.' + a.name for a in node.names]
    elif isinstance(node, ast.Call) and node.args and isinstance(node.args[0], ast.Constant) and isinstance(node.args[0].value, str):
        f = node.func; fname = f.attr if isinstance(f, ast.Attribute) else f.id if isinstance(f, ast.Name) else ''
        if fname in ('__import__', 'import_module'): names = [node.args[0].value]
    return names

def sdk_of(name):
    for m in SDK_MODULES:
        if name == m or name.startswith(m + '.'): return m

def docstring_nodes(tree):
    ids = set()
    for node in ast.walk(tree):
        if isinstance(node, (ast.Module, ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)) and node.body:
            first = node.body[0]
            if isinstance(first, ast.Expr) and isinstance(first.value, ast.Constant) and isinstance(first.value.value, str): ids.add(id(first.value))
    return ids

def check_python(root, files, failures):
    for rel in files:
        if not rel.endswith('.py'): continue
        text = read_text(root, rel)
        if text is None: continue
        try: tree = ast.parse(text, filename=rel)
        except SyntaxError as e: failures.append('build: %s:%s does not parse as Python (%s)' % (rel, e.lineno, e.msg)); continue
        docs, exempt = docstring_nodes(tree), is_test(rel) or is_doc(rel) or is_vendor(rel)
        for node in ast.walk(tree):
            for name in module_of(node):
                sdk = sdk_of(name)
                if sdk: failures.append('provider SDK: %s:%d imports %s' % (rel, node.lineno, sdk)); break
            if exempt or not isinstance(node, ast.Constant) or not isinstance(node.value, str) or id(node) in docs: continue
            for host in hosts_in(node.value)[:1]: failures.append('hosts: %s:%d hard-codes %s' % (rel, node.lineno, host))

def check_other_hosts(root, files, failures):
    for rel in files:
        name = rel.split('/')[-1]
        if rel.endswith('.py') or name in METADATA_FILES or is_test(rel) or is_doc(rel) or is_vendor(rel): continue
        if os.path.splitext(name)[1].lower() not in CONFIG_EXT: continue
        text = read_text(root, rel)
        if text is None: continue
        for n, line in enumerate(text.splitlines(), 1):
            hosts = url_hosts(line)
            if hosts: failures.append('hosts: %s:%d hard-codes %s' % (rel, n, hosts[0]))

def requirement_name(spec):
    m = re.match(r'\s*([A-Za-z0-9][A-Za-z0-9._-]*)', spec)
    return re.sub(r'[._]+', '-', m.group(1).lower()) if m else None

def check_dependencies(root, files, failures):
    for rel in files:
        name, deps = rel.split('/')[-1], []
        if re.match(r'^requirements.*\.(txt|in)$', name):
            for n, line in enumerate((read_text(root, rel) or '').splitlines(), 1):
                line = line.split('#', 1)[0].strip()
                if line and not line.startswith('-'): deps.append((requirement_name(line), n))
        elif name == 'pyproject.toml':
            try:
                import tomllib
                with open(os.path.join(root, rel), 'rb') as f: data = tomllib.load(f)
            except Exception as e: failures.append('build: %s is not valid TOML (%s)' % (rel, e)); continue
            project = data.get('project', {})
            specs = list(project.get('dependencies', []))
            for group in project.get('optional-dependencies', {}).values(): specs += list(group)
            for group in data.get('dependency-groups', {}).values(): specs += [g for g in group if isinstance(g, str)]
            poetry = data.get('tool', {}).get('poetry', {})
            specs += list(poetry.get('dependencies', {}).keys())
            for group in poetry.get('group', {}).values(): specs += list(group.get('dependencies', {}).keys())
            deps += [(requirement_name(s), 0) for s in specs if isinstance(s, str)]
        for dep, n in deps:
            if dep and SDK_PACKAGES.match(dep):
                failures.append('provider SDK: %s depends on %s' % ('%s:%d' % (rel, n) if n else rel, dep))

def parse_scalar(s):
    s = s.strip()
    if not s: return None
    if s[0] in '"\'' and s[-1] == s[0] and len(s) > 1: return s[1:-1]
    if s.startswith('[') and s.endswith(']'): return [parse_scalar(x) for x in s[1:-1].strip().split(',')] if s[1:-1].strip() else []
    if s.startswith('{') and s.endswith('}'): return dict((k.strip(), parse_scalar(v)) for k, v in (p.split(':', 1) for p in s[1:-1].strip().split(','))) if s[1:-1].strip() else {}
    if s in ('true', 'True'): return True
    if s in ('false', 'False'): return False
    if s in ('null', '~'): return None
    return s

def strip_comment(line):
    out, quote = [], None
    for i, ch in enumerate(line):
        if quote:
            if ch == quote: quote = None
        elif ch in '"\'' and (i == 0 or line[i - 1] in ' \t:[,{'): quote = ch
        elif ch == '#' and (i == 0 or line[i - 1] in ' \t'): break
        out.append(ch)
    return ''.join(out).rstrip()

def mini_yaml(text):
    lines = []
    for raw in text.splitlines():
        line = strip_comment(raw)
        if line.strip() and line.strip() != '---': lines.append((len(line) - len(line.lstrip(' ')), line.strip()))
    pos = [0]
    def block(indent):
        if pos[0] >= len(lines): return None
        if lines[pos[0]][1].startswith('- '):
            out = []
            while pos[0] < len(lines) and lines[pos[0]][0] == indent and lines[pos[0]][1].startswith('-'):
                item = lines[pos[0]][1][1:].strip()
                if re.match(r'^[A-Za-z0-9_-]+:(\s|$)', item): lines[pos[0]] = (indent + 2, item); out.append(block(indent + 2))
                else: pos[0] += 1; out.append(parse_scalar(item))
            return out
        out = {}
        while pos[0] < len(lines) and lines[pos[0]][0] == indent and not lines[pos[0]][1].startswith('- '):
            key, _, rest = lines[pos[0]][1].partition(':'); pos[0] += 1
            if rest.strip(): out[key.strip()] = parse_scalar(rest)
            elif pos[0] < len(lines) and lines[pos[0]][0] > indent: out[key.strip()] = block(lines[pos[0]][0])
            elif pos[0] < len(lines) and lines[pos[0]][0] == indent and lines[pos[0]][1].startswith('- '): out[key.strip()] = block(indent)
            else: out[key.strip()] = None
        return out
    return block(lines[0][0]) if lines else {}

def load_yaml(text):
    if os.environ.get('SKILL_CHECK_NO_PYYAML') != '1':
        try: import yaml; return yaml.safe_load(text)
        except ImportError: pass
    return mini_yaml(text)

def normalize(value):
    if isinstance(value, dict):
        out = dict((k, normalize(v)) for k, v in value.items() if k != 'spec')
        if out.get('visibility') == 'public': del out['visibility']
        return dict((k, v) for k, v in out.items() if v not in (None, [], {}, ''))
    if isinstance(value, list): return [normalize(v) for v in value]
    return value

def diff_keys(a, b, prefix=''):
    keys = []
    for k in sorted(set(a) | set(b)):
        x, y = a.get(k), b.get(k)
        if isinstance(x, dict) and isinstance(y, dict): keys += diff_keys(x, y, prefix + k + '.')
        elif x != y: keys.append(prefix + k)
    return keys

def check_manifest(root, registered, failures):
    path = os.path.join(root, 'skill.yaml')
    if not os.path.isfile(path): failures.append('manifest: no skill.yaml in the skill folder at this commit'); return
    try: found = load_yaml(read_text(root, 'skill.yaml') or '')
    except Exception as e: failures.append('manifest: skill.yaml does not parse (%s)' % str(e).splitlines()[0][:120]); return
    if not isinstance(found, dict): failures.append('manifest: skill.yaml is not a mapping'); return
    keys = diff_keys(normalize(found), normalize(registered))
    if keys: failures.append('manifest: skill.yaml at this commit does not match the registered manifest (%s)' % ', '.join(keys[:8]))

def check_entry(root, entry, failures):
    if entry and not any(os.path.isfile(os.path.join(root, c)) for c in [entry, entry.replace('.', '/') + '.py', os.path.join(entry.replace('.', '/'), '__init__.py')]):
        failures.append('build: entry %s is not a file or module in the skill folder' % entry)

def result(failures):
    shown = failures[:MAX_FAILURES]
    while True:
        more = len(failures) - len(shown)
        items = shown + (['... and %d more (see the check log)' % more] if more else [])
        out = json.dumps({'passed': not failures, 'failures': items}, separators=(',', ':'))
        if len(out) <= MAX_RESULT_CHARS or not shown: return out
        shown = shown[:-1]

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--dir', default='.')
    ap.add_argument('--manifest-b64', default=os.environ.get('SKILL_MANIFEST_B64', ''))
    ap.add_argument('--out', default='')
    args = ap.parse_args()
    root, failures = os.path.abspath(args.dir), []
    try: registered = json.loads(base64.b64decode(args.manifest_b64).decode('utf-8')) if args.manifest_b64 else None
    except Exception: registered = None
    if not isinstance(registered, dict): failures.append('manifest: the registered manifest was not passed to the check'); registered = {}
    if not os.path.isdir(root): failures.append('source: the skill folder does not exist at this commit')
    else:
        files, language = rel_files(root), str(registered.get('language', ''))
        check_manifest(root, registered, failures); check_secrets(root, files, failures); check_dependencies(root, files, failures); check_other_hosts(root, files, failures)
        if language == 'python':
            check_entry(root, str(registered.get('entry', '')), failures)
            check_python(root, files, failures)
        else: failures.append('language: %s is not supported by the factory checks yet (supported: python)' % (language or '(none)'))
    out = result(failures)
    for f in failures: print('SKILL CHECK FAILED: ' + f)
    print('SKILL_CHECK_RESULT=' + out)
    if args.out:
        with open(args.out, 'w') as f: f.write(out)

if __name__ == '__main__':
    main()
