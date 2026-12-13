"""Check the current stable release from its checkout. No write access or tokens needed."""
import base64
import hashlib
import io
import json
from pathlib import Path
import subprocess
import tarfile
from urllib.request import Request, urlopen
import zipfile

ROOT = Path(__file__).resolve().parents[1]
PACKAGE = 'cortico-world-humanlike-alont1'
REPO = 'alont123/' + PACKAGE
REMOTE = 'https://github.com/' + REPO
REGISTRY = 'https://registry.npmjs.org/' + PACKAGE


def require(ok, message):
    if not ok:
        raise SystemExit(message)


def get(url):
    request = Request(url, headers={'User-Agent': 'humanlike-release-check'})
    with urlopen(request, timeout=45) as response:
        data = response.read(32 * 1024**2 + 1)
    require(len(data) <= 32 * 1024**2, 'Unexpected download size')
    return data


def git(*args):
    return subprocess.check_output(['git', *args], cwd=ROOT).decode().strip()


def main():
    manifest = json.loads((ROOT / 'package.json').read_bytes())
    require(manifest['name'] == PACKAGE, 'Wrong package')
    version = manifest['version']
    tag = 'v' + version
    stem = PACKAGE + '-' + version
    head = git('rev-parse', 'HEAD')
    tagref = 'refs/tags/' + tag
    refs = git('ls-remote', REMOTE + '.git', 'refs/heads/main', tagref, tagref + '^{}')
    remote = {ref: sha for sha, ref in (line.split() for line in refs.splitlines())}
    require(remote.get(tagref + '^{}', remote.get(tagref)) == head, 'Tag and checkout differ')
    require(remote.get('refs/heads/main') == head, 'main and checkout differ')
    npm = json.loads(get(REGISTRY + '/latest'))
    require((npm['name'], npm['version']) == (PACKAGE, version), 'npm latest differs')
    release = json.loads(get('https://api.github.com/repos/' + REPO + '/releases/latest'))
    require(release['tag_name'] == tag and not release['draft'] and not release['prerelease'],
            'GitHub latest differs')
    assets = {a['name']: a for a in release['assets']}

    def asset(suffix):
        name = stem + suffix
        require(name in assets, 'Missing ' + name)
        url = REMOTE + '/releases/download/' + tag + '/' + name
        require(assets[name]['browser_download_url'] == url, 'Unexpected asset URL')
        data = get(url)
        print(hashlib.sha256(data).hexdigest(), name)
        return data

    tgz = asset('.tgz')
    tarball = REGISTRY + '/-/' + stem + '.tgz'
    require(npm['dist']['tarball'] == tarball and tgz == get(tarball), 'Tarballs differ')
    sri = 'sha512-' + base64.b64encode(hashlib.sha512(tgz).digest()).decode()
    require(npm['dist']['integrity'] == sri, 'npm integrity differs')
    tracked = set(git('ls-tree', '-r', '--name-only', 'HEAD').splitlines())
    files = {p for p in tracked if not p.startswith('.github/')}
    with zipfile.ZipFile(io.BytesIO(asset('-dev.zip'))) as source:
        names = {stem + '/' + p for p in files}
        require(set(source.namelist()) == names and len(source.namelist()) == len(names),
                'Source archive file list differs')
        for path in files:
            blob = subprocess.check_output(['git', 'show', 'HEAD:' + path], cwd=ROOT)
            require(source.read(stem + '/' + path) == blob, 'Source differs at ' + path)
        with tarfile.open(fileobj=io.BytesIO(tgz), mode='r:gz') as package:
            seen = set()
            for entry in package:
                path = entry.name.removeprefix('package/')
                require(entry.isfile() and entry.name == 'package/' + path and path in files
                        and path not in seen, 'Unexpected tar entry ' + entry.name)
                require(package.extractfile(entry).read() == source.read(stem + '/' + path),
                        'npm differs at ' + path)
                seen.add(path)
            require('package.json' in seen and 'src/index.ts' in seen, 'Incomplete package')
    print(tag, head, len(files), 'source files,', len(seen), 'npm files verified')


if __name__ == '__main__':
    main()
