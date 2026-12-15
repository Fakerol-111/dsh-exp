"""Copy a credential-free source checkout and supply Linux binaries for Docker runs."""

import base64
import hashlib
import io
import json
import os
import re
from pathlib import Path
import shutil
import subprocess
import tarfile
import urllib.parse
import urllib.request


def package_archive(name, version, destination):
    metadata_url = 'https://registry.npmjs.org/' + urllib.parse.quote(name, safe='@') + '/' + version
    metadata = json.load(urllib.request.urlopen(metadata_url, timeout=30))
    distribution = metadata['dist']
    content = urllib.request.urlopen(distribution['tarball'], timeout=60).read()
    algorithm, expected = distribution['integrity'].split('-', 1)
    actual = base64.b64encode(hashlib.new(algorithm, content).digest()).decode()
    if actual != expected:
        raise RuntimeError('NPM artifact integrity mismatch for ' + name)
    destination.mkdir(parents=True, exist_ok=True)
    with tarfile.open(fileobj=io.BytesIO(content), mode='r:gz') as archive:
        for member in archive.getmembers():
            if not member.name.startswith('package/'):
                raise RuntimeError('Unexpected NPM archive path')
            member.name = member.name[len('package/'):]
            if member.name:
                archive.extract(member, destination, filter='data')
    return {'package': name, 'version': version, 'integrity': distribution['integrity']}


def install_linux_artifacts(destination):
    native = destination / 'native/system/packages/linux-x64'
    version = json.loads((native / 'package.json').read_text())['version']
    artifacts = [package_archive('@deepseek-ai/node-addon-system-linux-x64', version, native)]
    store = destination / 'node_modules/.pnpm'
    cache = destination / '.linux-artifacts'
    cache.mkdir(parents=True, exist_ok=True)
    shared_dependencies = cache / 'node_modules'
    if not shared_dependencies.exists():
        shared_dependencies.symlink_to(os.path.relpath(store / 'node_modules', cache), target_is_directory=True)
    manifests = list(store.glob('*/node_modules/*/package.json')) + list(store.glob('*/node_modules/@*/*/package.json'))
    installed = {}
    for package_json in manifests:
        package = json.loads(package_json.read_text())
        for name, version in package.get('optionalDependencies', {}).items():
            if 'linux-x64' not in name or 'musl' in name:
                continue
            if not re.fullmatch(r'\d+\.\d+\.\d+(?:-[\w.]+)?', version):
                continue
            key = (name, version)
            target = cache / (name.replace('/', '+') + '-' + version)
            if key not in installed:
                if not target.exists():
                    artifacts.append(package_archive(name, version, target))
                installed[key] = target
            for parent in (package_json.parent.parent, store / 'node_modules'):
                link = parent / name
                link.parent.mkdir(parents=True, exist_ok=True)
                if link.is_symlink():
                    link.unlink()
                if not link.exists():
                    link.symlink_to(os.path.relpath(target, link.parent), target_is_directory=True)
    return artifacts


def stage_runtime(repository, destination):
    repository = repository.resolve()
    destination = destination.resolve()
    destination.mkdir(parents=True, exist_ok=False)
    for name in ('packages', 'vendor', 'apps', 'native', 'node_modules'):
        source = repository / name
        target = destination / name
        if os.uname().sysname == 'Darwin':
            subprocess.run(['/bin/cp', '-ac', str(source), str(target)], check=True)
        else:
            shutil.copytree(source, target, symlinks=True)
    for source in repository.glob('tsconfig*.json'):
        shutil.copy2(source, destination / source.name)
    for name in ('package.json', 'pnpm-workspace.yaml', 'pnpm-lock.yaml'):
        shutil.copy2(repository / name, destination / name)
    for name in ('.env', '.env.local', '.env.production'):
        for path in destination.rglob(name):
            if path.is_file():
                path.unlink()
    artifacts = install_linux_artifacts(destination)
    record = {'repository': str(repository), 'runtime': str(destination), 'platform': 'linux/amd64',
              'nodeEntry': '/harness/apps/cli/src/bin.ts', 'linuxArtifacts': artifacts,
              'omittedHostData': ['root .env', 'root .git', 'root .artifacts', 'dataset grader and solution']}
    (destination / 'runtime-manifest.json').write_text(json.dumps(record, indent=2) + '\n')
    return record
