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

/**
 * Turn off all upstream SDK log output; safe to call repeatedly.
 *
 * Applied on every call: the host application (or a second copy of core) may run
 * `log4js.configure()` again, which restores the default level.
 */
export function disableUpstreamLogging(): void {
  Logger4jInstance.level = 'off';
}
