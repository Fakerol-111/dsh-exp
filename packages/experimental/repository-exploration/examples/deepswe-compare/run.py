"""Run paired DeepSWE agents in original task images with isolated files and network."""

import argparse
import concurrent.futures
import datetime as dt
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import secrets
import selectors
import shutil
import subprocess
import threading
import time
import uuid

from stage_runtime import install_linux_artifacts, stage_runtime

ARMS = {'baseline': None, 'jev': 'source', 'jev-source': 'source', 'jev-locations': 'locations'}
TASKS = ['tomlkit-toml-table-converters', 'cattrs-partial-structuring-recovery', 'httpx-streaming-json-iteration']
PACKAGE = Path(__file__).resolve().parents[2]


def command(*arguments, **kwargs):
    return subprocess.run([str(value) for value in arguments], check=True, **kwargs)


def capture(*arguments, **kwargs):
    return command(*arguments, stdout=subprocess.PIPE, text=True, **kwargs).stdout.strip()


def write_json(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + '\n')


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def owner(path):
    specification = importlib.util.spec_from_file_location('deepswe_pilot', path / 'pilot.py')
    module = importlib.util.module_from_spec(specification)
    specification.loader.exec_module(module)
    return module


def configuration(output, plugin):
    template = (PACKAGE / 'examples/casdao-headless/cordis.patch.yml').read_text()
    baseline = template.split('- insert:\n', 1)[0]
    jev = template.replace("'../../src/index.ts'", json.dumps(str(plugin)))
    (output / 'baseline.patch.yml').write_text(baseline)
    for arm, mode in ARMS.items():
        (output / (arm + '.patch.yml')).write_text(baseline if mode is None else jev.replace('handoffMode: source', 'handoffMode: ' + mode))


def prepare(args, pilot):
    args.output.mkdir(parents=True, exist_ok=False)
    configuration(args.output, Path('/harness/packages/experimental/repository-exploration/src/index.ts'))
    manifest = {'createdAtUtc': dt.datetime.now(dt.timezone.utc).isoformat(), 'dataset': pilot.DATA['upstream'],
        'model': 'deepseek-v4-flash', 'jevModel': 'aiXdecision-261115', 'repeats': args.repeats,
        'arms': args.arms, 'handoffModes': {arm: ARMS[arm] for arm in args.arms},
        'timeoutSecondsPerArmIncludingExploration': args.timeout, 'maxConcurrentRuns': args.concurrency,
        'contextWindow': 131072, 'maxOutputTokensPerRequest': None, 'outputCapPolicy': 'Omit output-cap fields from every forwarded Flash request, including compaction', 'implementationRetryCount': 0,
        'harnessBranch': capture('git', '-C', args.repository, 'branch', '--show-current'),
        'harnessHead': capture('git', '-C', args.repository, 'rev-parse', 'HEAD'),
        'sourceSha256': {str(path.relative_to(PACKAGE)): sha(path) for folder in ('src', 'prompts', 'examples')
            for path in sorted((PACKAGE / folder).rglob('*')) if path.is_file() and '__pycache__' not in path.parts},
        'costCurrency': None, 'monetaryCost': None,
        'costNote': 'Account-specific Casdao and aiXdecision billing rates are unverified. Token classes are reported separately.',
        'environment': {'platform': 'linux/amd64', 'node': 'task image /usr/bin/node', 'taskWorkingDirectory': '/app',
            'runtimeMount': 'read-only /harness', 'agentNetwork': 'Docker internal network with authenticated model proxy only',
            'cpuLimit': 2, 'memoryLimit': '4g', 'permissionMode': 'danger-full-access inside each isolated disposable container',
            'hiddenGraderAndSolutionMounted': False, 'providerKeysInAgentEnvironment': False}, 'tasks': {}, 'order': []}
    for task in args.tasks:
        metadata, source, _ = pilot.case(task)
        image = pilot.image(metadata)
        base = args.bases / task / 'base'
        head = capture('git', '-C', base, 'rev-parse', 'HEAD')
        if head != metadata['base_commit'] or capture('git', '-C', base, 'status', '--porcelain'):
            raise RuntimeError('Pristine locked base required for ' + task)
        manifest['tasks'][task] = {'baseCommit': head, 'image': image, 'imageId': pilot.image_id(image),
            'repository': metadata['repository'], 'instructionSha256': sha(source / 'instruction.md')}
        for repetition in range(1, args.repeats + 1):
            rotation = (args.tasks.index(task) + repetition - 1) % len(args.arms)
            arms = args.arms[rotation:] + args.arms[:rotation]
            for arm in arms:
                run_id = f'{task}-{arm}-r{repetition}'
                folder = args.output / run_id
                workspace = folder / 'workspace'
                folder.mkdir()
                command('git', 'clone', '-q', '--no-local', base, workspace)
                command('git', '-C', workspace, 'checkout', '-q', '-B', 'codex/experiment-base', head)
                command('git', '-C', workspace, 'remote', 'remove', 'origin')
                for key, value in [('user.name', 'DeepSWE Experiment'), ('user.email', 'experiment@localhost'), ('core.hooksPath', '/dev/null')]:
                    command('git', '-C', workspace, 'config', key, value)
                prompt = (source / 'instruction.md').read_text() + (
                    '\n\nEnvironment information. The original task image provides Python and its test dependencies. '
                    'Work in /app using the installed python and pytest. Internet access is disabled. '
                    'Hidden evaluation tests and reference solutions are unavailable. '
                    f'The entire run has a {args.timeout}-second wall-clock limit, including setup and any source-context preparation. '
                    'Complete implementation, relevant tests, and the final response within that limit.\n')
                (folder / 'task.txt').write_text(prompt)
                manifest['order'].append({'id': run_id, 'task': task, 'arm': arm, 'repetition': repetition})
    write_json(args.output / 'manifest.json', manifest)
    return manifest


class Proxy:
    def __init__(self, args, manifest):
        self.args = args
        self.manifest = manifest
        self.network = 'jev-' + uuid.uuid4().hex[:12]
        self.name = self.network + '-api'
        self.tokens = {item['id']: secrets.token_hex(24) for item in manifest['order']}
        self.tokens['transport_probe'] = secrets.token_hex(24)
        self.image = next(iter(manifest['tasks'].values()))['image']
        self.directory = args.output / 'proxy' / self.network
        self.directory.mkdir(parents=True)
        self.process = None

    def __enter__(self):
        command('docker', 'network', 'create', '--internal', self.network, stdout=subprocess.DEVNULL)
        try:
            command('docker', 'create', '-i', '--name', self.name, '--platform', 'linux/amd64', '--network', self.network,
                '--network-alias', 'experiment-api', '--memory', '512m', '--cpus', '1', '--entrypoint', '/usr/bin/node',
                '--mount', f'type=bind,source={self.args.runtime},target=/harness,readonly',
                '--mount', f'type=bind,source={self.directory},target=/proxy-data',
                self.image, '/harness/packages/experimental/repository-exploration/examples/deepswe-compare/proxy.mjs',
                stdout=subprocess.DEVNULL)
            command('docker', 'network', 'connect', 'bridge', self.name)
            self.errors = (self.args.output / 'proxy.stderr.log').open('w')
            self.process = subprocess.Popen(['docker', 'start', '-ai', self.name], stdin=subprocess.PIPE,
                stdout=subprocess.PIPE, stderr=self.errors, text=True)
            settings = {'output': '/proxy-data', 'bindHost': '0.0.0.0', 'casdaoBaseUrl': os.environ['CASDAO_BASE_URL'],
                'casdaoKey': os.environ['CASDAO_API_KEY'], 'jevEndpoint': os.environ['AIXDECISION_ENDPOINT'],
                'jevKey': os.environ['AIXDECISION_API_KEY'], 'runs': {item['id']: {'token': self.tokens[item['id']],
                    'jevEnabled': item['arm'] != 'baseline'} for item in self.manifest['order']}}
            settings['runs']['transport_probe'] = {'token': self.tokens['transport_probe'], 'jevEnabled': True}
            self.process.stdin.write(json.dumps(settings) + '\n')
            self.process.stdin.close()
            selector = selectors.DefaultSelector()
            selector.register(self.process.stdout, selectors.EVENT_READ)
            if not selector.select(45):
                raise RuntimeError('Model proxy startup timed out')
            self.port = json.loads(self.process.stdout.readline())['port']
            selector.close()
            def record_live_events():
                with (self.directory / 'live-events.jsonl').open('w') as stream:
                    for line in self.process.stdout:
                        event = json.loads(line)
                        event.update(receivedAtMonotonicNs=time.monotonic_ns(), receivedAtEpochMs=time.time() * 1000)
                        stream.write(json.dumps(event) + '\n')
                        stream.flush()
            self.reader = threading.Thread(target=record_live_events, daemon=True)
            self.reader.start()
            return self
        except Exception:
            self.__exit__(None, None, None)
            raise

    def __exit__(self, *_error):
        subprocess.run(['docker', 'stop', '--time', '5', self.name], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        subprocess.run(['docker', 'rm', '-f', self.name], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        if self.process:
            self.process.wait(timeout=15)
            if hasattr(self, 'reader'):
                self.reader.join(timeout=5)
            self.errors.close()
        subprocess.run(['docker', 'network', 'rm', self.network], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def preflight(args, proxy, manifest, handoff_mode='source'):
    image = next(iter(manifest['tasks'].values()))['image']
    script = """import json, os, socket, urllib.request, urllib.error
report={'hostDatasetVisible':os.path.exists('/Users/neighhhbor/Workspace/Research/deepswe-evolution-pilot'),'dockerSocketVisible':os.path.exists('/var/run/docker.sock')}
try:
 socket.create_connection(('1.1.1.1',443),timeout=2).close(); report['internetBlocked']=False
except OSError:
 report['internetBlocked']=True
try:
 urllib.request.urlopen('http://experiment-api:PORT/not-an-api',timeout=5)
except urllib.error.HTTPError as error:
 report['modelProxyReachable']=error.code==404
print(json.dumps(report))
""".replace('PORT', str(proxy.port))
    result = json.loads(capture('docker', 'run', '--rm', '--platform', 'linux/amd64', '--network', proxy.network,
        '--entrypoint', 'python', image, '-c', script))
    if result != {'hostDatasetVisible': False, 'dockerSocketVisible': False, 'internetBlocked': True, 'modelProxyReachable': True}:
        raise RuntimeError('Experiment isolation preflight failed: ' + json.dumps(result))
    write_json(args.output / 'isolation-preflight.json', result)
    result = command('docker', 'run', '--rm', '--platform', 'linux/amd64', '--network', proxy.network,
        '--mount', f'type=bind,source={args.runtime},target=/harness,readonly', '--workdir', '/harness',
        '--env', 'TSX_TSCONFIG_PATH=/harness/tsconfig.json', '--entrypoint', '/usr/bin/node', image,
        '--import', '/harness/node_modules/tsx/dist/esm/index.mjs', '/harness/apps/cli/src/bin.ts', '--help',
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    (args.output / 'runtime-help.stdout.txt').write_text(result.stdout)
    (args.output / 'runtime-help.stderr.txt').write_text(result.stderr)
    folder = args.output / 'composition-preflight' / str(time.time_ns())
    folder.mkdir(parents=True)
    workspace = folder / 'workspace'
    (workspace / 'src').mkdir(parents=True)
    (workspace / 'README.md').write_text('# Preflight\nArithmetic implementation lives in src.\n')
    (workspace / 'src/total.py').write_text('def round_total(value):\n    return round(value)\n')
    command('git', 'init', '-q', workspace)
    command('git', '-C', workspace, 'add', '.')
    command('git', '-C', workspace, '-c', 'user.name=Preflight', '-c', 'user.email=preflight@localhost', 'commit', '-qm', 'base')
    patch = (PACKAGE / 'tests/fixtures/headless.patch.yml').read_text()
    patch = patch.replace("'./model.ts'", "'/harness/packages/experimental/repository-exploration/tests/fixtures/model.ts'")
    patch = patch.replace("'../../src/index.ts'", "'/harness/packages/experimental/repository-exploration/src/index.ts'")
    patch = patch.replace('model: aiXdecision-test', 'model: aiXdecision-261115')
    patch = patch.replace('requestTimeoutMs: 2000', 'requestTimeoutMs: 30000').replace('timeoutMs: 10000', 'timeoutMs: 300000')
    (folder / 'overlay.yml').write_text(patch)
    environment = {'TSX_TSCONFIG_PATH': '/harness/tsconfig.json', 'DSH_HOME': '/run-data/home', 'DSH_AGENTS_HOME': '/run-data/agents',
        'REPOSITORY_EXPLORATION_HANDOFF_MODE': handoff_mode, 'REPOSITORY_EXPLORATION_ENABLED': '1', 'REPOSITORY_EXPLORATION_KEY': proxy.tokens['transport_probe'],
        'REPOSITORY_EXPLORATION_ENDPOINT': f'http://experiment-api:{proxy.port}/transport_probe/decisions',
        'REPOSITORY_EXPLORATION_PROMPTS': '/harness/packages/experimental/repository-exploration/src/prompts',
        'REPOSITORY_EXPLORATION_AUDIT': '/run-data/audit', 'REPOSITORY_EXPLORATION_MODEL_LOG': '/run-data/model.jsonl',
        'REPOSITORY_EXPLORATION_SESSION_LOG': '/run-data/session.jsonl', 'REPOSITORY_EXPLORATION_TOOL_SMOKE': '1'}
    launch = ['docker', 'run', '--rm', '--platform', 'linux/amd64', '--network', proxy.network,
        '--mount', f'type=bind,source={args.runtime},target=/harness,readonly',
        '--mount', f'type=bind,source={folder},target=/run-data', '--workdir', '/app', '--entrypoint', '/usr/bin/node']
    launch.extend(['--mount', f'type=bind,source={workspace},target=/app'])
    for key, value in environment.items():
        launch.extend(['--env', key + '=' + value])
    launch.extend([image, '--import', '/harness/node_modules/tsx/dist/esm/index.mjs', '/harness/apps/cli/src/bin.ts',
        '--profile', 'headless', '--patch', '/run-data/overlay.yml',
        '--permission-mode', 'danger-full-access', '--approval-policy', 'never', '--json',
        'Locate the implementation of round_total and provide its existing source to the implementation Agent. Keep source files unchanged.'])
    result = subprocess.run(launch, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=120)
    (folder / 'stdout.jsonl').write_text(result.stdout)
    (folder / 'stderr.log').write_text(result.stderr)
    records = [json.loads(line) for line in result.stdout.splitlines() if line.strip()]
    successful_tools = [record for record in records if record.get('type') == 'tool_result'
        and record.get('callId') == 'container-preflight-bash' and record.get('status') == 'completed'
        and 'container-tools-ready' in str(record.get('result'))]
    if result.returncode or len(successful_tools) != 1:
        raise RuntimeError('Full Harness and shell preflight failed. See composition-preflight/stderr.log and stdout.jsonl.')
    audits = list((folder / 'audit').glob('*/result.json'))
    source = json.loads(audits[0].read_text()) if len(audits) == 1 else {}
    calls = [json.loads(line) for line in (folder / 'model.jsonl').read_text().splitlines()]
    if source.get('status') != 'complete' or source.get('stats', {}).get('jevRequests', 0) < 3 or not source.get('context'):
        raise RuntimeError('Enabled Jev preflight did not read and hand off source')
    if source['context'] not in json.dumps(calls[0]['messages'], ensure_ascii=False).replace('\\n', '\n'):
        text_blocks = [block.get('text', '') for message in calls[0]['messages'] for block in message.get('content', []) if isinstance(block, dict)]
        if source['context'] not in '\n'.join(text_blocks):
            raise RuntimeError('First model request omitted selected source')
    if handoff_mode == 'locations' and ('return round' in source['context'] or source.get('selected') or not source.get('locations')):
        raise RuntimeError('Locations preflight leaked source or lost location hints')
    write_json(args.output / ('module-preflight-' + handoff_mode + '.json'), {'actualJevModel': 'aiXdecision-261115',
        'mainModel': 'keyless external fixture', 'selectedFiles': source['stats']['selectedFiles'],
        'jevRequests': source['stats']['jevRequests'], 'jevInputTokens': source['stats']['jevInputTokens'],
        'firstRequestContainsExactContext': True, 'gitMetadataComplete': True, 'shellToolCompleted': True})
    script = """import json,os,urllib.request
base='http://experiment-api:PORT/transport_probe'
def post(route,body):
 request=urllib.request.Request(base+route,data=json.dumps(body).encode(),headers={'authorization':'Bearer '+os.environ['PROBE_TOKEN'],'content-type':'application/json'})
 return json.load(urllib.request.urlopen(request,timeout=45))
main=post('/v1/chat/completions',{'model':'deepseek-v4-flash','messages':[{'role':'user','content':'Reply OK.'}],'max_tokens':64,'stream':False})
jev=post('/decisions',{'model':'aiXdecision-261115','input':'The file contains a function named calculate.','questions':[{'type':'choice','name':'exists','instructions':'Does the text mention a function?','choices':[{'value':'yes','description':'It does.'},{'value':'no','description':'It does not.'}]}]})
print(json.dumps({'mainModel':main.get('model'),'mainUsage':main.get('usage'),'jevModel':jev.get('model'),'jevUsage':jev.get('usage'),'jevAnswers':jev.get('answers')}))
""".replace('PORT', str(proxy.port))
    probe = json.loads(capture('docker', 'run', '--rm', '--platform', 'linux/amd64', '--network', proxy.network,
        '--env', 'PROBE_TOKEN=' + proxy.tokens['transport_probe'], '--entrypoint', 'python', image, '-c', script))
    if 'flash' not in str(probe['mainModel']).lower() or probe['jevModel'] != 'aiXdecision-261115' or len(probe['jevAnswers']) != 1:
        raise RuntimeError('Unexpected model route in transport preflight')
    write_json(args.output / 'transport-preflight.json', probe)
    main_probes = [json.loads(path.read_text()) for path in proxy.directory.glob('transport_probe/*.metrics.json')
        if json.loads(path.read_text()).get('kind') == 'main']
    for record in main_probes:
        sent = json.loads((proxy.directory / 'transport_probe' / record['requestFile']).read_text())
        if any(field in sent for field in ('max_tokens', 'max_completion_tokens', 'max_output_tokens')):
            raise RuntimeError('Time-only preflight found a forwarded output cap')
    if not any(record.get('removedOutputCaps', {}).get('max_tokens') == 64 for record in main_probes):
        raise RuntimeError('Preflight did not verify removal of the deliberate test cap')
    write_json(args.output / 'output-budget-preflight.json', {'allForwardedFlashOutputCapsAbsent': True,
        'deliberateTestCapRemoved': 64, 'mainProbeRequests': len(main_probes), 'wallClockSeconds': args.timeout})


def execute(args, pilot, proxy, manifest, item, flow_only=False):
    folder = args.output / item['id']
    run = folder / ('flow' if flow_only else 'run')
    run.mkdir(exist_ok=False)
    workspace = folder / 'workspace'
    metadata = manifest['tasks'][item['task']]
    shutil.copy2(args.output / (item['arm'] + '.patch.yml'), run / 'overlay.yml')
    if flow_only:
        with (run / 'overlay.yml').open('a') as stream:
            stream.write('\n- id: agent-default-model\n  config:\n    provider: repository-exploration-test\n    model: main-test\n'
                '- insert:\n    - id: repository-exploration-fixture-model\n'
                "      name: '/harness/packages/experimental/repository-exploration/tests/fixtures/model.ts'\n")
    name = proxy.network + '-' + hashlib.sha256(item['id'].encode()).hexdigest()[:8]
    environment = {'DSH_HOME': '/run-data/home', 'DSH_AGENTS_HOME': '/run-data/agents', 'DSH_TELEMETRY_DISABLED': '1',
        'TSX_TSCONFIG_PATH': '/harness/tsconfig.json', 'CASDAO_API_KEY': proxy.tokens[item['id']],
        'CASDAO_BASE_URL': f'http://experiment-api:{proxy.port}/{item["id"]}/v1',
        'AIXDECISION_API_KEY': proxy.tokens[item['id']], 'AIXDECISION_ENDPOINT': f'http://experiment-api:{proxy.port}/{item["id"]}/decisions',
        'JEV_EXPLORATION_ENABLED': '1' if item['arm'] != 'baseline' else '0',
        'JEV_PROMPTS_DIRECTORY': '/harness/packages/experimental/repository-exploration/src/prompts', 'JEV_AUDIT_DIRECTORY': '/run-data/audit',
        'PYTHONPATH': '/app/src:/app', 'PYTHONDONTWRITEBYTECODE': '1', 'PYTEST_ADDOPTS': ''}
    if flow_only:
        environment.update(REPOSITORY_EXPLORATION_MODEL_LOG='/run-data/fixture-model.jsonl',
            REPOSITORY_EXPLORATION_SESSION_LOG='/run-data/fixture-session.jsonl')
    launch = ['docker', 'run', '-i', '--name', name, '--platform', 'linux/amd64', '--network', proxy.network,
        '--memory', '4g', '--cpus', '2', '--entrypoint', '/usr/bin/node', '--workdir', '/app',
        '--mount', f'type=bind,source={args.runtime},target=/harness,readonly',
        '--mount', f'type=bind,source={workspace},target=/app', '--mount', f'type=bind,source={run},target=/run-data']
    for key, value in environment.items():
        launch.extend(['--env', key + '=' + value])
    launch.extend([metadata['image'], '--import', '/harness/node_modules/tsx/dist/esm/index.mjs', '/harness/apps/cli/src/bin.ts',
        '--profile', 'headless', '--patch', '/run-data/overlay.yml', '--permission-mode', 'danger-full-access', '--approval-policy', 'never', '--json', '-'])
    print(json.dumps({'started': item['id'], 'atUtc': dt.datetime.now(dt.timezone.utc).isoformat()}), flush=True)
    started = time.time()
    started_monotonic = time.monotonic_ns()
    clock = time.monotonic()
    timed_out = False
    state = None
    print(json.dumps({'started': item['id'], 'deadlineSeconds': args.timeout}), flush=True)
    try:
        with (run / 'events.jsonl').open('wb') as output, (run / 'stderr.log').open('wb') as errors:
            process = subprocess.Popen(launch, stdin=subprocess.PIPE, stdout=output, stderr=errors)
            try:
                pending_input = (folder / 'task.txt').read_bytes()
                while True:
                    remaining = args.timeout - (time.monotonic() - clock)
                    if remaining <= 0:
                        raise subprocess.TimeoutExpired(launch, args.timeout)
                    try:
                        process.communicate(pending_input, timeout=min(60, remaining))
                        break
                    except subprocess.TimeoutExpired:
                        pending_input = None
                        if time.monotonic() - clock >= args.timeout:
                            raise
                        print(json.dumps({'running': item['id'], 'elapsedSeconds': round(time.monotonic() - clock),
                            'eventBytes': (run / 'events.jsonl').stat().st_size}), flush=True)
            except subprocess.TimeoutExpired:
                timed_out = True
                subprocess.run(['docker', 'stop', '--time', '10', name], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                try:
                    process.wait(timeout=20)
                except subprocess.TimeoutExpired:
                    subprocess.run(['docker', 'kill', name], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                    process.kill()
                    process.wait()
        state = json.loads(capture('docker', 'inspect', '--format', '{{json .State}}', name))
        result = {**item, 'startedAtEpochMs': started * 1000, 'startedAtMonotonicNs': started_monotonic, 'elapsedSeconds': time.monotonic() - clock,
            'timedOut': timed_out, 'launcherExitCode': process.returncode, 'containerState': state}
        command('git', '-C', workspace, 'add', '-A')
        patch = run / 'submission.patch'
        patch.write_bytes(command('git', '-C', workspace, 'diff', '--cached', '--binary', metadata['baseCommit'], stdout=subprocess.PIPE).stdout)
        result.update(patchBytes=patch.stat().st_size, patchSha256=sha(patch),
            patchFiles=capture('git', '-C', workspace, 'diff', '--cached', '--name-only', metadata['baseCommit']).splitlines())
        write_json(run / 'implementation.json', result)
    finally:
        subprocess.run(['docker', 'rm', '-f', name], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    if flow_only:
        paths = list((run / 'audit').glob('*/result.json'))
        exploration = json.loads(paths[0].read_text()) if len(paths) == 1 else {}
        log = run / 'fixture-model.jsonl'
        calls = [json.loads(line) for line in log.read_text().splitlines()] if log.exists() else []
        visible = '\n'.join(block.get('text', '') for message in calls[0]['messages'] for block in message.get('content', [])
            if isinstance(block, dict)) if calls else ''
        context = exploration.get('context', '')
        validation = {'mode': 'localization-only', 'mainModel': 'keyless external fixture', 'officialGrade': None,
            'passed': bool(context) and context in visible and any(block['path'].endswith('.py') for block in exploration.get('locations', []))
                and process.returncode == 0,
            'firstRequestContainsExactContext': bool(context) and context in visible,
            'explorationStatus': exploration.get('status'), 'stats': exploration.get('stats'),
            'selectedRanges': [{key: block[key] for key in ('path', 'startLine', 'endLine', 'role')} for block in exploration.get('selected', [])]}
        result.update(flowValidation=validation)
        write_json(run / 'result.json', result)
        print(json.dumps({'flowFinished': item['id'], 'validation': validation}, ensure_ascii=False), flush=True)
        return result
    grading = time.monotonic()
    result['officialGrade'] = pilot.original_grade(metadata['image'], pilot.UPSTREAM / 'tasks' / item['task'], patch, run / 'official')
    result['gradeElapsedSeconds'] = time.monotonic() - grading
    write_json(run / 'result.json', result)
    print(json.dumps({'finished': item['id'], 'elapsedSeconds': result['elapsedSeconds'], 'grade': result['officialGrade']}, ensure_ascii=False), flush=True)
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('operation', choices=['stage', 'repair', 'prepare', 'preflight', 'localize', 'run', 'all'])
    parser.add_argument('--repository', type=Path, required=True)
    parser.add_argument('--pilot', type=Path, required=True)
    parser.add_argument('--bases', type=Path, required=True)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--runtime', type=Path, required=True)
    parser.add_argument('--tasks', nargs='+', choices=TASKS, default=TASKS)
    parser.add_argument('--arms', nargs='+', choices=ARMS, default=['baseline', 'jev'])
    parser.add_argument('--repeats', type=int, default=1)
    parser.add_argument('--concurrency', type=int, default=2)
    parser.add_argument('--timeout', type=int, default=2400)
    args = parser.parse_args()
    for key in ('repository', 'pilot', 'bases', 'output', 'runtime'):
        setattr(args, key, getattr(args, key).resolve())
    if min(args.repeats, args.concurrency, args.timeout) <= 0:
        parser.error('Positive repeats, concurrency, and timeout are required')
    if args.operation == 'stage':
        print(json.dumps(stage_runtime(args.repository, args.runtime)), flush=True)
        return
    if args.operation == 'repair':
        artifacts = install_linux_artifacts(args.runtime)
        write_json(args.runtime / 'linux-artifacts-repair.json', artifacts)
        print(json.dumps(artifacts), flush=True)
        return
    pilot = owner(args.pilot)
    manifest = prepare(args, pilot) if args.operation in ('prepare', 'all') else json.loads((args.output / 'manifest.json').read_text())
    if args.operation in ('preflight', 'localize', 'run', 'all'):
        if args.timeout != manifest['timeoutSecondsPerArmIncludingExploration'] or args.concurrency != manifest['maxConcurrentRuns']:
            raise RuntimeError('Execution deadline and concurrency must match the prepared manifest')
        proxy = Proxy(args, manifest)
        with proxy:
            preflight(args, proxy, manifest)
            if any(item['arm'] == 'jev-locations' for item in manifest['order']):
                preflight(args, proxy, manifest, 'locations')
            if args.operation == 'preflight':
                return
            manifest['preparedSourceSha256'] = manifest['sourceSha256']
            manifest['sourceSha256'] = {str(path.relative_to(PACKAGE)): sha(path) for folder in ('src', 'prompts', 'examples')
                for path in sorted((PACKAGE / folder).rglob('*')) if path.is_file() and '__pycache__' not in path.parts}
            runtime_package = args.runtime / PACKAGE.relative_to(args.repository)
            for relative, fingerprint in manifest['sourceSha256'].items():
                if sha(runtime_package / relative) != fingerprint:
                    raise RuntimeError('Runtime/source mismatch before model execution: ' + relative)
            manifest['executionSourceLockedAtUtc'] = dt.datetime.now(dt.timezone.utc).isoformat()
            manifest['environment']['permissionMode'] = 'danger-full-access inside each isolated disposable container'
            write_json(args.output / 'manifest.json', manifest)
            with concurrent.futures.ThreadPoolExecutor(max_workers=args.concurrency) as pool:
                items = [item for item in manifest['order'] if item['arm'] != 'baseline' and item['repetition'] == 1] if args.operation == 'localize' else manifest['order']
                results = list(pool.map(lambda item: execute(args, pilot, proxy, manifest, item, args.operation == 'localize'), items))
            write_json(args.output / 'results.json', results)


if __name__ == '__main__':
    main()
