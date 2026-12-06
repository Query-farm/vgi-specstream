#!/usr/bin/env python3
"""Offline SpecStream contract fixture, shared by unit and SQL tests."""
import argparse
import json
import os
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

REQUESTS = []
ATTEMPTS = {}
LOCK = threading.Lock()


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *_args):
        pass

    def send(self, status, body, headers=None):
        payload = json.dumps(body).encode()
        self.send_response(status)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(payload)))
        for key, value in (headers or {}).items():
            self.send_header(key, value)
        self.end_headers()
        self.wfile.write(payload)

    def do_GET(self):
        if self.path == '/stats':
            self.send(200, REQUESTS)
            return
        parsed = urlparse(self.path)
        if parsed.path != '/customsearch/v1':
            self.send(404, {})
            return
        params = {k: v[0] for k, v in parse_qs(parsed.query).items()}
        self.handle_api(parsed.path, params)

    def do_POST(self):
        try:
            body = json.loads(self.rfile.read(int(self.headers.get('Content-Length', 0))))
        except (ValueError, TypeError):
            self.send(400, {})
            return
        self.handle_api(self.path, body)

    def handle_api(self, path, body):
        key = self.headers.get('Idempotency-Key')
        with LOCK:
            REQUESTS.append({'method': self.command, 'path': path, 'body': body, 'idempotency_key': key})
            ATTEMPTS[key] = ATTEMPTS.get(key, 0) + 1
            attempt = ATTEMPTS[key]
        q = body.get('q', '')
        tenant = q.split(' ', 1)[0].removeprefix('tenant:') if q.startswith('tenant:') else None
        urls = body.get('urls', [])
        if not tenant and urls:
            host = urlparse(urls[0]).hostname
            tenant = {'alpha.example.test': 'alpha', 'beta.example.test': 'beta'}.get(host)
        expected = f'Bearer tenant-{tenant}-token' if tenant else 'Bearer test-token'
        if self.headers.get('Authorization') != expected:
            self.send(401, {'error': 'invalid API key'})
            return
        if not key or 'key' in body:
            self.send(400, {'error': 'idempotency header required; use bearer auth'})
            return
        if os.environ.get('MOCK_API_FLAKY') == '1' and attempt == 1:
            self.send(429, {'error': 'rate limited'}, {'Retry-After': '0'})
            return
        if q in ('slow', 'shutdown-slow'):
            time.sleep(11)
        if tenant:
            time.sleep(0.01)
        if q and q.startswith('error:'):
            self.send(int(q.split(':')[1]), {'error': 'remote body intentionally omitted by worker'}, {'Retry-After': '0'})
            return
        if path in ('/v1/web-search', '/customsearch/v1'):
            if not isinstance(q, str) or 'query' in body:
                self.send(422, {'error': 'q is required'})
                return
            num = int(body.get('num', 10))
            start = (int(body.get('page', 1)) - 1) * num if path == '/v1/web-search' else int(body.get('start', 1)) - 1
            size = 0 if q == 'empty' else 25
            indices = list(range(start + 1, min(start + num, size) + 1))
            meta = {'request_id': f'fixture-search-{tenant}' if tenant else 'fixture-search', 'took_ms': 12, 'price_usd': 0.001}
            if path == '/v1/web-search':
                if not 1 <= num <= 100 or body.get('speed') not in ('fast', 'default'):
                    self.send(422, {})
                    return
                sources = [{'url': f'https://example.com/{i}', 'title': f'Result {i}', 'snippet': f'Snippet {i}',
                            **({'site': 'example.com', 'cited': False} if i != 2 else {})} for i in indices]
                self.send(200, {'data': {**meta, 'query': q, 'sources': sources,
                    'next_page': int(body.get('page', 1)) + 1 if start + num < size else None,
                    'answer': {'value': 'DuckDB', 'page': 'https://duckdb.org/'} if body.get('speed') == 'default' else None}})
            else:
                if not 1 <= num <= 10:
                    self.send(400, {})
                    return
                items = [{'title': f'Result {i}', 'link': f'https://example.com/{i}',
                          'displayLink': 'example.com', 'snippet': f'Snippet {i}', 'pagemap': {}} for i in indices]
                self.send(200, {'kind': 'customsearch#search', 'specstream': meta,
                    'queries': {'nextPage': [{'startIndex': start + num + 1}]} if start + num < size else {},
                    **({'items': items} if items else {})})
            return
        if path == '/v1/extract':
            urls = body.get('urls', [])
            fmt = body.get('format')
            if not 1 <= len(urls) <= 20 or fmt not in ('markdown', 'text', 'html'):
                self.send(400, {})
                return
            results = []
            for url in dict.fromkeys(urls):
                blocked = 'blocked' in url
                results.append({'url': url, 'status': 'blocked' if blocked else 'ok',
                    'title': None if blocked else 'Example Domain',
                    'text': '' if blocked else {'markdown': '# Example Domain\n\nExample content.',
                        'text': 'Example Domain\n\nExample content.', 'html': '<h1>Example Domain</h1>'}[fmt],
                    'published': None, 'text_truncated': False, 'read_from': None if blocked else 'live',
                    'reason': 'robots.txt' if blocked else None})
            self.send(200, {'data': {'request_id': f'fixture-extract-{tenant}' if tenant else 'fixture-extract', 'took_ms': 7,
                'price_usd': 0.0008 * sum(r['status'] == 'ok' for r in results), 'results': results}})
            return
        self.send(404, {})


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--port', type=int, default=0)
    args = parser.parse_args()
    ThreadingHTTPServer.request_queue_size = 128
    server = ThreadingHTTPServer(('127.0.0.1', args.port), Handler)
    print(f'PORT:{server.server_port}', flush=True)
    server.serve_forever()
