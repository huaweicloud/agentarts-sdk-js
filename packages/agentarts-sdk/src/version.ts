import { readFileSync } from 'node:fs';

// The published package manifest is also shipped alongside dist.
const { name, version } = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
) as { name: string; version: string };

export const SDK_DISTRIBUTION = name;
export const SDK_VERSION = version;
export const SDK_PRODUCT = 'agentarts-sdk-nodejs';
export const SDK_AUTHOR = 'Huawei Cloud AgentArts Team';

export const __version__ = SDK_VERSION;
export const __author__ = SDK_AUTHOR;
