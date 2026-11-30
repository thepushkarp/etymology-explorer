/**
 * User-Agent sent to every source host.
 *
 * Wikimedia's User-Agent policy asks automated clients to identify themselves
 * with a way to reach the operator; generic or missing agents (Node sends just
 * "node") are throttled first. The project URL and repository satisfy that
 * without putting a personal address in the code.
 */
export const SOURCE_USER_AGENT =
  'EtymologyExplorer/1.0 (https://etymex.com; https://github.com/thepushkarp/etymology-explorer)'
