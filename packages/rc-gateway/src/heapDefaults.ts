/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Default V8 old-space heap ceiling (in MiB) for the gateway and for spawned
 * `qwen serve` daemons (#291). Extracted into a zero-dependency module (#313)
 * so lightweight CLI subcommands (`qwen-rc attach`) do not pull in the daemon
 * supervisor / SDK graph just to read default constants.
 */
export const DEFAULT_GATEWAY_HEAP_MB = 8192;
export const DEFAULT_DAEMON_HEAP_MB = 8192;
