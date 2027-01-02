/**
 * Unit tests for the Dockerfile rendered by the AgentArts CLI.
 *
 * Ported 1:1 from `tests/unit/toolkit/utils/test_docker_template.py`.
 */

import { describe, it, expect } from 'vitest';

import { renderDockerfile } from 'agentarts-sdk/toolkit/utils/templates/docker/index';

describe('renderDockerfile', () => {
  it('makes /app readable regardless of the build host umask', () => {
    // `COPY . .` carries the build host's umask into the image.
    //
    // On EulerOS (umask 0027) that is 0640/0750, and chown only fixes ownership.
    // The image must therefore widen the mode bits, otherwise any runtime UID
    // other than appuser cannot read /app and the container never starts.
    const dockerfile = renderDockerfile();

    expect(dockerfile).toContain('chmod -R a+rX /app');
    expect(dockerfile.indexOf('COPY . .')).toBeLessThan(dockerfile.indexOf('chmod -R a+rX /app'));
    expect(dockerfile.indexOf('chmod -R a+rX /app')).toBeLessThan(dockerfile.indexOf('USER appuser'));
  });

  it('uses uid/gid 1001 for node base images (the image already owns 1000)', () => {
    const dockerfile = renderDockerfile();

    expect(dockerfile).toContain('groupadd -g 1001 appuser');
    expect(dockerfile).toContain('useradd -u 1001 -g 1001');
    expect(dockerfile).toContain('USER appuser');
  });

  it('keeps uid/gid 1000 for custom base images', () => {
    const dockerfile = renderDockerfile('python:3.12-slim');

    expect(dockerfile).toContain('groupadd -g 1000 appuser');
    expect(dockerfile).toContain('useradd -u 1000 -g 1000');
  });

  it('detects node base images behind a registry prefix', () => {
    const dockerfile = renderDockerfile('docker.io/library/node:22');

    expect(dockerfile).toContain('groupadd -g 1001 appuser');
    expect(dockerfile).toContain('useradd -u 1001 -g 1001');
  });

  it('keeps explicit uid/gid values for node base images', () => {
    const dockerfile = renderDockerfile('node:22', null, null, 8080, 'appuser', 1200, 1201);

    expect(dockerfile).toContain('groupadd -g 1201 appuser');
    expect(dockerfile).toContain('useradd -u 1200 -g 1201');
  });
});
