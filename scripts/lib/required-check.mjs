export const REQUIRED_CHECK_NAME = 'check';
export const GITHUB_ACTIONS_APP_ID = 15368;

/**
 * @typedef {{
 *   id: number,
 *   name: string,
 *   head_sha: string,
 *   status: string,
 *   conclusion: string | null,
 *   run_attempt?: number | null,
 *   details_url?: string | null,
 *   html_url?: string | null,
 *   app?: { id?: number } | null,
 * }} GitHubCheckRun
 */

/**
 * SHA と名前で絞った API 応答に識別できない行があれば、古い成功を採用できない。
 * @param {GitHubCheckRun[]} checks
 * @param {string} headSha
 * @param {string} name
 * @param {number} appId
 * @returns {{state:'unknown'} | {state:'missing'} | {state:'found',run:GitHubCheckRun}}
 */
export function selectRequiredCheck(checks, headSha, name, appId) {
  if (!Array.isArray(checks)) return { state: 'unknown' };
  let latest;
  for (const run of checks) {
    const source = run?.app?.id;
    if (
      run?.name !== name ||
      run.head_sha !== headSha ||
      typeof source !== 'number' ||
      !Number.isSafeInteger(source) ||
      source < 1
    )
      return { state: 'unknown' };
    if (source !== appId) continue;
    if (!latest || run.id > latest.id) latest = run;
  }
  return latest ? { state: 'found', run: latest } : { state: 'missing' };
}
