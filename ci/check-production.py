#!/usr/bin/env python3
"""Stock DuckDB integration: private credentials, authenticated HTTP and concurrent accounts.

Starts only offline fixtures. --location checks an already-running worker (e.g. Docker).
"""
import argparse
from concurrent.futures import ThreadPoolExecutor
import http.client
import json
import os
from pathlib import Path
import runpy
import secrets
import selectors
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.error import HTTPError
from urllib.request import Request, urlopen
from urllib.parse import urlparse

import duckdb

ROOT = Path(__file__).resolve().parents[1]


def literal(value):
    return "'" + str(value).replace("'", "''") + "'"


def connection(repository, install=False):
    con = duckdb.connect(config={'extension_repository_directory': repository})
    con.execute("SET allow_extension_repositories = 'allowed'")
    con.execute("CREATE EXTENSION REPOSITORY IF NOT EXISTS query_farm WITH PREFIX 'https://duckdb-extensions.query.farm'")
    if install:
        con.execute('INSTALL vgi FROM query_farm')
        con.execute('INSTALL httpfs')
    con.execute('LOAD vgi FROM query_farm; LOAD httpfs')
    return con


def attach(con, location, alias, key=None, secret_name=None, bearer=None):
    parts = ['TYPE vgi', 'LOCATION ' + literal(location)]
    if key is not None:
        parts.append('API_KEY ' + literal(key))
    if secret_name:
        parts.append('SECRET_NAME ' + literal(secret_name))
    if bearer:
        parts.append('BEARER_TOKEN ' + literal(bearer))
    con.execute("ATTACH 'specstream' AS " + alias + ' (' + ', '.join(parts) + ')')


def check_error(action, expected):
    try:
        action()
    except Exception as error:
        if expected and expected.lower() not in str(error).lower():
            raise AssertionError(f'Unexpected error (expected {expected})') from None
        return
    raise AssertionError('Expected operation to fail')


def credential_checks(location, repository, bearer=None):
    with connection(repository) as con:
        attach(con, location, 'explicit', key='test-token', bearer=bearer)
        assert con.execute("SELECT count(*) FROM explicit.main.web_search('DuckDB', num := 2)").fetchone() == (2,)
        databases = con.execute("SELECT d::VARCHAR FROM duckdb_databases() d WHERE database_name='explicit'").fetchone()[0]
        assert 'test-token' not in databases
        if bearer:
            assert bearer not in databases
        con.execute("CREATE SECRET default_bad (TYPE specstream, API_KEY 'bad-token')")
        assert con.execute("SELECT count(*) FROM explicit.main.read('https://example.com/')").fetchone() == (1,)
        con.execute("CREATE SECRET chosen (TYPE specstream, API_KEY 'test-token')")
        attach(con, location, 'named', secret_name='chosen', bearer=bearer)
        assert con.execute("SELECT count(*) FROM named.main.custom_search('DuckDB', num := 2)").fetchone() == (2,)
        attach(con, location, 'missing', secret_name='missing', bearer=bearer)
        check_error(lambda: con.execute("SELECT * FROM missing.main.web_search('DuckDB')"), '')
        attach(con, location, 'wrong', key='wrong-token', bearer=bearer)
        check_error(lambda: con.execute("SELECT * FROM wrong.main.web_search('DuckDB')"), 'HTTP 401')
        # Scoped credentials must remain isolated after another attachment fails.
        assert con.execute("SELECT count(*) FROM explicit.main.web_search('DuckDB', num := 2)").fetchone() == (2,)
        con.execute('DROP SECRET chosen')
        check_error(lambda: con.execute("SELECT * FROM named.main.read('https://example.com/')"), '')
    return 8


def concurrent_checks(location, repository, bearer, clients, iterations):
    def client(index):
        tenant = 'alpha' if index % 2 == 0 else 'beta'
        with connection(repository) as con:
            if index % 3 == 0:
                # First attach registers the secret type; then choose the key explicitly by name.
                attach(con, location, 'registration', key='test-token', bearer=bearer)
                con.execute(f"CREATE SECRET account (TYPE specstream, API_KEY 'tenant-{tenant}-token')")
                attach(con, location, 'account', secret_name='account', bearer=bearer)
            else:
                attach(con, location, 'account', key=f'tenant-{tenant}-token', bearer=bearer)
            for i in range(iterations):
                query = literal(f'tenant:{tenant} client{index} query{i}')
                if i % 4 == 0:
                    rows = con.execute(f"SELECT request_id FROM account.main.web_search({query}, num := 3)").fetchall()
                    assert rows == [(f'fixture-search-{tenant}',)] * 3
                elif i % 4 == 1:
                    rows = con.execute(f"SELECT request_id FROM account.main.custom_search({query}, num := 2)").fetchall()
                    assert rows == [(f'fixture-search-{tenant}',)] * 2
                elif i % 4 == 2:
                    rows = con.execute(f"SELECT request_id, status FROM account.main.read('https://{tenant}.example.test/')").fetchall()
                    assert rows == [(f'fixture-extract-{tenant}', 'ok')]
                else:
                    rows = con.execute(f"SELECT request_id, status FROM account.main.extract_pages(['https://{tenant}.example.test/', 'https://{tenant}.example.test/second'])").fetchall()
                    assert rows == [(f'fixture-extract-{tenant}', 'ok')] * 2
        return iterations
    with ThreadPoolExecutor(max_workers=clients) as pool:
        return sum(pool.map(client, range(clients)))


def http_status(url, bearer=None, method="GET"):
    try:
        with urlopen(Request(url, method=method, headers={'Authorization': 'Bearer ' + bearer} if bearer else {}), timeout=5) as response:
            return response.status
    except HTTPError as error:
        return error.code


def start_worker(env, log):
    process = subprocess.Popen([str(ROOT / 'bin/vgi-specstream-worker'), '--http', '--host', '0.0.0.0', '--port', '0'],
        env=env, stdout=subprocess.PIPE, stderr=log, text=True)
    with selectors.DefaultSelector() as selector:
        selector.register(process.stdout, selectors.EVENT_READ)
        if not selector.select(20):
            process.terminate()
            raise RuntimeError('HTTP worker did not report its port')
        line = process.stdout.readline().strip()
    if not line.startswith('PORT:'):
        raise RuntimeError('HTTP worker failed to start; inspect the test log')
    return process, 'http://127.0.0.1:' + line.split(':')[1]


def round_robin_proxy(locations):
    """Route every HTTP request independently, without session affinity or shared SQLite."""
    targets = [urlparse(location) for location in locations]
    counts = [0] * len(targets)
    lock = threading.Lock()

    class Proxy(BaseHTTPRequestHandler):
        protocol_version = 'HTTP/1.1'

        def log_message(self, *_args):
            pass

        def forward(self):
            with lock:
                index = sum(counts) % len(targets)
                counts[index] += 1
            target = targets[index]
            body = self.rfile.read(int(self.headers.get('Content-Length', 0)))
            hop = {'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
                   'te', 'trailer', 'transfer-encoding', 'upgrade', 'host', 'content-length'}
            headers = {key: value for key, value in self.headers.items() if key.lower() not in hop}
            upstream = http.client.HTTPConnection(target.hostname, target.port, timeout=65)
            try:
                upstream.request(self.command, self.path, body=body, headers=headers)
                response = upstream.getresponse()
                data = response.read()
                self.send_response(response.status)
                for key, value in response.getheaders():
                    if key.lower() not in hop:
                        self.send_header(key, value)
                self.send_header('Content-Length', str(len(data)))
                self.end_headers()
                if self.command != 'HEAD':
                    self.wfile.write(data)
            finally:
                upstream.close()

        do_GET = do_HEAD = do_POST = forward

    proxy = ThreadingHTTPServer(('127.0.0.1', 0), Proxy)
    threading.Thread(target=proxy.serve_forever, daemon=True).start()
    return proxy, f'http://127.0.0.1:{proxy.server_port}', counts


def shutdown_check(worker, location, repository, token, fixture):
    def slow_query():
        with connection(repository) as con:
            attach(con, location, 'draining', key='test-token', bearer=token)
            return con.execute("SELECT count(*) FROM draining.main.web_search('shutdown-slow', num := 1)").fetchone()
    with ThreadPoolExecutor(max_workers=1) as pool:
        result = pool.submit(slow_query)
        for attempt in range(100):
            with urlopen(f'http://127.0.0.1:{fixture.server_port}/stats', timeout=2) as response:
                requests = json.load(response)
            if any(item['body'].get('q') == 'shutdown-slow' for item in requests):
                break
            if attempt == 99:
                raise AssertionError('Slow request did not reach upstream before shutdown')
            time.sleep(0.05)
        worker.terminate()
        assert result.result(timeout=20) == (1,), 'Active query was interrupted by SIGTERM'
    assert worker.wait(timeout=10) == 0, 'Worker did not exit cleanly after draining'


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--location')
    parser.add_argument('--clients', type=int, default=8)
    parser.add_argument('--iterations', type=int, default=25)
    parser.add_argument('--replicas', type=int, choices=[1, 2], default=1)
    args = parser.parse_args()
    if not 1 <= args.clients <= 32 or not 1 <= args.iterations <= 1000:
        parser.error('clients must be 1..32 and iterations 1..1000')
    if args.location and args.replicas != 1:
        parser.error('--replicas starts local workers; it cannot be combined with --location')
    fixture = worker = proxy = None
    workers = []
    routed_requests = []
    token = os.environ.get('SPECSTREAM_WORKER_TOKEN') if args.location else secrets.token_hex(32)
    started = time.monotonic()
    with tempfile.TemporaryDirectory(prefix='specstream-production-') as directory:
        log_path = Path(directory) / 'worker.log'
        with log_path.open('w+') as log:
            try:
                with connection(directory, install=True) as con:
                    version = con.execute("SELECT extension_version FROM duckdb_extensions() WHERE extension_name='vgi'").fetchone()[0]
                location = args.location
                stdio_checks = 0
                if not location:
                    handler = runpy.run_path(str(ROOT / 'test/mock_api/specstream.py'))['Handler']
                    ThreadingHTTPServer.request_queue_size = 128
                    fixture = ThreadingHTTPServer(('127.0.0.1', 0), handler)
                    threading.Thread(target=fixture.serve_forever, daemon=True).start()
                    env = {**os.environ, 'SPECSTREAM_API_BASE_URL': f'http://127.0.0.1:{fixture.server_port}',
                        'SPECSTREAM_API_KEY': 'bad-env-token', 'SPECSTREAM_WORKER_TOKEN': token,
                        'VGI_SIGNING_KEY': secrets.token_hex(32), 'MOCK_API_FLAKY': '0'}
                    # Fresh subprocesses inherit a wrong default to prove explicit credentials win.
                    os.environ['SPECSTREAM_API_BASE_URL'] = env['SPECSTREAM_API_BASE_URL']
                    os.environ['SPECSTREAM_API_KEY'] = 'bad-env-token'
                    stdio_checks = credential_checks(str(ROOT / 'bin/vgi-specstream-worker'), directory)
                    locations = []
                    for index in range(args.replicas):
                        replica_env = {**env, 'VGI_WORKER_SQLITE_PATH': str(Path(directory) / f'replica-{index}.sqlite')}
                        process, address = start_worker(replica_env, log)
                        workers.append(process)
                        locations.append(address)
                    if args.replicas == 1:
                        worker, location = workers[0], locations[0]
                    else:
                        proxy, location, routed_requests = round_robin_proxy(locations)
                assert location and token
                assert http_status(location + '/health') == 200
                assert http_status(location + '/catalog', method='POST') == 401
                assert http_status(location + '/catalog', 'wrong', method='POST') == 401
                checks = credential_checks(location, directory, token)
                completed = concurrent_checks(location, directory, token, args.clients, args.iterations)
                # A response slower than Bun's default idle timeout must still succeed.
                with connection(directory) as con:
                    attach(con, location, 'slow', key='test-token', bearer=token)
                    assert con.execute("SELECT count(*) FROM slow.main.web_search('slow', num := 1)").fetchone() == (1,)
                if worker:
                    shutdown_check(worker, location, directory, token, fixture)
                if proxy:
                    assert all(count > 0 for count in routed_requests), 'Every replica must receive requests'
                log.flush()
                log.seek(0)
                stderr = log.read()
                for secret in [token, 'test-token', 'tenant-alpha-token', 'tenant-beta-token']:
                    assert secret not in stderr, 'Credential appeared in worker logs'
                print(json.dumps({'status': 'passed', 'duckdb': duckdb.__version__, 'vgi': version,
                    'stdio_credential_checks': stdio_checks, 'http_credential_checks': checks,
                    'concurrent_clients': args.clients, 'queries': completed, 'slow_response_seconds': 11,
                    'active_query_drained_on_sigterm': worker is not None,
                    'replicas': args.replicas, 'requests_per_replica': routed_requests,
                    'elapsed_seconds': round(time.monotonic() - started, 3)}, indent=2))
            finally:
                if proxy:
                    proxy.shutdown()
                    proxy.server_close()
                for process in workers:
                    process.terminate()
                    try:
                        process.wait(timeout=10)
                    except subprocess.TimeoutExpired:
                        process.kill()
                        process.wait()
                if fixture:
                    fixture.shutdown()
                    fixture.server_close()


if __name__ == '__main__':
    main()
