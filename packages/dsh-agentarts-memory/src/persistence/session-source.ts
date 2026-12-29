import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

interface PackageManifest {
  name?: string;
  version?: string;
  gitHead?: string;
}

export interface BuildSource {
  version: string | null;
  commit?: string;
}

function readManifest(path: string): PackageManifest {
  return JSON.parse(readFileSync(path, 'utf8')) as PackageManifest;
}

function shortCommit(value: unknown): string | undefined {
  if (typeof value === 'string' && /^[0-9a-f]{7,64}$/i.test(value)) {
    return value.slice(0, 7).toLowerCase();
  }
}

const plugin = readManifest(fileURLToPath(new URL('../../package.json', import.meta.url)));
const pluginCommit = shortCommit(plugin.gitHead);

export const pluginSource: BuildSource = {
  version: plugin.version ?? null,
  ...(pluginCommit && { commit: pluginCommit }),
};

function hostManifest(anchor: string): PackageManifest | undefined {
  try {
    // DSH reports the app-boot version. Resolve it from the running profile's
    // install anchor, where it is a host dependency.
    const manifest = readManifest(
      createRequire(anchor).resolve('@deepseek-ai/dsh-app-boot/package.json'),
    );
    if (manifest.name === '@deepseek-ai/dsh-app-boot') return manifest;
  } catch {
    // Some installations expose only the CLI package manifest.
  }
  try {
    const manifest = readManifest(anchor);
    if (manifest.name === '@deepseek-ai/dsh' || manifest.name === '@deepseek-ai/dsh-app-boot') {
      return manifest;
    }
  } catch {
    // Embedded hosts may omit the package manifest.
  }
}

export function readHostSource(profile?: Record<string, unknown>): BuildSource {
  const manifest =
    typeof profile?.installAnchor === 'string' && profile.installAnchor
      ? hostManifest(profile.installAnchor)
      : undefined;
  const version =
    (typeof profile?.runtimeVersion === 'string' && profile.runtimeVersion.trim()) ||
    manifest?.version ||
    null;
  // A package found at the anchor may differ from the launcher-reported build.
  const commit = manifest?.version === version ? shortCommit(manifest?.gitHead) : undefined;
  return { version, ...(commit && { commit }) };
}
