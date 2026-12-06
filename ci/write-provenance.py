#!/usr/bin/env python3
"""Emit a SLSA v1 predicate for the release job to sign with its GitHub OIDC identity.

This is portable provenance, not a claim of an independently assessed SLSA level.
No credentials or arbitrary environment variables are included.
"""
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import shlex


def predicate(env):
    repository = env['GITHUB_REPOSITORY']
    commit = env['GITHUB_SHA']
    ref = env['GITHUB_REF']
    source = f'https://github.com/{repository}'
    return {
        'buildDefinition': {
            'buildType': source + '/.github/workflows/release-private.yml@' + commit,
            'externalParameters': {
                'source': source, 'ref': ref, 'target': env['BUILD_TARGET'],
                'entry': env['BUILD_ENTRY'], 'bunVersion': env['BUN_VERSION'],
                'extraBuildArguments': shlex.split(env['BUILD_EXTRA_ARGS']),
            },
            'internalParameters': {'runnerEnvironment': 'github-hosted'},
            'resolvedDependencies': [
                {'uri': 'git+' + source + '@' + ref, 'digest': {'gitCommit': commit}},
                {'uri': source + '/blob/' + commit + '/bun.lock',
                 'digest': {'sha256': hashlib.sha256(Path('bun.lock').read_bytes()).hexdigest()}},
            ],
        },
        'runDetails': {
            'builder': {'id': source + '/.github/workflows/release-private.yml@' + ref,
                        'version': {'bun': env['BUN_VERSION']}},
            'metadata': {
                'invocationId': source + '/actions/runs/' + env['GITHUB_RUN_ID'] + '/attempts/' + env['GITHUB_RUN_ATTEMPT'],
                'startedOn': env['BUILD_STARTED_AT'],
                'finishedOn': datetime.now(timezone.utc).isoformat().replace('+00:00', 'Z'),
            },
        },
    }


if __name__ == '__main__':
    print(json.dumps(predicate(os.environ), indent=2))
