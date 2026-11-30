import base64
import hashlib
import http.server
import io
import json
import os
from pathlib import Path, PurePosixPath
import re
import signal
import socketserver
import stat
import subprocess
import sys
import tempfile
import zipfile


MAX_PACKAGE = 50 * 1024**2
MAX_EXPANDED = 300 * 1024**2
MAX_ARTIFACT = 32 * 1024**2
MAX_REQUEST = 4 * ((MAX_PACKAGE + 2) // 3) + 1024**2
ENTRYPOINT = 'scripts/render_pptx.py'
SCRIPT_UID = 65534


def open_archive(request):
    content = base64.b64decode(request['archive'], validate=True)
    if not 0 < len(content) <= MAX_PACKAGE or hashlib.sha256(content).hexdigest() != request['sha256']:
        raise ValueError('invalid package checksum or size')
    return zipfile.ZipFile(io.BytesIO(content))


def entries(archive):
    seen = set()
    expanded = 0
    infos = archive.infolist()
    if not 0 < len(infos) <= 30_000:
        raise ValueError('invalid package entry count')
    wrapped = all(PurePosixPath(info.orig_filename).parts[:1] == ('pptx',) for info in infos)
    for info in infos:
        name = info.orig_filename
        path = PurePosixPath(name)
        kind = stat.S_IFMT(info.external_attr >> 16)
        key = path.as_posix().casefold()
        if (not path.parts or path.is_absolute() or '..' in path.parts or '\\' in name or ':' in name
                or any(ord(character) < 32 for character in name) or key in seen or info.flag_bits & 1
                or kind not in (0, stat.S_IFDIR if info.is_dir() else stat.S_IFREG)):
            raise ValueError('unsafe package entry')
        seen.add(key)
        expanded += info.file_size
        if expanded > MAX_EXPANDED:
            raise ValueError('expanded package too large')
        if wrapped:
            if len(path.parts) == 1:
                if not info.is_dir():
                    raise ValueError('invalid package root')
                continue
            path = PurePosixPath(*path.parts[1:])
        yield path, info


def instructions(archive):
    paths = dict(entries(archive))
    result = []
    for name in ('SKILL.md', 'reference/source-json.md'):
        info = paths.get(PurePosixPath(name))
        if info is None or info.is_dir() or info.file_size > 65_536:
            raise ValueError('missing presentation instructions')
        result.append(archive.read(info).decode('utf-8'))
    return {'instructions': '\n\n'.join(result)}


def render(archive, request):
    name, mode, source = request['output'], request['mode'], request['source']
    if (not isinstance(name, str) or not re.fullmatch(r'[\w][\w. -]{0,94}\.pptx', name)
            or mode not in ('general', 'baowu') or not isinstance(source, dict) or not isinstance(source.get('pages'), list)):
        raise ValueError('invalid presentation request')
    source_json = json.dumps(source, ensure_ascii=False, allow_nan=False)
    if len(source_json.encode()) > 512 * 1024:
        raise ValueError('presentation source too large')
    with tempfile.TemporaryDirectory(prefix='presentation-') as directory:
        root = Path(directory)
        skill, inputs, outputs, scratch = [root / part for part in ('skill', 'inputs', 'outputs', 'scratch')]
        for path in (skill, inputs, outputs, scratch):
            path.mkdir()
        for path, info in entries(archive):
            target = skill.joinpath(*path.parts)
            if info.is_dir():
                target.mkdir(parents=True, exist_ok=True)
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            with archive.open(info) as stream, target.open('xb') as file:
                while chunk := stream.read(65_536):
                    file.write(chunk)
        (inputs / 'source.json').write_text(source_json, encoding='utf-8')
        environment = {'PATH': '/usr/local/bin:/usr/bin:/bin', 'LANG': 'C.UTF-8', 'HOME': str(scratch),
                       'TMPDIR': str(scratch), 'TEMP_DIR': str(scratch), 'INPUT_DIR': str(inputs),
                       'OUTPUT_DIR': str(outputs), 'SKILL_PACKAGE_DIR': str(skill), 'PYTHONDONTWRITEBYTECODE': '1'}
        # The process cannot read the IPC directory or modify the package.
        for path in (root, *skill.rglob('*'), inputs, inputs / 'source.json', skill):
            path.chmod(0o755 if path.is_dir() else 0o644)
        for path in (outputs, scratch):
            path.chmod(0o700)
            os.chown(path, SCRIPT_UID, SCRIPT_UID)
        with tempfile.TemporaryFile(dir=scratch) as stdout, tempfile.TemporaryFile(dir=scratch) as stderr:
            command = [sys.executable, '-B', str(skill / ENTRYPOINT), mode, 'source.json', '--output', name]
            child = subprocess.Popen(command, cwd=outputs, env=environment, stdin=subprocess.DEVNULL,
                                     stdout=stdout, stderr=stderr, start_new_session=True,
                                     user=SCRIPT_UID, group=SCRIPT_UID, extra_groups=[])
            try:
                child.wait(timeout=115)
            except subprocess.TimeoutExpired:
                os.killpg(child.pid, signal.SIGKILL)
                child.wait()
                return {'success': False, 'error': {'code': 'PRESENTATION_TIMEOUT'}}
            if child.returncode:
                stderr.seek(0)
                return {'success': False, 'error': safe_render_error(stderr.read(24_000), root)}
            stdout.seek(0)
            report = json.loads(stdout.read(65_536))
        output = outputs / name
        result_path = Path(report.get('final_pptx', ''))
        if (report.get('success') is not True or report.get('completion') != 'validated_pptx_ready'
                or report.get('structural_validated') is not True or report.get('content_validated') is not True
                or result_path.name != name or type(report.get('slide_count')) is not int or report['slide_count'] < 1):
            raise ValueError('missing validated presentation artifact')
        with os.fdopen(os.open(output, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as file:
            info = os.fstat(file.fileno())
            if not stat.S_ISREG(info.st_mode) or not 0 < info.st_size <= MAX_ARTIFACT:
                raise ValueError('invalid presentation artifact')
            artifact = file.read(MAX_ARTIFACT + 1)
            if len(artifact) != info.st_size:
                raise ValueError('invalid presentation artifact size')
        return {'success': True, 'slide_count': report['slide_count'], 'sha256': hashlib.sha256(artifact).hexdigest(),
                'artifact': base64.b64encode(artifact).decode('ascii')}


def safe_render_error(output, root):
    try:
        error = json.loads(output.decode('utf-8').replace(str(root), '<workspace>'))
        if isinstance(error, dict):
            return {key: error[key] for key in ('code', 'message', 'issues') if key in error}
    except (UnicodeError, ValueError):
        pass
    return {'code': 'PRESENTATION_RENDER_FAILED'}


class Handler(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        self.connection.settimeout(15)
        try:
            length = int(self.headers.get('Content-Length', '0'))
            if self.path not in ('/instructions', '/render') or not 0 < length <= MAX_REQUEST:
                self.reply(400, {'error': 'invalid request'})
                return
            request = json.loads(self.rfile.read(length))
            with open_archive(request) as archive:
                result = instructions(archive) if self.path == '/instructions' else render(archive, request)
            self.reply(422 if result.get('success') is False else 200, result)
        except (ValueError, zipfile.BadZipFile, KeyError, OSError, TypeError):
            self.reply(400, {'error': 'skill sandbox request rejected'})

    def reply(self, status, result):
        body = json.dumps(result, ensure_ascii=False).encode('utf-8')
        try:
            self.send_response(status)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        except (OSError, TimeoutError):
            pass

    def log_message(self, *_):
        pass


if __name__ == '__main__':
    endpoint = Path(sys.argv[1])
    endpoint.unlink(missing_ok=True)
    os.umask(0o077)
    with socketserver.UnixStreamServer(str(endpoint), Handler) as server:
        os.chown(endpoint, 0, 1000)
        endpoint.chmod(0o660)
        server.serve_forever()
