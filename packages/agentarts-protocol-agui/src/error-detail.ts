import type { ProtocolErrorDetail } from '@huaweicloud/agentarts-sdk/sdk/runtime';

const MAX_DETAIL_ENTRIES = 8;
const MAX_PATH_DEPTH = 8;
const MAX_PATH_SEGMENT = 64;
const MAX_MESSAGE_LENGTH = 200;

type IssueLike = {
  readonly path: readonly PropertyKey[];
  readonly code: string;
  readonly message: string;
};

function safePath(path: readonly PropertyKey[]): Array<string | number> {
  return path.slice(0, MAX_PATH_DEPTH).map((segment) =>
    typeof segment === 'number' ? segment : String(segment).slice(0, MAX_PATH_SEGMENT),
  );
}

/** Build one bounded detail entry from reviewed field names and fixed text, never values. */
export function aguiErrorDetail(
  path: readonly PropertyKey[],
  code: string,
  message: string,
  extra: { readonly limit?: number; readonly actual?: number } = {},
): ProtocolErrorDetail {
  return {
    path: safePath(path),
    code,
    message: message.slice(0, MAX_MESSAGE_LENGTH),
    ...extra,
  };
}

export function aguiValidationDetails(issues: readonly IssueLike[]): ProtocolErrorDetail[] {
  return issues.slice(0, MAX_DETAIL_ENTRIES).map((issue) =>
    aguiErrorDetail(
      issue.path,
      issue.code,
      issue.code === 'unrecognized_keys' ? 'Unrecognized properties' : issue.message,
    ),
  );
}
