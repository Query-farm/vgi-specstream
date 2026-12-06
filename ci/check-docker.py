#!/usr/bin/env python3
"""Build and verify the production image with stock Linux DuckDB 2.0.1.

Uses a private fixture, dummy API credentials and disposable containers. No paid API calls.
Requires Docker; no host Python packages or Bun installation are needed.
"""
import json
import os
from pathlib import Path
import secrets
import subprocess
import time
from urllib.request import urlopen

ROOT = Path(__file__).resolve().parents[1]


def docker(*args, **kwargs):
    return subprocess.run(['docker', *args], check=True, text=True, **kwargs)


def main():
    suffix = secrets.token_hex(5)
    fixture = 'specstream-fixture-' + suffix
    worker = 'specstream-worker-' + suffix
    runner = 'specstream-check-' + suffix
    image = os.environ.get('CITEST_IMAGE', 'vgi-specstream:production-check')
    token = secrets.token_hex(32)
    env = {**os.environ, 'SPECSTREAM_WORKER_TOKEN': token, 'VGI_SIGNING_KEY': secrets.token_hex(32)}
    started = time.monotonic()
    try:
        if not os.environ.get('CITEST_IMAGE'):
            docker('build', '--tag', image, '--build-arg', 'VERSION=0.1.0', str(ROOT))
        # Both servers share a network namespace. Only the worker port is published;
        # the fake upstream remains on loopback inside that namespace.
        docker('run', '-d', '--name', fixture, '-p', '127.0.0.1::8000',
               '-v', f'{ROOT / "test/mock_api/specstream.py"}:/fixture.py:ro',
               'python:3.14-slim', 'python', '/fixture.py', '--port', '8765', capture_output=True)
        docker('run', '-d', '--name', worker, '--network', 'container:' + fixture,
               '--read-only', '--tmpfs', '/tmp:rw,noexec,nosuid,size=64m',
               '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--memory', '1g', '--cpus', '2',
               '-e', 'SPECSTREAM_WORKER_TOKEN', '-e', 'VGI_SIGNING_KEY',
               '-e', 'SPECSTREAM_API_BASE_URL=http://127.0.0.1:8765',
               '-e', 'SPECSTREAM_API_KEY=bad-env-token', image, env=env, capture_output=True)
        ports = json.loads(docker('inspect', '--format', '{{json .NetworkSettings.Ports}}', fixture,
                                 capture_output=True).stdout)
        port = ports['8000/tcp'][0]['HostPort']
        for attempt in range(60):
            try:
                with urlopen(f'http://127.0.0.1:{port}/health', timeout=1) as response:
                    if response.status == 200:
                        break
            except OSError:
                pass
            if attempt == 59:
                raise RuntimeError('Container did not become healthy')
            time.sleep(0.25)
        uid = docker('exec', worker, 'id', '-u', capture_output=True).stdout.strip()
        assert uid != '0', 'Worker must run without root'
        # Run the real Linux SQL engine against the production Linux worker image.
        docker('run', '--rm', '--name', runner, '--network', 'container:' + fixture,
               '-v', f'{ROOT / "ci/check-production.py"}:/work/ci/check-production.py:ro',
               '-e', 'SPECSTREAM_WORKER_TOKEN', 'python:3.14-slim', 'sh', '-c',
               'pip install --quiet --disable-pip-version-check --root-user-action=ignore duckdb==2.0.1 '
               '&& python /work/ci/check-production.py --location http://127.0.0.1:8000', env=env)
        assert docker('inspect', '--format', '{{.State.OOMKilled}}', worker, capture_output=True).stdout.strip() == 'false'
        logs = docker('logs', worker, capture_output=True)
        for value in [token, env['VGI_SIGNING_KEY'], 'test-token', 'tenant-alpha-token', 'tenant-beta-token']:
            assert value not in logs.stdout + logs.stderr, 'Credentials found in container logs'
        docker('stop', '--time', '250', worker, capture_output=True)
        exit_code = docker('inspect', '--format', '{{.State.ExitCode}}', worker, capture_output=True).stdout.strip()
        assert exit_code == '0', f'Worker did not stop cleanly (exit {exit_code})'
        print(json.dumps({'status': 'passed', 'platform': docker('info', '--format', '{{.OSType}}/{{.Architecture}}',
            capture_output=True).stdout.strip(), 'nonroot_uid': uid, 'read_only_root': True,
            'graceful_exit_code': int(exit_code), 'elapsed_seconds': round(time.monotonic() - started, 3)}, indent=2))
    except subprocess.CalledProcessError as error:
        # Commands carry only environment variable names, never their secret values.
        raise RuntimeError(f'Docker command failed (exit {error.returncode}); inspect the preceding output') from None
    finally:
        for container in [runner, worker, fixture]:
            subprocess.run(['docker', 'rm', '-f', container], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


if __name__ == '__main__':
    main()
