#!/usr/bin/env python3
"""Verify with stock DuckDB 2.0.1, optionally using production or a packaged worker.

Run via make test-duckdb (offline HTTP fixture) or make test-live (paid API calls).
"""
import argparse
import getpass
import json
import os
from pathlib import Path
import runpy
import shlex
import subprocess
import sys
import tempfile
import threading
import time
from http.server import ThreadingHTTPServer

import duckdb

ROOT = Path(__file__).resolve().parents[1]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--live', action='store_true')
    parser.add_argument('--auth-mode', choices=['env', 'attach', 'secret'], default='env')
    parser.add_argument('--worker', type=Path, default=ROOT / 'bin/vgi-specstream-worker')
    parser.add_argument('--skill-verifier', type=Path)
    args = parser.parse_args()
    if args.skill_verifier and args.auth_mode != 'env':
        parser.error('The skill verifier requires --auth-mode env')
    os.chdir(ROOT)
    fixture = None
    if args.live:
        if not os.environ.get('SPECSTREAM_API_KEY'):
            os.environ['SPECSTREAM_API_KEY'] = getpass.getpass('SpecStream API key (not saved): ')
        os.environ.pop('SPECSTREAM_API_BASE_URL', None)
    else:
        fixture_module = runpy.run_path(str(ROOT / 'test/mock_api/specstream.py'))
        fixture = ThreadingHTTPServer(('127.0.0.1', 0), fixture_module['Handler'])
        threading.Thread(target=fixture.serve_forever, daemon=True).start()
        os.environ['SPECSTREAM_API_BASE_URL'] = f'http://127.0.0.1:{fixture.server_port}'
        os.environ['SPECSTREAM_API_KEY'] = 'test-token'
        os.environ['MOCK_API_FLAKY'] = '1'
    key = os.environ['SPECSTREAM_API_KEY']
    if args.auth_mode != 'env':
        os.environ.pop('SPECSTREAM_API_KEY', None)
    if args.worker.resolve() != (ROOT / 'bin/vgi-specstream-worker').resolve():
        # Exercise a compiled artifact without a development working directory.
        os.chdir(args.worker.resolve().parent)
    started = time.monotonic()
    try:
        if args.skill_verifier:
            return subprocess.run([sys.executable, str(args.skill_verifier), '--project', str(ROOT),
                '--output', 'verification.json'], timeout=120, check=False).returncode
        with tempfile.TemporaryDirectory(prefix='specstream-duckdb-') as work:
            con = duckdb.connect(config={'extension_repository_directory': work})
            try:
                con.execute("SET allow_extension_repositories = 'allowed'")
                con.execute("CREATE EXTENSION REPOSITORY query_farm WITH PREFIX 'https://duckdb-extensions.query.farm'")
                con.execute('INSTALL vgi FROM query_farm; LOAD vgi FROM query_farm')
                version = con.execute("SELECT extension_version FROM duckdb_extensions() WHERE extension_name = 'vgi'").fetchone()[0]
                command = shlex.quote(str(args.worker.resolve()))
                options = "TYPE vgi, LOCATION '" + command.replace("'", "''") + "'"
                if args.auth_mode == 'attach':
                    options += ", API_KEY '" + key.replace("'", "''") + "'"
                elif args.auth_mode == 'secret':
                    options += ", SECRET_NAME 'specstream_credentials'"
                con.execute("ATTACH 'specstream' (" + options + ")")
                if args.auth_mode == 'secret':
                    con.execute("CREATE SECRET specstream_credentials (TYPE specstream, API_KEY '" + key.replace("'", "''") + "')")
                if args.live:
                    queries = [
                        ('web_search', "SELECT rank, title, url, price_usd FROM specstream.main.web_search('DuckDB SQL', num := 3) ORDER BY rank"),
                        ('custom_search', "SELECT rank, title, link, price_usd FROM specstream.main.custom_search('DuckDB SQL', num := 3) ORDER BY rank"),
                        ('read', "SELECT status, title, length(text), price_usd FROM specstream.main.read('https://example.com/')"),
                        ('extract_pages', "SELECT status, title, length(text), price_usd FROM specstream.main.extract_pages(['https://example.com/', 'https://duckdb.org/'], output_format := 'text')"),
                    ]
                    results = []
                    for name, sql in queries:
                        rows = con.execute(sql).fetchall()
                        if not rows:
                            raise AssertionError(f'{name}: no live results')
                        if name in ('read', 'extract_pages'):
                            if not any(row[0] == 'ok' and row[2] > 0 for row in rows):
                                raise AssertionError(f'{name}: no successful page extraction')
                        elif not all(isinstance(row[2], str) and row[2].startswith('http') for row in rows):
                            raise AssertionError(f'{name}: missing result URLs')
                        results.append({'function': name, 'rows': len(rows), 'price_usd': rows[0][-1],
                                        'statuses': [r[0] for r in rows] if name in ('read', 'extract_pages') else None})
                    print(json.dumps({'status': 'passed', 'mode': 'production', 'engine': duckdb.__version__,
                        'vgi': version, 'auth_mode': args.auth_mode, 'checks': results, 'elapsed_seconds': round(time.monotonic() - started, 3)}, indent=2))
                else:
                    manifest = json.loads((ROOT / 'vgi-worker.json').read_text())
                    for check in manifest['checks']:
                        rows = [list(row) for row in con.execute(check['sql']).fetchall()]
                        if rows != check['rows']:
                            raise AssertionError(f"{check['name']}: expected {check['rows']!r}, got {rows!r}")
                    print(json.dumps({'status': 'passed', 'engine': duckdb.__version__, 'vgi': version,
                        'checks': len(manifest['checks']), 'worker': str(args.worker),
                        'elapsed_seconds': round(time.monotonic() - started, 3)}, indent=2))
                con.execute('DETACH specstream')
            finally:
                con.close()
    except Exception as error:
        message = str(error)
        if key:
            message = message.replace(key, '<redacted>')
        print(json.dumps({'status': 'failed', 'error': message}), file=sys.stderr)
        return 1
    finally:
        if fixture:
            fixture.shutdown()
            fixture.server_close()
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
