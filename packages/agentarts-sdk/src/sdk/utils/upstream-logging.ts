/**
 * Switch off the logging of the upstream Huawei Cloud SDK.
 *
 * `@huaweicloud/huaweicloud-sdk-core` 3.1.226 logs the whole failing axios request at ERROR
 * level, including the headers (Authorization, X-Security-Token) and the body, and its client
 * builder does not forward `UserOptions.logger`. Every upstream logger writes to one log4js
 * logger, including the HTTP clients core creates on its own for the project/domain id lookup
 * and the IdP token exchange, so that logger is switched off as a whole.
 */

import { Logger4jInstance } from '@huaweicloud/huaweicloud-sdk-core/logger/log4jLogger.js';

let disabled = false;

/** Turn off all upstream SDK log output; safe to call repeatedly. */
export function disableUpstreamLogging(): void {
  if (disabled) {
    return;
  }
  Logger4jInstance.level = 'off';
  disabled = true;
}
