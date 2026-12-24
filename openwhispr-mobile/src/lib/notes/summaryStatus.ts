/**
 * Where a finished meeting's title and summary pass stands. A note with no value has no pass
 * waiting: it finished, or the note never had one.
 */
export type SummaryStatus = 'pending' | 'running' | 'failed';

const SUMMARY_STATUSES: ReadonlySet<string> = new Set(['pending', 'running', 'failed']);

export function parseSummaryStatus(value: string | null | undefined): SummaryStatus | null {
  return value != null && SUMMARY_STATUSES.has(value) ? (value as SummaryStatus) : null;
}

/** True while the pass is waiting to run or running. */
export function isSummaryInProgress(value: string | null | undefined): boolean {
  const status = parseSummaryStatus(value);
  return status === 'pending' || status === 'running';
}
