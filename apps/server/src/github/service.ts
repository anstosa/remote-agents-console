import { run } from '../tmux/command.js';
import { checkoutBranch, repositoryArgs, repositoryDefaultBranch } from '../git/worktrees.js';
import { objectId } from '../git/comparison.js';
import type { Project, PullRequestCheckStatus, PullRequestComment, PullRequestComments, PullRequestIssues, PullRequestReviewThread, PullRequestSummary, Worktree } from '../domain/models.js';
import { SeenRecord } from './seen.js';
import { createPullRequest, replyToThread, rerequestReviews, resolveThread } from './writes.js';
import { at, GithubClient, GithubRequestError, graphqlError, githubRepository, githubToken, replyMarkerAtEnd, repositoryPath, type Command, type GithubRepository, type GraphqlPayload, type Request, type Token } from './github.js';

export type PullRequestCleanupStatus = 'merged' | 'closed';
export type PullRequestChoice = { number: number; title: string; branch: string; headSha: string; headOnOrigin: boolean; headRepository?: string; draft: boolean; url: string; checks?: PullRequestCheckStatus; issues?: PullRequestIssues };
export type OpenPullRequestChoices = { own: PullRequestChoice[]; others: PullRequestChoice[] };
export type RepositoryIssue = { number: number; title: string; url: string; author?: string; updatedAt?: string };
/** Why GitHub data may be missing or old: no token, a rate limit holding requests until `until`, or GitHub failing. */
export type GithubProblem = { kind: 'no-token' | 'rate-limited' | 'failing'; message: string; until?: number };
/** The last data GitHub gave, when it was fetched (never, while `fetchedAt` is absent), and why a later fetch failed. */
export type Fetched<T> = T & { fetchedAt?: number; problem?: GithubProblem };
export type BranchSummary = Fetched<{ pullRequest?: PullRequestSummary }>;
export type RepositoryPullRequests = Fetched<OpenPullRequestChoices & { issues: RepositoryIssue[] }>;
/**
 * Why a Pull request is Waiting on me: a current, unresolved Review thread someone else spoke last
 * on; failing checks; merge conflicts; a reviewer's changes requested on the head as it still is;
 * or a Review request, flagged when it was Re-requested.
 */
export type OverviewReason =
  | { kind: 'thread'; id: string; author: string; path: string }
  | { kind: 'checks' }
  | { kind: 'conflicts' }
  | { kind: 'changes'; id: string; author: string }
  | { kind: 'review'; reRequested?: true };
/** Where tapping an Overview row goes: the Worktree holding the item, or else its Project's main worktree. */
export type OverviewDestination = { kind: 'worktree' | 'project'; worktreeId: string; label: string };
/**
 * One row of the Overview. `reasons` is empty unless it is Waiting on me; `unseen` names the
 * reason instances the operator has not been shown yet, for `markSeen`. The rest are hints:
 * commits pushed since my review, an approval, a draft, the Issues a PR closes, the PRs linked to
 * an Issue, labels. `checks` is set on my own PRs only.
 */
export type OverviewItem = {
  repository: string; number: number; title: string; url: string; author?: string; updatedAt?: string;
  draft?: true; checks?: PullRequestCheckStatus; reasons: OverviewReason[]; unseen?: string[];
  newCommits?: true; approved?: true; closes?: number[]; linkedPullRequests?: number[]; labels?: string[];
  destination?: OverviewDestination;
};
/** The Overview's three lists, each GitHub's newest first, with how many GitHub found in all. */
export type Overview = Fetched<{ mine: OverviewItem[]; reviews: OverviewItem[]; issues: OverviewItem[]; totals: { mine: number; reviews: number; issues: number } }>;
/** A GitHub panel row: an Overview row, or one from the repository's own lists; `state` marks one merged or closed. */
export type PanelItem = OverviewItem & { state?: 'merged' | 'closed' };
/**
 * One repository's lists for the GitHub panel. Mine, Review requested and Assigned to me are the
 * Overview's rows for the repository; Other open and the other Issues are the rest of its open
 * lists; Merged or closed are the pull requests of its Worktrees' branches with none open. A row's
 * `destination` is only ever the Worktree holding it.
 */
export type GithubPanel = Fetched<{ mine: PanelItem[]; reviews: PanelItem[]; other: PanelItem[]; done: PanelItem[]; assigned: PanelItem[]; issues: PanelItem[] }>;
/** One check on a head: a check run or a commit status, with where to read it (http(s) only). */
export type PullRequestCheck = { name: string; status: 'passed' | 'failed' | 'pending' | 'skipped'; url?: string };
/**
 * A reviewer of a pull request: their latest submitted review (none while only asked), whether a
 * review is asked of them now (`requested`), and whether the head moved since they reviewed. `id`,
 * their node id, is what re-requesting their review names.
 */
export type PullRequestReviewer = { login: string; id?: string; bot?: true; team?: true; state?: 'approved' | 'changes' | 'commented' | 'dismissed'; requested?: true; newCommits?: true };
export type LinkedIssue = { number: number; title: string; url: string; state: 'open' | 'closed' };
/**
 * Everything the GitHub panel shows of one pull request, for any repository: its state, head and
 * mergeability, each check, its reviewers, the Issues it closes, and its conversation (the
 * description, Review threads with their diff hunks, review summaries and comments; `mine` marks
 * what the viewer wrote, so the last speaker is known). `destination` is the Worktree holding it.
 */
export type PullRequestDetail = PullRequestComments & {
  id: string; repository: string; title: string; state: 'open' | 'merged' | 'closed'; draft: boolean; author?: string; mine: boolean; updatedAt?: string;
  branch: string; baseBranch?: string; headSha: string; headOnOrigin: boolean; headRepository?: string; mergeable: 'mergeable' | 'conflicting' | 'unknown';
  checks: PullRequestCheckStatus; checkRuns: PullRequestCheck[]; reviewers: PullRequestReviewer[]; linkedIssues: LinkedIssue[];
  destination?: OverviewDestination;
  // the lists GitHub gave a full page of (`detailPageLimits`), which may be missing older ones
  pageFull?: { threads?: true; reviews?: true; comments?: true; checks?: true; reviewers?: true };
  // the commit the viewer's latest submitted review was made on; an unsubmitted draft review is none
  viewerReviewCommit?: string;
};
export type LinkedPullRequest = { number: number; title: string; url: string; state: 'open' | 'merged' | 'closed'; draft: boolean };
/**
 * An open pull request asking the viewer for a review directly, not only through a team, with the
 * newest review requested event naming them (`request`), when GitHub's latest timeline items hold one.
 */
export type ViewerReviewRequest = { number: number; url: string; request?: string };
/** A new pull request's prefill: the Worktree's branch, the base it goes into, a title, and the Issue the Worktree was made for. */
export type PullRequestDraft = { branch: string; base: string; title: string; issue?: number };
/** One Issue: its header, labels and body, the pull requests in its repository linked to close it, and the Worktree holding one. */
export type IssueDetail = { repository: string; number: number; title: string; url: string; state: 'open' | 'closed'; author?: string; updatedAt?: string; body: string; labels: string[]; linkedPullRequests: LinkedPullRequest[]; destination?: OverviewDestination };
/**
 * How a reader may reach GitHub: `cached` answers from memory alone; `if_stale` waits for one read
 * when the data is over a minute old (or was never read); `now` reads again unless the last read is
 * under ten seconds old, as Refresh does.
 */
export type RefreshMode = 'cached' | 'if_stale' | 'now';
/**
 * What a read asked to refresh did about GitHub: nothing (`none`, for `cached`), nothing because
 * the data was fresh enough (`not_needed`), waited on a read already running (`joined`), stored
 * what a read of its own gave (`fetched`), held off because a read was just made or just failed
 * (`throttled`), or tried and failed (`failed`, the `problem` saying why).
 */
export type NetworkOutcome = 'none' | 'not_needed' | 'joined' | 'fetched' | 'throttled' | 'failed';
/**
 * What the Overview's searches read of a pull request beyond its row: its head, mergeability,
 * combined checks and the Issues in its own repository it closes; for a Review request, whether
 * it asks the viewer directly (not only through a team) and the viewer's latest submitted review.
 */
export type PullHints = {
  headSha?: string; mergeable: 'mergeable' | 'conflicting' | 'unknown'; checks: PullRequestCheckStatus; closesHere?: number[];
  direct?: boolean; myReview?: { state: 'approved' | 'changes' | 'commented' | 'dismissed'; atHead: boolean };
};
/**
 * Every place in the console an item of a repository could go: the Worktrees holding it (one of
 * its heads checked out, or created for the Issue), and each of the repository's Projects with
 * its main worktree, if it has one. Whoever shows them decides which they may.
 */
export type LocalMatches = { holders: Worktree[]; mains: { project: Project; worktree?: Worktree }[] };
/** One reason of an Overview row, and whether the operator has not been shown it yet (read, never recorded). */
export type QueueReason = OverviewReason & { new: boolean };
/** One Overview row as the Conductor reads it: its fields, reasons with their new flags, hints, and every local match. */
export type QueueRow = Omit<OverviewItem, 'destination' | 'unseen' | 'reasons'> & { reasons: QueueReason[]; pull?: PullHints; local: LocalMatches };
/**
 * The Overview's lists as last read (absent while never read), GitHub's totals for each search,
 * the viewer, what refreshing them did, whether a read would now be due (`stale`), and whether a
 * browser keeps the poll running.
 */
export type GithubQueue = Fetched<{ mine?: QueueRow[]; reviews?: QueueRow[]; issues?: QueueRow[]; totals?: Overview['totals']; viewer?: string; network: NetworkOutcome; stale: boolean; polling: boolean }>;
/**
 * One pull request's detail as last read (absent while never read, or not found: `missing` when
 * GitHub's last answer was that it has none), its local matches, what refreshing it did, and
 * whether a read would now be due.
 */
export type PullRequestSnapshot = Fetched<{ pullRequest?: Omit<PullRequestDetail, 'destination'>; missing?: true; local?: LocalMatches; network: NetworkOutcome; stale: boolean; polling: boolean }>;
/** Runs the poll; injected so tests turn the clock by hand. */
export type Timer = { set(run: () => void, ms: number): unknown; clear(handle: unknown): void };
export type GithubServiceOptions = { request?: Request; command?: Command; now?: () => number; token?: Token; timer?: Timer; projects?: () => readonly Project[]; worktrees?: () => readonly Worktree[]; seenFile?: string };

// one pull request as the module keeps it; `unresolvedThreads` and `closingIssues` are only known
// from a read that asked for them
type Pull = { number: number; title: string; url: string; author?: string; updatedAt?: string; state: 'open' | 'closed' | 'merged'; draft: boolean; baseBranch?: string; branch: string; headSha: string; headOnOrigin: boolean; headRepository?: string; mine: boolean; conflicts: boolean; checks: PullRequestCheckStatus; unresolvedThreads?: number; closingIssues?: number[] };
// `failedAt` is when the last read failed, while its problem stands
type Entry = { fetchedAt?: number; problem?: GithubProblem; failedAt?: number; refreshing?: Promise<void> };
type RepositoryEntry = Entry & { repository: GithubRepository; open?: Pull[]; issues?: RepositoryIssue[] };
// `pulls` are every pull request GitHub has for the branch's head (or its number, for a fork
// checkout); `complete` is false when GitHub has more than it gave, or gave one it could not read
// `remoteHeads` are the commits its remote ref has named lately (null for none), across every
// checkout of the branch, so two clones fetched at different times do not read as a push
// `headRepository` scopes a parent lookup to the specific fork the branch belongs to
type BranchEntry = Entry & { repository: GithubRepository; name: string; headRepository?: GithubRepository; published: boolean; remoteHeads?: (string | null)[]; readAt?: number; pulls?: Pull[]; complete?: boolean };
type BranchReadOptions = { wait?: boolean; remoteHead?: string | null; includeUpstream?: boolean };
// one repository in one GraphQL read: its lists, and the branches to look up
type Plan = { repository: GithubRepository; list: boolean; branches: BranchEntry[] };
type OriginEntry = { expiresAt?: number; pending: Promise<GithubRepository | undefined> };
type LineageEntry = { expiresAt?: number; pending: Promise<GithubRepository | undefined> };
// an Overview row as read, with the heads that find its Worktree (a PR's own, an Issue's linked
// PRs'), the seen-record keys of its reasons (`instances`, one for each reason, in the same order),
// and those kept while GitHub has not decided whether a reason still holds (`held`)
type OverviewRow = Omit<OverviewItem, 'destination' | 'unseen'> & { heads: { number: number; branch: string; onOrigin: boolean; headRepository?: string }[]; instances: string[]; held: string[]; pull?: PullHints };
// `requests` are the viewer's own review requests, kept only when GitHub gave the whole list
type OverviewEntry = Entry & { mine?: OverviewRow[]; reviews?: OverviewRow[]; issues?: OverviewRow[]; totals?: Overview['totals']; requests?: RepositoryReviewRequest[]; viewer?: string };
type RepositoryReviewRequest = ViewerReviewRequest & { repository: string };
// one pull request's or Issue's detail as last read, with each version a list read may show it at
// (`versions`): a pull request's with its thread count, and without, as a branch lookup reads it
// `missing` while GitHub's last answer was that it has no such item
type DetailEntry<T> = Entry & { data?: T; versions?: string[]; missing?: true };
// what a detail read gives: the data and its versions, or why there is none
type DetailRead<T> = { data: T; versions: string[] } | (GithubProblem & { missing?: true });
// what a list or branch lookup read of a pull request or Issue, and when
type Known = { version: string; fetchedAt: number };

// how often the poll runs while watched, and how old data may be before a read refreshes it
const freshMs = 60_000;
// how long a branch stays in the poll after its last read
const trackMs = 600_000;
const repositoryCacheTtlMs = 30_000;
const lineageCacheLimit = 100;
// one page of open pull requests and issues: at 50, a repository's lists cost one point a poll
const openPage = 50;
const issuePage = 50;
// pull requests read for one head branch, newest first
const branchPage = 20;
// head branches looked up in one read
const maxBranches = 50;
const missingToken = 'GitHub authentication is not configured for pull request lookup.';
const readAction = 'GitHub could not read pull requests';
const detailAction = 'GitHub could not read the pull request';
const issueAction = 'GitHub could not read the Issue';
const requestsAction = 'GitHub could not read the review requests';
// bound the final heads one branch's ancestry check compares against, and the comparisons kept
const maxAncestorCompares = 3;
const maxCompares = 1_000;
const maxRemoteHeads = 8;
// details kept, the least recently read dropped first
const maxDetails = 100;
// a Refresh this soon after the last read answers from it, so repeated clicks cannot drain the budget
const refreshFloorMs = 10_000;
// the reads a reader asking beyond the poll (the `asked` reads) may start: ten at once, then one
// every 30 s, so a looping caller cannot spend the GitHub budget the console itself needs
const askedBurst = 10;
const askedRefillMs = 30_000;
// how long GitHub's search takes to show the console's own writes
const searchLagMs = 10_000;
// the longest comment GitHub takes, and the longest pull request title
const maxCommentLength = 65_536;
const maxTitleLength = 256;
// a push goes over the network to origin
const pushTimeoutMs = 60_000;

const realTimer: Timer = {
  set: (run, ms) => setTimeout(run, ms).unref(),
  clear: handle => clearTimeout(handle as ReturnType<typeof setTimeout>)
};

// console-owned local branches for fork pull requests; contextual branches carry their base
// repository while `forkCheckoutNumber` preserves the legacy exact-origin shape
export const forkCheckoutBranch = (pullRequest: Pick<PullRequestChoice, 'number' | 'headSha'>): string => `rac/pr/${pullRequest.number}/${pullRequest.headSha.slice(0, 12)}`;
export const contextualForkCheckoutBranch = (repository: GithubRepository, pullRequest: Pick<PullRequestChoice, 'number' | 'headSha'>): string => `rac/pr/${repository.owner.toLowerCase()}/${repository.name.toLowerCase()}/${pullRequest.number}/${pullRequest.headSha.slice(0, 12)}`;
export type ForkCheckoutIdentity = { repository?: string; number: number };
export function forkCheckoutIdentity(branch: string): ForkCheckoutIdentity | undefined {
  const contextual = /^rac\/pr\/([^/]+)\/([^/]+)\/([1-9]\d{0,9})\/[a-f0-9]{12}$/u.exec(branch);
  // retain the base repository in contextual branch identities
  if (contextual !== null) return { repository: `${contextual[1]!.toLowerCase()}/${contextual[2]!.toLowerCase()}`, number: Number(contextual[3]) };
  const legacy = /^rac\/pr\/([1-9]\d{0,9})\/[a-f0-9]{12}$/u.exec(branch);
  return legacy === null ? undefined : { number: Number(legacy[1]) };
}
export function forkCheckoutNumber(branch: string): number | undefined {
  const legacy = /^rac\/pr\/([1-9]\d{0,9})\/[a-f0-9]{12}$/u.exec(branch);
  return legacy === null ? undefined : Number(legacy[1]);
}

// what every read takes of a pull request; the open lists and a waiting read of one branch also
// count its threads and the issues it closes
const pullFields = 'number title url updatedAt author{login} state isDraft baseRefName headRefName headRefOid headRepository{nameWithOwner} isCrossRepository viewerDidAuthor mergeable statusCheckRollup{state}';
const fullPullFields = `${pullFields} reviewThreads(first:100){nodes{isResolved isOutdated}} closingIssuesReferences(first:10){nodes{number repository{nameWithOwner}}}`;
// one pull request's detail, with `pullFields` so its version compares with the lists'; the newest
// threads and comments, so the last speaker is right on a long thread
const commentFields = 'id author{login __typename} editor{login} body createdAt url viewerDidAuthor';
/** How many of each a pull request's detail reads; a list this long may be missing some (the oldest, for threads, comments and reviews). */
export const detailPageLimits = { threads: 100, threadComments: 50, reviews: 100, comments: 100, checks: 100, reviewers: 20 } as const;
const detailQuery = `query PullRequestDetail($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){
  ${pullFields} id author{__typename} body createdAt
  statusCheckRollup{contexts(first:${detailPageLimits.checks}){nodes{__typename ...on CheckRun{name status conclusion detailsUrl} ...on StatusContext{context state targetUrl}}}}
  reviewRequests(first:${detailPageLimits.reviewers}){nodes{requestedReviewer{__typename ...on User{login id} ...on Bot{login id} ...on Mannequin{login} ...on Team{slug id}}}}
  latestReviews(first:${detailPageLimits.reviewers}){nodes{author{login __typename ...on User{id} ...on Bot{id}} state commit{oid}}}
  closingIssuesReferences(first:10){nodes{number title url state repository{nameWithOwner}}}
  reviewThreads(last:${detailPageLimits.threads}){nodes{id isResolved isOutdated path line startLine originalLine originalStartLine diffSide resolvedBy{login isViewer} opener:comments(first:1){nodes{${commentFields} diffHunk state}} comments(last:${detailPageLimits.threadComments}){nodes{${commentFields} diffHunk state}}}}
  reviews(last:${detailPageLimits.reviews}){nodes{id author{login __typename} state body submittedAt url viewerDidAuthor commit{oid} comments(first:1){totalCount nodes{replyTo{id} body}}}}
  comments(last:${detailPageLimits.comments}){nodes{${commentFields}}}
}}}`;
const issueQuery = `query IssueDetail($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){issue(number:$number){
  number title url state updatedAt author{login} body labels(first:20){nodes{name}}
  closedByPullRequestsReferences(first:10,includeClosedPrs:true){nodes{number title url state isDraft headRefName isCrossRepository repository{nameWithOwner}}}
}}}`;
// whether a review is asked of the viewer directly, and the newest request events naming them
const viewerRequestFields = 'reviewRequests(first:100){nodes{requestedReviewer{...on User{isViewer}}}} timelineItems(itemTypes:[REVIEW_REQUESTED_EVENT],last:20){nodes{...on ReviewRequestedEvent{id requestedReviewer{...on User{isViewer}}}}}';
// one repository's pull requests asking the viewer directly for a review
const reviewRequestsQuery = `query ReviewRequests($q:String!){requests:search(type:ISSUE,first:50,query:$q){nodes{...on PullRequest{number url repository{nameWithOwner} ${viewerRequestFields}}}}}`;
// the Overview's three searches, newest first; review threads and their last speaker are read
// for my own PRs only, since they cost the most
const overviewPullFields = 'number title url state isDraft updatedAt repository{nameWithOwner} author{login} headRefName headRefOid headRepository{nameWithOwner} isCrossRepository mergeable statusCheckRollup{state} labels(first:5){nodes{name}}';
const lineageQuery = 'query RepositoryLineage($owner:String!,$name:String!){repository(owner:$owner,name:$name){isFork parent{nameWithOwner}}}';
// one fork branch's open pull requests in its authenticated direct parent
const parentHeadPage = 100;
const parentHeadQuery = `query ParentHeadPullRequests($owner:String!,$name:String!,$branch:String!){repository(owner:$owner,name:$name){pullRequests(states:OPEN,headRefName:$branch,first:${parentHeadPage}){totalCount nodes{headRepository{nameWithOwner}}}}}`;
// the newest review threads of each of my pull requests the Overview reads
const myThreadsPage = 50;
const overviewSearches = {
  mine: { query: 'is:pr is:open author:@me archived:false sort:updated-desc', first: 20, fields: `...on PullRequest{${overviewPullFields} latestOpinionatedReviews(first:10){nodes{id state author{login} commit{oid}}} reviewThreads(last:${myThreadsPage}){nodes{id isResolved isOutdated path comments(last:1){nodes{id author{login} viewerDidAuthor}}}} closingIssuesReferences(first:5){nodes{number repository{nameWithOwner}}}}` },
  reviews: { query: 'is:pr is:open review-requested:@me archived:false sort:updated-desc', first: 30, fields: `...on PullRequest{${overviewPullFields} viewerLatestReviewRequest{id} viewerLatestReview{state commit{oid}} ${viewerRequestFields}}` },
  assigned: { query: 'is:issue is:open assignee:@me archived:false sort:updated-desc', first: 50, fields: '...on Issue{number title url state updatedAt repository{nameWithOwner} author{login} labels(first:5){nodes{name}} closedByPullRequestsReferences(first:5){nodes{number headRefName isCrossRepository repository{nameWithOwner}}}}' }
} as const;
/** How many rows each of the Overview's searches reads: GitHub's first page of each. */
export const overviewPageLimits = { mine: overviewSearches.mine.first, reviews: overviewSearches.reviews.first, issues: overviewSearches.assigned.first, myThreads: myThreadsPage } as const;

// the `nodes` of one GraphQL connection
function nodes(connection: unknown): unknown[] {
  const value = at(connection, 'nodes');
  return Array.isArray(value) ? value : [];
}

function positive(value: unknown): number | undefined {
  return Number.isInteger(value) && (value as number) > 0 ? value as number : undefined;
}

const repositoryKey = ({ owner, name }: GithubRepository): string => `${owner.toLowerCase()}/${name.toLowerCase()}`;
// an upstream branch cache entry includes the exact fork it matches
const branchKey = (repository: GithubRepository, name: string, headRepository?: GithubRepository): string =>
  `${repositoryKey(repository)}:${headRepository === undefined ? '' : `${repositoryKey(headRepository)}:`}${name}`;
const apiUrl = (repository: GithubRepository, path: string): string => `https://api.github.com/repos/${repositoryPath(repository)}/${path}`;

// parse github's canonical owner/name response
function repositoryName(value: unknown): GithubRepository | undefined {
  // require one owner and repository segment
  if (typeof value !== 'string' || !/^[^/\s]+\/[^/\s]+$/u.test(value)) return undefined;
  const [owner, name] = value.split('/');
  return owner === undefined || name === undefined ? undefined : { owner, name };
}

// GitHub's own link, only when it points at github.com
function githubUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.hostname === 'github.com' && url.username === '' ? url.href : undefined;
  } catch { return undefined; }
}

// a head's combined checks: GitHub's rollup counts cancelled, timed-out and action-required runs
// as failures, as the console did; no rollup means no checks
function checkStatus(rollup: unknown): PullRequestCheckStatus {
  if (rollup === null) return 'passed';
  const state = at(rollup, 'state');
  return state === 'SUCCESS' ? 'passed' : state === 'FAILURE' || state === 'ERROR' ? 'failed' : 'pending';
}

// one well-formed pull request
function readPull(value: unknown, repository: GithubRepository): Pull | undefined {
  const [number, title, state, branch, headSha] = [positive(at(value, 'number')), at(value, 'title'), at(value, 'state'), at(value, 'headRefName'), at(value, 'headRefOid')];
  const url = githubUrl(at(value, 'url'));
  if (number === undefined || typeof title !== 'string' || url === undefined || (state !== 'OPEN' && state !== 'CLOSED' && state !== 'MERGED') || typeof branch !== 'string' || typeof headSha !== 'string' || !/^[a-f0-9]{40}$/iu.test(headSha)) return undefined;
  const [base, author, updatedAt] = [at(value, 'baseRefName'), at(value, 'author', 'login'), at(value, 'updatedAt')];
  const headRepository = repositoryName(at(value, 'headRepository', 'nameWithOwner'));
  const threads = at(value, 'reviewThreads', 'nodes');
  const closing = at(value, 'closingIssuesReferences', 'nodes');
  return {
    number, title, url, branch, headSha: headSha.toLowerCase(),
    ...(typeof author === 'string' ? { author } : {}), ...(typeof updatedAt === 'string' ? { updatedAt } : {}),
    state: state === 'OPEN' ? 'open' : state === 'MERGED' ? 'merged' : 'closed',
    draft: at(value, 'isDraft') === true,
    ...(typeof base === 'string' && base !== '' ? { baseBranch: base } : {}),
    ...(headRepository === undefined ? {} : { headRepository: `${headRepository.owner}/${headRepository.name}` }),
    // the same repository even after a rename, which the origin URL may still predate
    headOnOrigin: at(value, 'isCrossRepository') === false,
    mine: at(value, 'viewerDidAuthor') === true,
    conflicts: at(value, 'mergeable') === 'CONFLICTING',
    checks: checkStatus(at(value, 'statusCheckRollup')),
    ...(Array.isArray(threads) ? { unresolvedThreads: threads.filter(thread => at(thread, 'isResolved') === false && at(thread, 'isOutdated') !== true).length } : {}),
    // an issue number identifies an issue only within this base repository
    ...(Array.isArray(closing) ? { closingIssues: closing.filter(issue => String(at(issue, 'repository', 'nameWithOwner')).toLowerCase() === repositoryKey(repository)).map(issue => positive(at(issue, 'number'))).filter((issue): issue is number => issue !== undefined) } : {})
  };
}

function readIssue(value: unknown): RepositoryIssue[] {
  const [number, title, url, author, updatedAt] = [positive(at(value, 'number')), at(value, 'title'), githubUrl(at(value, 'url')), at(value, 'author', 'login'), at(value, 'updatedAt')];
  return number === undefined || typeof title !== 'string' || url === undefined ? [] : [{ number, title, url, ...(typeof author === 'string' ? { author } : {}), ...(typeof updatedAt === 'string' ? { updatedAt } : {}) }];
}

function pullIssues(pull: Pull): PullRequestIssues {
  return { ...(pull.conflicts ? { mergeConflicts: true } : {}), ...(pull.checks === 'failed' ? { failingChecks: true } : {}), ...((pull.unresolvedThreads ?? 0) > 0 ? { unresolvedComments: true } : {}) };
}

function choice(pull: Pull): PullRequestChoice {
  const issues = pullIssues(pull);
  return { number: pull.number, title: pull.title, branch: pull.branch, headSha: pull.headSha, headOnOrigin: pull.headOnOrigin, ...(pull.headRepository === undefined ? {} : { headRepository: pull.headRepository }), draft: pull.draft, url: pull.url, ...(pull.mine ? { checks: pull.checks, ...(Object.keys(issues).length === 0 ? {} : { issues }) } : {}) };
}

function summary(pull: Pull): PullRequestSummary {
  const status = pull.state === 'merged' ? 'merged' : pull.draft ? 'draft' : 'open';
  const issues = pullIssues(pull);
  return {
    number: pull.number, title: pull.title, status, url: pull.url, ...(pull.baseBranch === undefined ? {} : { baseBranch: pull.baseBranch }), checks: pull.checks,
    ...(status === 'merged' || Object.keys(issues).length === 0 ? {} : { issues }),
    ...(status === 'merged' || !pull.unresolvedThreads ? {} : { unresolvedThreads: pull.unresolvedThreads })
  };
}

// one GraphQL read of `plans`, and of the Overview's searches with `overview`; every name, number
// and search travels as a variable
function readQuery(plans: readonly Plan[], full: boolean, overview: boolean): { query: string; variables: Record<string, unknown> } {
  const declared: string[] = [];
  const variables: Record<string, unknown> = {};
  const searches = overview ? Object.entries(overviewSearches).map(([alias, search]) => {
    declared.push(`$q_${alias}:String!`);
    variables[`q_${alias}`] = search.query;
    return `${alias}:search(type:ISSUE,first:${search.first},query:$q_${alias}){issueCount nodes{${search.fields}}}`;
  }) : [];
  const repositories = plans.map((plan, index) => {
    declared.push(`$o${index}:String!`, `$n${index}:String!`);
    variables[`o${index}`] = plan.repository.owner;
    variables[`n${index}`] = plan.repository.name;
    const fields = plan.list ? [
      `open:pullRequests(states:OPEN,first:${openPage},orderBy:{field:UPDATED_AT,direction:DESC}){nodes{${fullPullFields}}}`,
      `issues(states:OPEN,first:${issuePage},orderBy:{field:UPDATED_AT,direction:DESC}){nodes{number title url updatedAt author{login}}}`
    ] : [];
    plan.branches.forEach((branch, position) => {
      const variable = `b${index}_${position}`;
      const fork = forkCheckoutIdentity(branch.name)?.number;
      const selected = full ? fullPullFields : pullFields;
      variables[variable] = fork ?? branch.name;
      declared.push(`$${variable}:${fork === undefined ? 'String' : 'Int'}!`);
      fields.push(fork === undefined
        ? `b${position}:pullRequests(headRefName:$${variable},first:${branchPage},orderBy:{field:CREATED_AT,direction:DESC}){totalCount nodes{${selected}}}`
        : `b${position}:pullRequest(number:$${variable}){${selected}}`);
    });
    return `r${index}:repository(owner:$o${index},name:$n${index}){${fields.join(' ')}}`;
  });
  return { query: `query(${declared.join(',')}){${[...(overview ? ['viewer{login}'] : []), ...searches, ...repositories].join(' ')}}`, variables };
}

// the fields every Overview row has; undefined for a node that is not one, or not open
function overviewRow(value: unknown): OverviewRow | undefined {
  const [number, title, url, repository, state] = [positive(at(value, 'number')), at(value, 'title'), githubUrl(at(value, 'url')), at(value, 'repository', 'nameWithOwner'), at(value, 'state')];
  if (number === undefined || typeof title !== 'string' || url === undefined || typeof repository !== 'string' || !repository.includes('/') || state !== 'OPEN') return undefined;
  const [author, updatedAt] = [at(value, 'author', 'login'), at(value, 'updatedAt')];
  const labels = nodes(at(value, 'labels')).map(label => at(label, 'name')).filter((name): name is string => typeof name === 'string');
  return { repository, number, title, url, ...(typeof author === 'string' ? { author } : {}), ...(typeof updatedAt === 'string' ? { updatedAt } : {}), reasons: [], ...(labels.length === 0 ? {} : { labels }), heads: [], instances: [], held: [] };
}

// a reason instance's key in the seen record: the pull request and what makes the reason new again
const seenKey = (row: Pick<OverviewRow, 'repository' | 'number'>, instance: string): string => `${row.repository.toLowerCase()}#${row.number}:${instance}`;

// a pull request's own head, which finds the Worktree holding it
function pullHead(value: unknown, number: number): OverviewRow['heads'] {
  const branch = at(value, 'headRefName');
  const headRepository = repositoryName(at(value, 'headRepository', 'nameWithOwner'));
  return typeof branch === 'string' ? [{ number, branch, onOrigin: at(value, 'isCrossRepository') === false, ...(headRepository === undefined ? {} : { headRepository: `${headRepository.owner}/${headRepository.name}` }) }] : [];
}

// what the searches read of a pull request beyond its row
function pullHints(value: unknown): PullHints {
  const [head, mergeable] = [at(value, 'headRefOid'), at(value, 'mergeable')];
  return {
    ...(typeof head === 'string' && /^[a-f0-9]{40}$/iu.test(head) ? { headSha: head.toLowerCase() } : {}),
    mergeable: mergeable === 'CONFLICTING' ? 'conflicting' : mergeable === 'MERGEABLE' ? 'mergeable' : 'unknown',
    checks: checkStatus(at(value, 'statusCheckRollup'))
  };
}

// my pull request is Waiting on me, unless a draft, for each current, unresolved thread someone
// else (bots too) spoke last on, failing checks, conflicts, and each reviewer's changes requested
// on the head as it still is; pending checks and approvals never count. Approval is read from the
// reviews, since these repositories leave `reviewDecision` null.
function myPullRow(value: unknown): OverviewRow[] {
  const row = overviewRow(value);
  if (row === undefined) return [];
  const draft = at(value, 'isDraft') === true;
  const checks = checkStatus(at(value, 'statusCheckRollup'));
  const reviews = nodes(at(value, 'latestOpinionatedReviews'));
  const head = at(value, 'headRefOid');
  // each reason with the instance that makes it new again: a thread's newest comment, the head
  // that failed, a changes-requested review; conflicts are new again once they cleared
  type Found = { reason: OverviewReason; instance: string };
  const [checksFailed, conflicted] = [`checks:${String(head)}`, 'conflicts'];
  const threads = nodes(at(value, 'reviewThreads')).flatMap((thread): Found[] => {
    const [id, path, last] = [at(thread, 'id'), at(thread, 'path'), nodes(at(thread, 'comments'))[0]];
    if (typeof id !== 'string' || typeof path !== 'string' || last === undefined || at(thread, 'isResolved') !== false || at(thread, 'isOutdated') !== false || at(last, 'viewerDidAuthor') !== false) return [];
    const [author, comment] = [at(last, 'author', 'login'), at(last, 'id')];
    return [{ reason: { kind: 'thread', id, path, author: typeof author === 'string' ? author : 'ghost' }, instance: `thread:${id}:${typeof comment === 'string' ? comment : ''}` }];
  });
  const changes = reviews.flatMap((review): Found[] => {
    const [id, author] = [at(review, 'id'), at(review, 'author', 'login')];
    return at(review, 'state') === 'CHANGES_REQUESTED' && typeof id === 'string' && at(review, 'commit', 'oid') === head ? [{ reason: { kind: 'changes', id, author: typeof author === 'string' ? author : 'ghost' }, instance: `changes:${id}` }] : [];
  });
  const mergeable = at(value, 'mergeable');
  const found: Found[] = draft ? [] : [...threads, ...(checks === 'failed' ? [{ reason: { kind: 'checks' as const }, instance: checksFailed }] : []), ...(mergeable === 'CONFLICTING' ? [{ reason: { kind: 'conflicts' as const }, instance: conflicted }] : []), ...changes];
  // while checks run again on the same head, or GitHub is still working out mergeability, a
  // failure or conflict seen before is not new when it comes back
  const held = draft ? [] : [...(checks === 'pending' ? [checksFailed] : []), ...(mergeable === 'UNKNOWN' ? [conflicted] : [])];
  const states = reviews.map(review => at(review, 'state'));
  const closing = nodes(at(value, 'closingIssuesReferences'));
  const closes = closing.map(issue => positive(at(issue, 'number'))).filter((issue): issue is number => issue !== undefined);
  const closesHere = closing.filter(issue => String(at(issue, 'repository', 'nameWithOwner')).toLowerCase() === row.repository.toLowerCase()).map(issue => positive(at(issue, 'number'))).filter((issue): issue is number => issue !== undefined);
  return [{
    ...row, heads: pullHead(value, row.number), checks, reasons: found.map(({ reason }) => reason), pull: { ...pullHints(value), closesHere },
    instances: found.map(({ instance }) => seenKey(row, instance)), held: held.map(instance => seenKey(row, instance)),
    ...(draft ? { draft: true as const } : {}),
    ...(states.includes('APPROVED') && changes.length === 0 ? { approved: true as const } : {}),
    ...(closes.length === 0 ? {} : { closes })
  }];
}

// a Review request is Waiting on me while it still asks (the search's own rule, teams included)
// and is not a draft; it was Re-requested when it asks again after a review of mine, not counting
// my unsubmitted Draft review
function reviewRow(value: unknown): OverviewRow[] {
  const row = overviewRow(value);
  if (row === undefined) return [];
  const draft = at(value, 'isDraft') === true;
  const review = at(value, 'viewerLatestReview');
  const reviewed = review !== null && typeof review === 'object' && at(review, 'state') !== 'PENDING';
  const request = at(value, 'viewerLatestReviewRequest', 'id');
  const reRequested = reviewed && request !== undefined;
  const reviewedAt = reviewed ? at(review, 'commit', 'oid') : undefined;
  const state = reviewed ? reviewStates[at(review, 'state') as keyof typeof reviewStates] : undefined;
  const hints: PullHints = {
    ...pullHints(value), direct: nodes(at(value, 'reviewRequests')).some(asked => at(asked, 'requestedReviewer', 'isViewer') === true),
    ...(state === undefined ? {} : { myReview: { state, atHead: typeof reviewedAt === 'string' && reviewedAt === at(value, 'headRefOid') } })
  };
  // each request is new; a team's request names none of mine, but leaves the search once I review
  return [{
    ...row, heads: pullHead(value, row.number), pull: hints,
    ...(draft ? { draft: true as const } : { reasons: [reRequested ? { kind: 'review', reRequested: true } : { kind: 'review' }], instances: [seenKey(row, `review:${typeof request === 'string' ? request : ''}`)] }),
    ...(typeof reviewedAt === 'string' && reviewedAt !== at(value, 'headRefOid') ? { newCommits: true as const } : {})
  }];
}

// an Issue is never Waiting on me; the pull requests linked to it in its own repository find its Worktree
function issueRow(value: unknown): OverviewRow[] {
  const row = overviewRow(value);
  if (row === undefined) return [];
  const linked = nodes(at(value, 'closedByPullRequestsReferences')).filter(pull => typeof at(pull, 'repository', 'nameWithOwner') === 'string' && (at(pull, 'repository', 'nameWithOwner') as string).toLowerCase() === row.repository.toLowerCase());
  const heads = linked.flatMap(pull => { const number = positive(at(pull, 'number')); return number === undefined ? [] : pullHead(pull, number); });
  return [{ ...row, heads, ...(heads.length === 0 ? {} : { linkedPullRequests: heads.map(head => head.number) }) }];
}

// the search results asking the viewer directly for a review, each with the newest request event
// naming them
function viewerRequests(results: unknown[]): RepositoryReviewRequest[] {
  return results.flatMap(pull => {
    const [number, url, repository] = [positive(at(pull, 'number')), githubUrl(at(pull, 'url')), at(pull, 'repository', 'nameWithOwner')];
    if (number === undefined || url === undefined || typeof repository !== 'string' || !nodes(at(pull, 'reviewRequests')).some(asked => at(asked, 'requestedReviewer', 'isViewer') === true)) return [];
    const request = nodes(at(pull, 'timelineItems')).filter(event => at(event, 'requestedReviewer', 'isViewer') === true).map(event => at(event, 'id')).filter((id): id is string => typeof id === 'string').at(-1);
    return [{ repository, number, url, ...(request === undefined ? {} : { request }) }];
  });
}

// a branch's pull requests as one alias gave them
function readBranch(value: unknown, repository: GithubRepository, fork: boolean): { pulls: Pull[]; complete: boolean } {
  // a fork checkout's pull request by number: none at all is a complete answer
  if (fork) {
    if (value === null || value === undefined) return { pulls: [], complete: true };
    const pull = readPull(value, repository);
    return { pulls: pull === undefined ? [] : [pull], complete: pull !== undefined };
  }
  const listed = nodes(value);
  const pulls = listed.map(pull => readPull(pull, repository)).filter((pull): pull is Pull => pull !== undefined);
  const total = at(value, 'totalCount');
  return { pulls, complete: pulls.length === listed.length && Number.isInteger(total) && (total as number) <= listed.length };
}

/** The error a caller that cannot show last-known data raises for a problem, as reads raised before problems existed. */
export function problemError(problem: GithubProblem): GithubRequestError {
  return new GithubRequestError(problem.message, problem.kind === 'no-token' ? 503 : 502, undefined, problem.kind === 'rate-limited' ? 'transient' : 'rejected', problem.until);
}

// what a failed read tells the operator
function problemOf(error: GithubRequestError): GithubProblem {
  return error.until !== undefined ? { kind: 'rate-limited', message: error.message, until: error.until } : { kind: 'failing', message: error.message };
}

// what a reader sees of an entry: when it was fetched and why it is not newer
function fetched({ fetchedAt, problem }: Entry): Fetched<object> {
  return { ...(fetchedAt === undefined ? {} : { fetchedAt }), ...(problem === undefined ? {} : { problem }) };
}

const pullKey = (repository: GithubRepository, number: number): string => `pull:${repositoryKey(repository)}#${number}`;
// a detail entry and what reading it did
type Detailed<T> = { entry: DetailEntry<T>; network: NetworkOutcome };

// what a read that was due did, judged from the entry before and after it: failed, waited on a read
// already running, or stored its own; undefined when it changed nothing
function settledOutcome(before: Pick<Entry, 'fetchedAt' | 'failedAt'>, after: Entry, joined: boolean): NetworkOutcome | undefined {
  if (after.problem !== undefined && after.failedAt !== before.failedAt) return 'failed';
  if (joined) return 'joined';
  return after.fetchedAt !== before.fetchedAt ? 'fetched' : undefined;
}

/**
 * The console's GitHub: every read and write, through one shared client, one token and one viewer.
 *
 * One GraphQL poll reads each Project's open pull requests and issues and every tracked branch,
 * every minute while a browser shows the console (`watch()`) and never otherwise. Reads answer from what it
 * last read; a reader that waits refreshes data older than a minute, for just its branch or
 * repository. Reads never throw because GitHub is having trouble; they return the last data they
 * had, with a `problem` saying why it is not newer.
 */
export class GithubService {
  readonly client: GithubClient;
  private readonly repositories = new Map<string, RepositoryEntry>();
  private readonly branches = new Map<string, BranchEntry>();
  private readonly origins = new Map<string, OriginEntry>();
  private readonly lineages = new Map<string, LineageEntry>();
  // each repository's last parent read, kept past its proof's expiry for display only
  private readonly knownParents = new Map<string, GithubRepository | undefined>();
  // GitHub's comparison of a closed pull request's final head with a checkout, which never changes
  private readonly compares = new Map<string, unknown>();
  private readonly command: Command;
  // git through `command`; a git that could not run answers as one that failed
  private readonly git = async (binary: string, args: string[]) => await this.command(binary, args).catch(() => ({ code: -1, stdout: '' }));
  private readonly now: () => number;
  private readonly readToken: Token;
  private readonly timer: Timer;
  private readonly projects: () => readonly Project[];
  private readonly worktrees: () => readonly Worktree[];
  private readonly overviewEntry: OverviewEntry = {};
  private readonly seen: SeenRecord;
  private readonly details = new Map<string, DetailEntry<unknown>>();
  private viewers = 0;
  private allowance = { left: askedBurst, at: 0 };
  private scheduled?: unknown;
  private searchLag?: unknown;
  private lastPollAt?: number;
  private changes = 0;

  constructor({ request = fetch, command = run, now = () => Date.now(), token = githubToken, timer = realTimer, projects = () => [], worktrees = () => [], seenFile }: GithubServiceOptions = {}) {
    this.command = command;
    this.now = now;
    this.readToken = token;
    this.timer = timer;
    this.projects = projects;
    this.worktrees = worktrees;
    this.seen = new SeenRecord(seenFile);
    this.client = new GithubClient(request, { now });
  }

  /** Moves whenever the data the module serves changes, so views know to read it again. */
  get revision(): number { return this.changes; }

  /** How many of the Overview's Pull requests hold a reason the operator has not been shown. */
  get badge(): number {
    // Issues have no reasons, so only Pull requests count
    return this.overviewRows().filter(row => this.unseen(row).length > 0).length;
  }

  /**
   * The operator was shown these reason instances (an Overview row's `unseen`), on any device.
   * Only reasons that hold now are recorded.
   */
  async markSeen(keys: readonly string[]): Promise<void> {
    await this.seen.load();
    const live = new Set(this.overviewRows().flatMap(row => row.instances));
    if (await this.seen.add(keys.filter(key => live.has(key)))) this.changes += 1;
  }

  private overviewRows(): OverviewRow[] {
    return [...this.overviewEntry.mine ?? [], ...this.overviewEntry.reviews ?? [], ...this.overviewEntry.issues ?? []];
  }

  // a reason that stopped holding is new when it comes back; a Pull request missing from a list
  // GitHub cut short may only have been pushed off its page, so what was seen of it stays
  private async pruneSeen(): Promise<void> {
    const { mine = [], reviews = [], totals } = this.overviewEntry;
    const rows = this.overviewRows();
    const live = new Set(rows.flatMap(row => [...row.instances, ...row.held]));
    const listed = new Set(rows.map(row => seenKey(row, '')));
    const complete = totals !== undefined && mine.length >= totals.mine && reviews.length >= totals.reviews;
    await this.seen.retain(key => live.has(key) || (!complete && !listed.has(key.slice(0, key.indexOf(':') + 1)))).catch(() => undefined);
  }

  private unseen(row: OverviewRow): string[] {
    return row.instances.filter(key => !this.seen.has(key));
  }

  /** A browser showing the console: while any handle is held, the poll runs every minute. Call the result to let go. */
  watch(): () => void {
    this.viewers += 1;
    if (this.viewers === 1) this.schedule();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.viewers -= 1;
      if (this.viewers === 0) this.unschedule();
    };
  }

  /** The console's token, read on every call (an environment variable or a small file) so a new login applies at once. */
  async token(): Promise<string | undefined> {
    return await this.readToken().catch(() => undefined);
  }

  /** The GitHub repository a checkout's origin names, remembered for 30s unless `fresh`. */
  async repositoryAt(path: string, fresh = false): Promise<GithubRepository | undefined> {
    const now = this.now();
    const cached = this.origins.get(path);
    if (fresh) this.origins.delete(path);
    else if (cached !== undefined && (cached.expiresAt === undefined || cached.expiresAt > now)) return await cached.pending;
    if (fresh) return await this.origin(path);
    // prune expired checkouts on a miss
    for (const [key, entry] of this.origins) {
      if (entry.expiresAt !== undefined && entry.expiresAt <= now) this.origins.delete(key);
    }
    const entry: OriginEntry = { pending: this.origin(path) };
    entry.pending = entry.pending.then((repository) => {
      // only the current generation starts its window, from when the lookup finished
      if (this.origins.get(path) === entry) entry.expiresAt = this.now() + repositoryCacheTtlMs;
      return repository;
    }, (error: unknown) => {
      // a failed lookup is retried, unless a newer one has replaced it
      if (this.origins.get(path) === entry) this.origins.delete(path);
      throw error;
    });
    this.origins.set(path, entry);
    return await entry.pending;
  }

  // forget every checkout's origin after checkouts change
  invalidateRepositories(): void { this.origins.clear(); }

  /** The direct parent GitHub authenticates for one fork, cached briefly unless `fresh`. */
  async repositoryParent(repository: GithubRepository, { fresh = false }: { fresh?: boolean } = {}): Promise<GithubRepository | undefined> {
    const key = repositoryKey(repository);
    const now = this.now();
    const cached = this.lineages.get(key);
    // bypass every retained proof for mutation revalidation
    if (fresh) this.lineages.delete(key);
    else if (cached !== undefined && (cached.expiresAt === undefined || cached.expiresAt > now)) return await cached.pending;
    // prune expired and oldest proofs before retaining another
    for (const [candidate, entry] of this.lineages) {
      // drop expired proofs
      if (entry.expiresAt !== undefined && entry.expiresAt <= now) this.lineages.delete(candidate);
    }
    // enforce the lineage cache bound
    while (this.lineages.size >= lineageCacheLimit) this.lineages.delete(this.lineages.keys().next().value as string);
    const entry: LineageEntry = { pending: this.readRepositoryParent(repository) };
    entry.pending = entry.pending.then(parent => {
      // start the ttl after github answers
      if (this.lineages.get(key) === entry) entry.expiresAt = this.now() + repositoryCacheTtlMs;
      this.knownParents.delete(key);
      if (this.knownParents.size >= lineageCacheLimit) this.knownParents.delete(this.knownParents.keys().next().value as string);
      this.knownParents.set(key, parent);
      return parent;
    }, (error: unknown) => {
      // retry failed proofs on the next request
      if (this.lineages.get(key) === entry) this.lineages.delete(key);
      throw error;
    });
    this.lineages.set(key, entry);
    return await entry.pending;
  }

  /**
   * The direct parent last read for this repository, even past its proof's expiry, for display.
   * Never waits on GitHub: with no live proof it starts (or joins) a read in the background, so
   * the next call sees its answer. Anything that acts on lineage uses `repositoryParent`.
   */
  knownRepositoryParent(repository: GithubRepository): GithubRepository | undefined {
    const key = repositoryKey(repository);
    const entry = this.lineages.get(key);
    if (entry === undefined || entry.expiresAt !== undefined && entry.expiresAt <= this.now()) void this.repositoryParent(repository).catch(() => undefined);
    return this.knownParents.get(key);
  }

  /** A direct parent already authenticated for this repository, without starting a GitHub read. */
  async cachedRepositoryParent(repository: GithubRepository): Promise<GithubRepository | undefined> {
    const entry = this.lineages.get(repositoryKey(repository));
    // omit absent and expired proofs
    if (entry === undefined || entry.expiresAt !== undefined && entry.expiresAt <= this.now()) return undefined;
    return await entry.pending.catch(() => undefined);
  }

  // read one direct fork parent from authenticated github data
  private async readRepositoryParent(repository: GithubRepository, provenToken?: string): Promise<GithubRepository | undefined> {
    const token = provenToken ?? await this.token();
    // unauthenticated lineage is never trusted
    if (token === undefined || token.trim() === '') return undefined;
    const payload = await this.client.query(token, lineageQuery, { owner: repository.owner, name: repository.name }, 'GitHub could not verify the repository fork');
    const node = at(payload, 'data', 'repository');
    if (node !== null && typeof node === 'object') {
      const isFork = at(node, 'isFork');
      // a missing fork assertion is not proof of a non-fork
      if (typeof isFork !== 'boolean') throw new GithubRequestError('GitHub returned incomplete repository fork data.', 502, undefined, 'transient');
      // only github's positive direct-fork assertion qualifies
      if (!isFork) return undefined;
      const parent = repositoryName(at(node, 'parent', 'nameWithOwner'));
      // refuse malformed positive lineage instead of treating it as a non-fork
      if (parent === undefined) throw new GithubRequestError('GitHub returned incomplete repository fork data.', 502, undefined, 'transient');
      return parent;
    }
    // surface missing or refused repositories instead of caching them as non-forks
    throw graphqlError(payload, 'GitHub could not verify the repository fork');
  }

  /**
   * One repository's open pull requests (the viewer's own, with their checks and issues, apart
   * from others') and first page of open issues. Answers from what the poll read; data older than a
   * minute is refreshed behind the answer, unless the reader waits (`wait`, as before acting on
   * the list) or the repository was never read. The list holds only the most recently updated
   * `openPage`; `include` adds that open pull request when it is older than the page.
   */
  async repository(repository: GithubRepository, { wait = false, include }: { wait?: boolean; include?: number } = {}): Promise<RepositoryPullRequests> {
    const entry = await this.listed(repository, { wait });
    const listed = entry.open ?? [];
    const extra = include === undefined || listed.some(pull => pull.number === include) ? undefined : (await this.pullEntry(repository, include, { fresh: wait }).catch(() => undefined))?.entry.data;
    const open = extra?.state === 'open' ? [...listed, { ...extra, conflicts: extra.mergeable === 'conflicting' }] : listed;
    return { own: open.filter(pull => pull.mine).map(choice), others: open.filter(pull => !pull.mine).map(choice), issues: entry.issues ?? [], ...fetched(entry) };
  }

  // one repository's lists as `repository()` reads them; `fresh` (Refresh) reads them again now,
  // unless the last read is under ten seconds old
  private async listed(repository: GithubRepository, { wait = false, fresh = false }: { wait?: boolean; fresh?: boolean }): Promise<RepositoryEntry> {
    const entry = this.repositoryEntry(repository);
    await this.refreshIfDue(entry, { wait, fresh }, () => this.refreshRepository(repository));
    return entry;
  }

  // read `entry` again with `start` when it is over a minute old, or when `fresh` asks and it is ten
  // seconds old; the caller waits for that when it asked to, when forced, or when nothing was ever read,
  // and only then is the outcome what the read did. An `asked` read neither retries one that failed
  // under ten seconds ago nor starts one past the asked allowance; joining a running read is free.
  private async refreshIfDue(entry: Entry, { wait = false, fresh = false, asked = false }: { wait?: boolean; fresh?: boolean; asked?: boolean }, start: () => Promise<void>): Promise<NetworkOutcome> {
    const now = this.now();
    if (asked && entry.failedAt !== undefined && now - entry.failedAt < refreshFloorMs) return 'throttled';
    const forced = fresh && (entry.fetchedAt === undefined || now - entry.fetchedAt >= refreshFloorMs);
    if (!forced && !this.stale(entry)) return fresh ? 'throttled' : 'not_needed';
    const before = { fetchedAt: entry.fetchedAt, failedAt: entry.failedAt };
    const joined = entry.refreshing !== undefined;
    if (asked && !joined && !this.spend()) return 'throttled';
    const reading = start();
    if (!forced && !wait && entry.fetchedAt !== undefined) { this.background(reading); return 'none'; }
    await reading;
    return settledOutcome(before, entry, joined) ?? 'not_needed';
  }

  // take one asked read from the allowance, if any is left
  private spend(): boolean {
    const refills = Math.floor((this.now() - this.allowance.at) / askedRefillMs);
    if (refills > 0) this.allowance = { left: Math.min(askedBurst, this.allowance.left + refills), at: this.allowance.at + refills * askedRefillMs };
    if (this.allowance.left === 0) return false;
    this.allowance.left -= 1;
    return true;
  }

  // while any GitHub budget runs low, the poll slows down and `now` waits for data to go stale
  private lowBudget(): boolean { return this.client.interval(freshMs) > freshMs; }

  /**
   * One repository's lists for the GitHub panel, the same whichever Worktree asks. Mine, Review
   * requested and Assigned to me are the Overview's own rows, so the panel and the badge cannot
   * disagree. Answers from cache as `repository()` and `overview()` do; `fresh` reads both again.
   * `project` is the asking Project, whose Worktrees are preferred where several hold an item.
   */
  async panel(repository: GithubRepository, { fresh = false, project }: { fresh?: boolean; project?: string } = {}): Promise<GithubPanel> {
    const [entry, overview, destination] = await Promise.all([this.listed(repository, { fresh }), this.overview({ fresh, project }), this.destinations(project)]);
    const key = repositoryKey(repository);
    const name = `${repository.owner}/${repository.name}`;
    // a row is labelled only with the Worktree holding it
    const placed = ({ destination: found, ...item }: PanelItem): PanelItem => found?.kind === 'worktree' ? { ...item, destination: found } : item;
    const here = (items: OverviewItem[]) => items.filter(item => item.repository.toLowerCase() === key).map(placed);
    const [mine, reviews, assigned] = [here(overview.mine), here(overview.reviews), here(overview.issues)];
    const fields = (item: { number: number; title: string; url: string; author?: string; updatedAt?: string }): PanelItem => ({
      repository: name, number: item.number, title: item.title, url: item.url, reasons: [],
      ...(item.author === undefined ? {} : { author: item.author }), ...(item.updatedAt === undefined ? {} : { updatedAt: item.updatedAt })
    });
    const row = (pull: Pull, holder?: OverviewDestination): PanelItem => {
      // retain the fork identity when matching a PR absent from the overview
      const found = holder ?? destination(name, [{ number: pull.number, branch: pull.branch, onOrigin: pull.headOnOrigin, headRepository: pull.headRepository }]);
      return placed({
        ...fields(pull), ...(pull.draft ? { draft: true as const } : {}), ...(pull.mine && pull.state === 'open' ? { checks: pull.checks } : {}),
        ...(pull.state === 'open' ? {} : { state: pull.state }), ...(found === undefined ? {} : { destination: found })
      });
    };
    const open = entry.open ?? [];
    // an open pull request past the Overview's first page is still mine
    const fromOverview = new Set([...mine, ...reviews].map(item => item.number));
    const rest = open.filter(pull => !fromOverview.has(pull.number));
    const done = (await this.finished(repository)).map(({ worktree, pull }) => row(pull, { kind: 'worktree', worktreeId: worktree.id, label: worktree.label }));
    const listedIssues = new Set(assigned.map(item => item.number));
    return {
      mine: [...mine, ...rest.filter(pull => pull.mine).map(pull => row(pull))], reviews, other: rest.filter(pull => !pull.mine).map(pull => row(pull)), done,
      assigned, issues: (entry.issues ?? []).filter(issue => !listedIssues.has(issue.number)).map(issue => {
        // resolve a linked PR through the same head identity as its own row
        const closers = open.filter(pull => pull.closingIssues?.includes(issue.number)).map(pull => ({ number: pull.number, branch: pull.branch, onOrigin: pull.headOnOrigin, headRepository: pull.headRepository }));
        const found = destination(name, closers, issue.number);
        return placed({ ...fields(issue), ...(found === undefined ? {} : { destination: found }) });
      }),
      // as old as the older of the two reads it is made of
      ...fetched({ fetchedAt: overview.fetchedAt === undefined || entry.fetchedAt === undefined ? entry.fetchedAt ?? overview.fetchedAt : Math.min(entry.fetchedAt, overview.fetchedAt), problem: entry.problem ?? overview.problem })
    };
  }

  // each of the repository's Worktrees whose branch's pull requests merged or closed, with none
  // open, and the one it finished with: the latest merged before one closed without merging, as
  // the branch's summary picks
  private async finished(repository: GithubRepository): Promise<{ worktree: Worktree; pull: Pull }[]> {
    const key = repositoryKey(repository);
    const origins = new Map((await this.projectRepositories()).filter(found => repositoryKey(found.repository) === key).map(found => [found.project.id, found.origin]));
    const open = this.repositories.get(key)?.open ?? [];
    // use the same base and head identity that registered each branch
    return this.worktrees().flatMap(worktree => {
      const origin = origins.get(worktree.projectId);
      // skip unregistered projects and detached checkouts
      if (origin === undefined || worktree.branch === undefined) return [];
      const originKey = repositoryKey(origin);
      const fork = forkCheckoutIdentity(worktree.branch);
      // a numbered checkout has only one base, even when several repositories share its number
      if (fork !== undefined && (fork.repository ?? originKey) !== key) return [];
      const headRepository = fork === undefined && originKey !== key ? origin : undefined;
      const branch = this.branches.get(branchKey(repository, worktree.branch, headRepository));
      // do not fall back to a same-name branch from a different repository
      if (branch === undefined) return [];
      const held = [...open, ...branch.pulls ?? []].filter(pull => this.holds(branch, pull));
      const last = held.some(pull => pull.state === 'open') ? undefined : held.find(pull => pull.state === 'merged') ?? held[0];
      return last === undefined ? [] : [{ worktree, pull: last }];
    });
  }

  /**
   * The operator's open Pull requests, Review requests and assigned Issues across every repository
   * they can access, with why each is Waiting on me and where tapping it goes. Answers from what the
   * poll read; data older than a minute is refreshed behind the answer, unless it was never read,
   * or `fresh` asks for it read again now (Refresh, Retry), which data under ten seconds old answers.
   */
  async overview({ fresh = false, project }: { fresh?: boolean; project?: string } = {}): Promise<Overview> {
    const entry = this.overviewEntry;
    await this.refreshIfDue(entry, { fresh }, () => entry.refreshing ?? this.read([], false, true));
    const destination = await this.destinations(project);
    const rows = (list: OverviewRow[] | undefined, issues = false): OverviewItem[] => (list ?? []).map(read => {
      const { heads, instances: _instances, held: _held, pull: _pull, ...row } = read;
      const [found, unseen] = [destination(row.repository, heads, issues ? row.number : undefined), this.unseen(read)];
      return { ...row, ...(unseen.length === 0 ? {} : { unseen }), ...(found === undefined ? {} : { destination: found }) };
    });
    return { mine: rows(entry.mine), reviews: rows(entry.reviews), issues: rows(entry.issues, true), totals: entry.totals ?? { mine: 0, reviews: 0, issues: 0 }, ...fetched(entry) };
  }

  // where an Overview row in a repository goes: the Worktree holding one of its heads (or, for an
  // Issue, the one the console created for it) in any of the repository's Projects, the asking
  // Project's (`asking`) first; else the main worktree of that Project, or of the first; nowhere in
  // the console for a repository with no Project
  private async destinations(asking?: string): Promise<(repository: string, heads: OverviewRow['heads'], issue?: number) => OverviewDestination | undefined> {
    const match = await this.matcher(asking);
    return (repository, heads, issue) => {
      const { holders: [holder], mains: [first] } = match(repository, heads, issue);
      if (holder !== undefined) return { kind: 'worktree', worktreeId: holder.id, label: holder.label };
      return first?.worktree === undefined ? undefined : { kind: 'project', worktreeId: first.worktree.id, label: first.project.label };
    };
  }

  // every local match of an item in a repository (GitHub's `owner/name`): the Worktrees holding one
  // of its heads, then those created for the Issue, across the repository's Projects (the asking
  // Project's first), and each of those Projects with its main worktree
  private async matcher(asking?: string): Promise<(repository: string, heads: OverviewRow['heads'], issue?: number) => LocalMatches> {
    const projects = new Map<string, { project: Project; origin: GithubRepository }[]>();
    // index both exact origins and authenticated direct parents
    for (const { project, repository, origin } of await this.projectRepositories()) {
      const found = projects.get(repositoryKey(repository)) ?? [];
      // prefer the asking project without losing its live origin identity
      if (project.id === asking) found.unshift({ project, origin }); else found.push({ project, origin });
      projects.set(repositoryKey(repository), found);
    }
    const worktrees = this.worktrees();
    return (repository, heads, issue) => {
      // keyed as `repositoryKey` keys it
      const candidates = projects.get(repository.toLowerCase()) ?? [];
      const own = candidates.flatMap(candidate => worktrees.filter(worktree => worktree.projectId === candidate.project.id).map(worktree => ({ worktree, origin: candidate.origin })));
      const byHead = own.filter(({ worktree, origin }) => worktree.branch !== undefined && heads.some(head => {
        // match a fork's real head branch only when github names that exact live origin
        const localHead = head.headRepository !== undefined && head.headRepository.toLowerCase() === repositoryKey(origin);
        const fork = forkCheckoutIdentity(worktree.branch!);
        // legacy fork branches belong only to their live origin; contextual ones carry the base
        const forkMatch = fork?.number === head.number && (fork.repository === repository.toLowerCase() || fork.repository === undefined && repositoryKey(origin) === repository.toLowerCase());
        // a head on the base itself can only match a checkout of that base
        return forkMatch || ((localHead || head.onOrigin && repositoryKey(origin) === repository.toLowerCase()) && worktree.branch === head.branch);
      })).map(({ worktree }) => worktree);
      const ownWorktrees = own.map(({ worktree }) => worktree);
      const byIssue = issue === undefined ? [] : ownWorktrees.filter(worktree => worktree.issue === issue && !byHead.includes(worktree));
      const mains = candidates.map(({ project }) => {
        const main = ownWorktrees.find(worktree => worktree.main && worktree.projectId === project.id);
        return { project, ...(main === undefined ? {} : { worktree: main }) };
      });
      return { holders: [...byHead, ...byIssue], mains };
    };
  }

  // each repository project under its origin and authenticated direct parent
  private async projectRepositories(): Promise<{ project: Project; repository: GithubRepository; origin: GithubRepository }[]> {
    const found: { project: Project; repository: GithubRepository; origin: GithubRepository }[] = [];
    for (const project of this.projects()) {
      const origin = await this.projectRepository(project);
      // skip projects without a github origin
      if (origin === undefined) continue;
      found.push({ project, repository: origin, origin });
      const parent = await this.cachedRepositoryParent(origin);
      // include only github's direct-parent assertion
      if (parent !== undefined && repositoryKey(parent) !== repositoryKey(origin)) found.push({ project, repository: parent, origin });
    }
    return found;
  }

  /** The github.com repository a Project's origin names; none for a directory Project or another host. */
  async projectRepository(project: Project): Promise<GithubRepository | undefined> {
    return project.mode === 'repository' ? await this.repositoryAt(project.path).catch(() => undefined) : undefined;
  }

  /**
   * The pull request of one branch, as last read; reading it keeps the branch in the poll for ten
   * minutes. A published branch (an upstream, or an `origin/<branch>` ref) is polled by name, and
   * an unpublished one only matched against its repository's open list. `published` left out
   * keeps what the last reader said. A read waits on GitHub only when asked to (`wait`), and then
   * only if its data is older than a minute. `remoteHead`, the commit the branch's remote ref
   * names (null for none), refreshes the repository when it moves, as after a push.
   * `includeUpstream` also looks for a PR in GitHub's verified direct fork parent.
   */
  async branch(repository: GithubRepository, name: string, published?: boolean, options: BranchReadOptions = {}): Promise<BranchSummary> {
    const key = repositoryKey(repository);
    const fork = forkCheckoutIdentity(name);
    // a contextual checkout names its base, never an origin PR with the same number
    const origin = fork?.repository === undefined || fork.repository === key
      ? await this.branchSummary(repository, name, published, options)
      : {};
    // origin-only callers (including review and update operations) keep their existing scope
    if (!options.includeUpstream || (fork !== undefined && (fork.repository === undefined || fork.repository === key))) return origin;
    // a waiting consumer that already found an open origin PR needs no parent lookup
    if (options.wait && origin.pullRequest !== undefined && origin.pullRequest.status !== 'merged') return origin;
    // dashboard reads never wait for lineage over the network
    const parent = options.wait
      ? await this.repositoryParent(repository).catch(() => undefined)
      : this.knownRepositoryParent(repository);
    const parentKey = parent === undefined ? undefined : repositoryKey(parent);
    // match only an authenticated parent, and only the named one for a contextual checkout
    if (parent === undefined || parentKey === key || (fork !== undefined && fork.repository !== parentKey)) return origin;
    const upstream = await this.branchSummary(parent, name, published, options, fork === undefined ? repository : undefined);
    const pullRequest = upstream.pullRequest;
    // prefer an open origin PR, then an open upstream PR, then a historical result
    if (pullRequest === undefined || (origin.pullRequest !== undefined && (origin.pullRequest.status !== 'merged' || pullRequest.status === 'merged'))) return origin;
    return { ...upstream, pullRequest: { ...pullRequest, repository: `${parent.owner}/${parent.name}` } };
  }

  // register and read a branch in one base repository, optionally scoped to a particular fork
  private async branchSummary(repository: GithubRepository, name: string, published: boolean | undefined, { wait = false, remoteHead }: BranchReadOptions, headRepository?: GithubRepository): Promise<BranchSummary> {
    const entry = this.branchEntry(repository, name, headRepository);
    // retain the last reader's publication hint when a caller does not know it
    if (published !== undefined) entry.published = published;
    // a first waiting upstream read may not have a dashboard publication hint yet
    else if (wait && headRepository !== undefined && entry.readAt === undefined) entry.published = true;
    entry.readAt = this.now();
    // refresh both sides of a published branch when the remote ref changes
    if (remoteHead !== undefined && !(entry.remoteHeads ?? []).includes(remoteHead)) {
      if (entry.remoteHeads !== undefined) this.background(this.refreshRepository(repository));
      entry.remoteHeads = [remoteHead, ...(entry.remoteHeads ?? [])].slice(0, maxRemoteHeads);
    }
    // waiting callers need fresh data
    if (wait) await this.refreshBranch(entry);
    return this.summaryOf(entry);
  }

  /**
   * One pull request's detail, for any repository. It is read on the first ask and kept while a
   * list read since, under a minute old, shows the pull request unchanged (its state, `updatedAt`,
   * head, checks, conflicts and unresolved threads); otherwise it is read again once a minute old.
   * `fresh` (Refresh) reads it again unless the last read is under ten seconds old; a failed read is
   * not tried again for ten seconds either.
   */
  async pullRequestDetail(repository: GithubRepository, number: number, { fresh = false, project }: { fresh?: boolean; project?: string } = {}): Promise<Fetched<{ pullRequest?: PullRequestDetail }>> {
    const { entry } = await this.pullEntry(repository, number, { fresh });
    const pull = entry.data;
    let destination: OverviewDestination | undefined;
    if (pull?.state === 'open') destination = await this.holder(repository, [{ number, branch: pull.branch, onOrigin: pull.headOnOrigin, ...(pull.headRepository === undefined ? {} : { headRepository: pull.headRepository }) }], undefined, project);
    else if (pull !== undefined) {
      const finished = await this.finishedHolders(repository, pull);
      const holder = finished.find(worktree => worktree.projectId === project) ?? finished[0];
      if (holder !== undefined) destination = { kind: 'worktree', worktreeId: holder.id, label: holder.label };
    }
    return { ...(pull === undefined ? {} : { pullRequest: { ...pull, ...(destination === undefined ? {} : { destination }) } }), ...fetched(entry) };
  }

  // one pull request's detail entry, read again as `pullRequestDetail` describes
  private async pullEntry(repository: GithubRepository, number: number, options: { fresh: boolean; asked?: boolean }): Promise<Detailed<PullRequestDetail>> {
    return await this.detail(pullKey(repository, number), this.pullKnown(repository, number), options, async (token) => {
      const payload = await this.client.query(token, detailQuery, { owner: repository.owner, name: repository.name, number }, detailAction);
      const node = at(payload, 'data', 'repository', 'pullRequest');
      // GitHub found the repository but no such pull request in it
      const missing = node === null && typeof at(payload, 'data', 'repository') === 'object' && at(payload, 'data', 'repository') !== null;
      return readDetail(repository, node) ?? { kind: 'failing', message: graphqlError(payload, detailAction).message, ...(missing ? { missing: true as const } : {}) };
    });
  }

  // what the lists last read of a pull request, to keep its detail by; while checks run or GitHub
  // works out mergeability, a check run or the merge state may move without the lists' version
  // moving, so then the detail is only kept for a minute
  private pullKnown(repository: GithubRepository, number: number): Known | undefined {
    const kept = this.details.get(pullKey(repository, number))?.data as PullRequestDetail | undefined;
    return kept?.checks === 'pending' || kept?.mergeable === 'unknown' ? undefined : this.knownPull(repository, number);
  }

  // a merged or closed pull request is held only by a Worktree whose branch finished with it, at its final head
  private async finishedHolders(repository: GithubRepository, pull: Pick<PullRequestDetail, 'number' | 'headSha'>): Promise<Worktree[]> {
    return (await this.finished(repository)).filter(found => found.pull.number === pull.number && found.worktree.sha?.toLowerCase() === pull.headSha).map(found => found.worktree);
  }

  /**
   * The Overview's lists, refreshed only as `mode` asks, as an asked read: the same rows the panel
   * and badge use, each reason with whether the operator has been shown it (read from the seen
   * record, never written to it), and every local match. A refresh is the poll's own read, so it
   * shares its in-flight read, throttling and rate-limit holds, and prunes only acknowledgements of
   * reasons that ended; it never records anything as seen. `cached` reads nothing from GitHub and
   * changes nothing.
   */
  async queue(mode: RefreshMode): Promise<GithubQueue> {
    const entry = this.overviewEntry;
    const network = mode === 'cached' ? 'none' : await this.refreshIfDue(entry, { wait: true, fresh: mode === 'now' && !this.lowBudget(), asked: true }, () => entry.refreshing ?? this.read([], false, true));
    const match = await this.matcher();
    const rows = (list: OverviewRow[] | undefined, issues = false): QueueRow[] | undefined => list?.map(({ heads, instances, held: _held, reasons, ...row }) => ({
      ...row,
      // a row's reasons and their seen-record instances are listed in the same order
      reasons: reasons.map((reason, index) => ({ ...reason, new: instances[index] !== undefined && !this.seen.has(instances[index]) })),
      local: match(row.repository, heads, issues ? row.number : undefined)
    }));
    const [mine, reviews, issues] = [rows(entry.mine), rows(entry.reviews), rows(entry.issues, true)];
    return {
      ...(mine === undefined ? {} : { mine }), ...(reviews === undefined ? {} : { reviews }), ...(issues === undefined ? {} : { issues }),
      ...(entry.totals === undefined ? {} : { totals: entry.totals }), ...(entry.viewer === undefined ? {} : { viewer: entry.viewer }),
      network, stale: this.stale(entry), polling: this.viewers > 0, ...fetched(entry)
    };
  }

  /**
   * One pull request's detail, refreshed only as `mode` asks (`if_stale` as the panel reads it,
   * `now` as Refresh), as an asked read, with every local match. `cached` reads nothing from GitHub
   * and leaves the detail cache as it was.
   */
  async pullRequestSnapshot(repository: GithubRepository, number: number, mode: RefreshMode): Promise<PullRequestSnapshot> {
    const kept = this.details.get(pullKey(repository, number)) as DetailEntry<PullRequestDetail> | undefined;
    const { entry, network } = mode === 'cached'
      ? { entry: kept, network: 'none' as const }
      : await this.pullEntry(repository, number, { fresh: mode === 'now' && !this.lowBudget(), asked: true });
    const pull = entry?.data;
    let local: LocalMatches | undefined;
    if (pull?.state === 'open') local = (await this.matcher())(`${repository.owner}/${repository.name}`, [{ number, branch: pull.branch, onOrigin: pull.headOnOrigin, ...(pull.headRepository === undefined ? {} : { headRepository: pull.headRepository }) }]);
    else if (pull !== undefined) local = { holders: await this.finishedHolders(repository, pull), mains: [] };
    const stale = entry?.fetchedAt === undefined || this.outdated(entry, this.pullKnown(repository, number));
    return { ...(pull === undefined ? {} : { pullRequest: pull }), ...(entry?.missing === true ? { missing: true as const } : {}), ...(local === undefined ? {} : { local }), network, stale, polling: this.viewers > 0, ...(entry === undefined ? {} : fetched(entry)) };
  }

  /** One Issue's detail, kept as a pull request's is while the repository's issue list shows it unchanged. */
  async issueDetail(repository: GithubRepository, number: number, { fresh = false, project }: { fresh?: boolean; project?: string } = {}): Promise<Fetched<{ issue?: IssueDetail }>> {
    const listed = this.repositories.get(repositoryKey(repository));
    const known = listed?.fetchedAt === undefined ? undefined : listed.issues?.find(issue => issue.number === number);
    const { entry } = await this.detail(`issue:${repositoryKey(repository)}#${number}`, known === undefined ? undefined : { version: known.updatedAt ?? '', fetchedAt: listed!.fetchedAt! }, { fresh }, async (token) => {
      const payload = await this.client.query(token, issueQuery, { owner: repository.owner, name: repository.name, number }, issueAction);
      return readIssueDetail(repository, at(payload, 'data', 'repository', 'issue')) ?? { kind: 'failing', message: graphqlError(payload, issueAction).message };
    });
    if (entry.data === undefined) return fetched(entry);
    const { heads, ...issue } = entry.data;
    const destination = await this.holder(repository, heads, number, project);
    return { issue: { ...issue, ...(destination === undefined ? {} : { destination }) }, ...fetched(entry) };
  }

  /**
   * One repository's open pull requests asking the viewer directly for a review, for a Watch. The
   * poll's Review requests answer while they are under a minute old, whole, and newer than this
   * repository's own read; otherwise just this repository's are read, once a minute old.
   */
  async reviewRequests(repository: GithubRepository): Promise<Fetched<{ requests: ViewerReviewRequest[] }>> {
    const key = repositoryKey(repository);
    const unnamed = ({ repository: _repository, ...request }: RepositoryReviewRequest): ViewerReviewRequest => request;
    const { requests: polled, problem, fetchedAt: polledAt } = this.overviewEntry;
    const targetedAt = this.details.get(`requests:${key}`)?.fetchedAt;
    if (polled !== undefined && problem === undefined && polledAt !== undefined && !this.stale(this.overviewEntry) && polledAt >= (targetedAt ?? -Infinity)) return { requests: polled.filter(request => request.repository.toLowerCase() === key).map(unnamed), fetchedAt: polledAt };
    const { entry } = await this.detail(`requests:${key}`, undefined, { fresh: false }, async (token) => {
      const payload = await this.client.query(token, reviewRequestsQuery, { q: `repo:${repository.owner}/${repository.name} is:pr is:open user-review-requested:@me` }, requestsAction);
      const found = at(payload, 'data', 'requests');
      return found !== null && typeof found === 'object' ? { data: viewerRequests(nodes(found)), versions: [] } : { kind: 'failing', message: graphqlError(payload, requestsAction).message };
    });
    // the search's `repo:` already chose them, under whatever name GitHub now gives the repository
    return { requests: (entry.data ?? []).map(unnamed), ...fetched(entry) };
  }

  // the Worktree holding one of these heads of a repository, or created for this Issue, if any
  private async holder(repository: GithubRepository, heads: OverviewRow['heads'], issue?: number, project?: string): Promise<OverviewDestination | undefined> {
    const found = (await this.destinations(project))(`${repository.owner}/${repository.name}`, heads, issue);
    return found?.kind === 'worktree' ? found : undefined;
  }

  // the pull request as the newest list or branch lookup holding it last read it
  private knownPull(repository: GithubRepository, number: number): Known | undefined {
    const key = repositoryKey(repository);
    const listed = this.repositories.get(key);
    const reads = [...listed === undefined ? [] : [{ fetchedAt: listed.fetchedAt, pulls: listed.open }], ...[...this.branches.values()].filter(branch => repositoryKey(branch.repository) === key)];
    let known: Known | undefined;
    for (const { fetchedAt, pulls } of reads) {
      const pull = pulls?.find(candidate => candidate.number === number);
      if (pull !== undefined && fetchedAt !== undefined && (known === undefined || fetchedAt > known.fetchedAt)) known = { version: pullVersion(pull), fetchedAt };
    }
    return known;
  }

  // one detail, read again when it is missing, when its last read failed, when Refresh asks, or when
  // `outdated`; readers asking together share a read, and an `asked` read is held to the allowance.
  // The outcome says what reading it did.
  private async detail<T>(key: string, known: Known | undefined, { fresh, asked = false }: { fresh: boolean; asked?: boolean }, read: (token: string) => Promise<DetailRead<T>>): Promise<Detailed<T>> {
    const entry = (this.details.get(key) ?? {}) as DetailEntry<T>;
    // the least recently read is dropped first
    this.details.delete(key);
    this.details.set(key, entry);
    for (const [other, kept] of this.details) {
      if (this.details.size <= maxDetails) break;
      if (kept.refreshing === undefined) this.details.delete(other);
    }
    const before = { fetchedAt: entry.fetchedAt, failedAt: entry.failedAt };
    // a reader arriving during a read (Refresh's, say) gets what it reads
    if (entry.refreshing !== undefined) {
      await entry.refreshing;
      return { entry, network: settledOutcome(before, entry, true) ?? 'joined' };
    }
    const { fetchedAt } = entry;
    const now = this.now();
    // asking again straight after a failure does not ask GitHub again
    if (entry.failedAt !== undefined && now - entry.failedAt < refreshFloorMs) return { entry, network: 'throttled' };
    const due = fetchedAt === undefined || entry.problem !== undefined || (fresh && now - fetchedAt >= refreshFloorMs) || this.outdated(entry, known);
    if (!due) return { entry, network: fresh ? 'throttled' : 'not_needed' };
    if (asked && !this.spend()) return { entry, network: 'throttled' };
    await (entry.refreshing ??= this.readDetail(entry, read));
    return { entry, network: settledOutcome(before, entry, false) ?? 'not_needed' };
  }

  // whether a detail read is older than what it shows: a list read since (and under a minute old)
  // shows another version of it, or, when none has, it is a minute old
  private outdated(entry: DetailEntry<unknown>, known: Known | undefined): boolean {
    if (entry.fetchedAt === undefined) return true;
    return known !== undefined && known.fetchedAt > entry.fetchedAt && !this.stale(known) ? !(entry.versions ?? []).includes(known.version) : this.stale(entry);
  }

  private async readDetail<T>(entry: DetailEntry<T>, read: (token: string) => Promise<DetailRead<T>>): Promise<void> {
    const started = this.now();
    try {
      const token = await this.token();
      const result: DetailRead<T> = token === undefined ? { kind: 'no-token' as const, message: missingToken } : await read(token).catch((error: unknown) => {
        // anything but GitHub's own trouble is a bug
        if (!(error instanceof GithubRequestError)) throw error;
        return problemOf(error);
      });
      if (!('data' in result)) {
        const { missing, ...problem } = result;
        Object.assign(entry, { problem, failedAt: started });
        if (missing === true) entry.missing = true; else delete entry.missing;
      } else if (entry.fetchedAt === undefined || entry.fetchedAt <= started) {
        Object.assign(entry, result, { fetchedAt: started });
        delete entry.problem;
        delete entry.failedAt;
        delete entry.missing;
      }
    } finally {
      delete entry.refreshing;
    }
  }

  /** Reply to one of the pull request's Review threads, published at once (see `writes.replyToThread`). */
  async replyToThread(repository: GithubRepository, number: number, threadId: string, body: string): Promise<{ id: string; url?: string; pending: boolean }> {
    if (body.trim() === '' || body.length > maxCommentLength) throw new GithubRequestError(`A reply must hold 1 to ${maxCommentLength} characters.`, 400);
    await this.thread(repository, number, threadId);
    return await this.write(repository, number, async token => await replyToThread(this.client, token, threadId, body));
  }

  // set one exact current Review thread resolution state
  async resolveThread(repository: GithubRepository, number: number, threadId: string, resolved = true): Promise<void> {
    await this.thread(repository, number, threadId);
    await this.write(repository, number, async token => await resolveThread(this.client, token, threadId, resolved));
  }

  /** Ask one of the pull request's reviewers, a user or bot who reviewed it, for another review. */
  async rerequestReview(repository: GithubRepository, number: number, login: string): Promise<void> {
    const pull = await this.writable(repository, number);
    const found = pull.reviewers.find(candidate => candidate.login === login && candidate.team !== true);
    if (found?.id === undefined) throw new GithubRequestError(`@${login} is not a reviewer of pull request #${number}.`, 404);
    const ids = [found.id];
    await this.write(repository, number, async token => await rerequestReviews(this.client, token, pull.id, found.bot ? { botIds: ids } : { userIds: ids }));
  }

  /**
   * What a new pull request from a Worktree's branch starts as: into the repository's default branch
   * (as the New worktree dialog finds it), titled after the branch's first commit past it, and the
   * Issue the Worktree was made for.
   */
  async pullRequestDraft(worktreeId: string): Promise<PullRequestDraft> {
    const { worktree, branch, base } = await this.pullRequestSource(worktreeId, await this.token());
    const commits = await this.git('/usr/bin/git', [...repositoryArgs(worktree.identity), 'log', '--reverse', '--format=%s', `refs/remotes/origin/${base}..refs/heads/${branch}`, '--']);
    const title = commits.code === 0 ? commits.stdout.split('\n')[0]!.trim() : '';
    return { branch, base, title, ...(worktree.issue === undefined ? {} : { issue: worktree.issue }) };
  }

  /**
   * Push a Worktree's branch to origin with an upstream, then open its pull request. The push is
   * refused as git refuses it (nothing is forced); a creation that failed may still have applied,
   * so the repository is read again either way.
   */
  async createPullRequest(worktreeId: string, input: { title: string; body: string; base: string; draft: boolean }): Promise<{ number: number; url: string }> {
    const title = input.title.trim();
    if (title === '' || title.length > maxTitleLength) throw new GithubRequestError(`A title must hold 1 to ${maxTitleLength} characters.`, 400);
    if (input.body.length > maxCommentLength) throw new GithubRequestError(`A description must hold at most ${maxCommentLength} characters.`, 400);
    const base = input.base.trim();
    // a plain branch name: no leading `-`, `.` or `/`, no `..`
    if (!/^(?![-./])(?!.*\.\.)[\w./-]{1,255}$/u.test(base)) throw new GithubRequestError('The base must be a branch name.', 400);
    const token = await this.token();
    // one exact nonempty credential proves the parent and performs the mutation
    if (token === undefined || token.trim() === '') throw new GithubRequestError(missingToken, 503);
    const { worktree, branch, repository } = await this.pullRequestSource(worktreeId, token);
    if (branch === base) throw new GithubRequestError(`A pull request from ${branch} cannot go into ${branch} itself.`, 409);
    const pushed = await this.command('/usr/bin/git', [...repositoryArgs(worktree.identity), 'push', '--set-upstream', 'origin', `refs/heads/${branch}:refs/heads/${branch}`], undefined, pushTimeoutMs)
      .catch((error: unknown) => ({ code: -1, stdout: '', stderr: error instanceof Error ? error.message : String(error) }));
    if (pushed.code !== 0) {
      // git's own lines say why (a rejected ref, a refused login), its hints how to go on
      const why = (pushed.stderr ?? '').split('\n').map(line => line.trim()).filter(line => line !== '' && !line.startsWith('hint:')).join(' ').slice(0, 500);
      throw new GithubRequestError(`The push failed: ${why || `git exited ${pushed.code}`}`, 409);
    }
    let created: { number: number; url: string } | undefined;
    try {
      created = await createPullRequest(this.client, token, repository, { base, head: branch, title, body: input.body, draft: input.draft });
      return created;
    } finally {
      this.changed(repository, created?.number);
    }
  }

  // a linked Worktree's branch on a github.com origin, which a pull request can be opened from: the
  // one git has checked out now, never a fork checkout or the repository's default branch (`base`)
  private async pullRequestSource(worktreeId: string, token?: string): Promise<{ worktree: Worktree; branch: string; repository: GithubRepository; base: string }> {
    const worktree = this.worktrees().find(candidate => candidate.id === worktreeId);
    const project = worktree === undefined ? undefined : this.projects().find(candidate => candidate.id === worktree.projectId);
    const repository = project?.mode === 'repository' ? await this.repositoryAt(project.path, true).catch(() => undefined) : undefined;
    if (worktree === undefined || project === undefined || repository === undefined) throw new GithubRequestError('No Worktree with a github.com origin by that id.', 404);
    if (worktree.main) throw new GithubRequestError('A pull request is opened from a linked Worktree, not the main one.', 409);
    const branch = await checkoutBranch(worktree.identity, this.git);
    if (branch === undefined || forkCheckoutIdentity(branch) !== undefined) throw new GithubRequestError('This Worktree has no branch of its own to open a pull request from.', 409);
    const base = await repositoryDefaultBranch(project.path, this.git) ?? '';
    if (branch === base) throw new GithubRequestError(`${branch} is the repository's default branch; a pull request is opened from a branch of its own.`, 409);
    await this.refuseParentPullRequest(repository, branch, token);
    return { worktree, branch, repository, base };
  }

  // refuse a real local fork branch that already heads an open pull request in its direct parent
  private async refuseParentPullRequest(repository: GithubRepository, branch: string, token?: string): Promise<void> {
    // a draft may be read without auth, but no write may treat that as negative proof
    if (token === undefined || token.trim() === '') return;
    const parent = await this.readRepositoryParent(repository, token);
    if (parent === undefined) return;
    const payload = await this.client.query(token, parentHeadQuery, { owner: parent.owner, name: parent.name, branch }, 'GitHub could not verify whether this branch already has a pull request');
    if (Array.isArray(payload.errors) && payload.errors.length > 0) throw graphqlError(payload, 'GitHub could not verify whether this branch already has a pull request');
    const connection = at(payload, 'data', 'repository', 'pullRequests');
    const total = at(connection, 'totalCount');
    const found = nodes(connection);
    // incomplete pages and malformed heads cannot prove that creation is safe
    if (!Number.isInteger(total) || Number(total) < 0 || Number(total) !== found.length || found.length > parentHeadPage) throw new GithubRequestError('GitHub returned incomplete pull request data for this branch.', 502, undefined, 'transient');
    const heads = found.map(node => repositoryName(at(node, 'headRepository', 'nameWithOwner')));
    if (heads.some(head => head === undefined)) throw new GithubRequestError('GitHub returned incomplete pull request data for this branch.', 502, undefined, 'transient');
    // only the exact live origin's head in the exact authenticated parent is the existing pull request
    if (heads.some(head => repositoryKey(head!) === repositoryKey(repository))) throw new GithubRequestError(`This Worktree's branch already heads an open pull request in ${parent.owner}/${parent.name}.`, 409);
  }

  // the pull request as its detail shows it, which a write must find its target in
  private async writable(repository: GithubRepository, number: number): Promise<PullRequestDetail> {
    const { pullRequest, problem } = await this.pullRequestDetail(repository, number);
    if (pullRequest === undefined) throw problemError(problem ?? { kind: 'failing', message: `${detailAction}.` });
    return pullRequest;
  }

  private async thread(repository: GithubRepository, number: number, threadId: string): Promise<void> {
    if (!(await this.writable(repository, number)).threads.some(thread => thread.id === threadId)) throw new GithubRequestError(`Pull request #${number} has no such Review thread.`, 404);
  }

  // one write to a pull request, after which what the console shows of it is read again
  private async write<T>(repository: GithubRepository, number: number, send: (token: string) => Promise<T>): Promise<T> {
    const token = await this.token();
    if (token === undefined) throw new GithubRequestError(missingToken, 503);
    try {
      return await send(token);
    } finally {
      // even a failed write may have been applied
      this.changed(repository, number);
    }
  }

  /**
   * The console wrote to a pull request (here, or Review tour posting), or tried to create one
   * (`number` unknown when that failed): its detail and repository are read again now (the
   * revision moves, so every view showing it asks again), and while a browser watches, the
   * Overview's searches once GitHub's search index has caught up.
   */
  changed(repository: GithubRepository, number?: number): void {
    if (number !== undefined) this.details.delete(`pull:${repositoryKey(repository)}#${number}`);
    this.changes += 1;
    this.background(this.refreshRepository(repository));
    // one later read covers writes in quick succession
    if (this.searchLag !== undefined) this.timer.clear(this.searchLag);
    this.searchLag = this.viewers === 0 ? undefined : this.timer.set(() => {
      this.searchLag = undefined;
      this.background(this.overviewEntry.refreshing ?? this.read([], false, true));
    }, searchLagMs);
  }

  /**
   * Which of these branch heads a merged or closed pull request proves finished, from data under a
   * minute old (or read now, when `fresh` or older). Only the exact final head counts, unless
   * `acceptAncestor` (for offering a worktree's removal, never for deleting a branch) also takes a
   * head GitHub shows is behind one, as when the author pushed past the checkout. An open pull
   * request for the branch, or any doubt, proves nothing; so does a branch the dashboard reads as
   * unpublished, which is never looked up by name.
   */
  async cleanupHeads(repository: GithubRepository, heads: readonly { branch: string; head: string }[], { fresh = false, acceptAncestor = false }: { fresh?: boolean; acceptAncestor?: boolean } = {}): Promise<Map<string, PullRequestCleanupStatus>> {
    // reject incomplete identities before touching GitHub
    const valid = heads.filter(({ branch, head }) => branch.trim() !== '' && /^[a-f0-9]{40}$/iu.test(head)).map(({ branch, head }) => ({ entry: this.branchEntry(repository, branch), head: head.toLowerCase() })).filter(({ entry }) => !this.tracked(entry) || this.polledByName(entry));
    const due = [...new Set(valid.map(({ entry }) => entry).filter(entry => fresh || this.stale(entry)))];
    for (let offset = 0; offset < due.length; offset += maxBranches) await this.read([{ repository, list: false, branches: due.slice(offset, offset + maxBranches) }], false);
    const statuses = new Map<string, PullRequestCleanupStatus>();
    for (const { entry, head } of valid) {
      const status = await this.cleanupStatus(entry, head, acceptAncestor);
      if (status !== undefined) statuses.set(entry.name, status);
    }
    return statuses;
  }

  // the poll: start it now, or once the last one is a minute old
  private schedule(): void {
    this.unschedule();
    if (this.viewers === 0) return;
    const due = this.lastPollAt === undefined ? 0 : Math.max(0, this.lastPollAt + this.client.interval(freshMs) - this.now());
    this.scheduled = this.timer.set(() => {
      this.scheduled = undefined;
      this.background(this.poll().finally(() => { if (this.scheduled === undefined) this.schedule(); }));
    }, due);
  }

  // a read nobody waits for; GitHub's trouble is already kept as a problem
  private background(work: Promise<void>): void {
    work.catch(() => undefined);
  }

  private unschedule(): void {
    if (this.scheduled !== undefined) this.timer.clear(this.scheduled);
    this.scheduled = undefined;
  }

  // read every Project's lists and every tracked branch in one request
  private async poll(): Promise<void> {
    this.lastPollAt = this.now();
    const plans = new Map<string, Plan>();
    const plan = (repository: GithubRepository): Plan => {
      const key = repositoryKey(repository);
      const found = plans.get(key) ?? { repository, list: true, branches: [] };
      plans.set(key, found);
      return found;
    };
    for (const { repository } of await this.projectRepositories()) plan(repository);
    for (const entry of this.branches.values()) {
      if (!this.tracked(entry)) continue;
      const found = plan(entry.repository);
      if (this.polledByName(entry)) found.branches.push(entry);
    }
    // the searches go in a read of their own, so a slow or failing search cannot stall the lists
    await Promise.all([this.read([...plans.values()], false), this.overviewEntry.refreshing ?? this.read([], false, true)]);
  }

  private tracked(entry: BranchEntry): boolean {
    return entry.readAt !== undefined && this.now() - entry.readAt < trackMs;
  }

  // unpublished branches are never looked up by name, unless one held a pull request when it was
  // (its merge then pruned the remote ref); a fork checkout is looked up by number
  private polledByName(entry: BranchEntry): boolean {
    return entry.published || forkCheckoutIdentity(entry.name) !== undefined || (entry.pulls ?? []).some(pull => this.holds(entry, pull));
  }

  private stale(entry: Entry): boolean {
    return entry.fetchedAt === undefined || this.now() - entry.fetchedAt >= this.client.interval(freshMs);
  }

  private repositoryEntry(repository: GithubRepository): RepositoryEntry {
    const key = repositoryKey(repository);
    const entry = this.repositories.get(key) ?? { repository };
    this.repositories.set(key, entry);
    return entry;
  }

  private branchEntry(repository: GithubRepository, name: string, headRepository?: GithubRepository): BranchEntry {
    const key = branchKey(repository, name, headRepository);
    const found = this.branches.get(key);
    if (found !== undefined) return found;
    // drop branches nobody read or looked up for ten minutes on each miss
    for (const [other, entry] of this.branches) {
      if (!this.tracked(entry) && entry.refreshing === undefined && Math.max(entry.readAt ?? 0, entry.fetchedAt ?? 0) + trackMs <= this.now()) this.branches.delete(other);
    }
    const entry: BranchEntry = { repository, name, headRepository, published: false };
    this.branches.set(key, entry);
    return entry;
  }

  // read one repository's lists and its tracked branches, unless a read of them is running
  private async refreshRepository(repository: GithubRepository): Promise<void> {
    const entry = this.repositoryEntry(repository);
    if (entry.refreshing !== undefined) return await entry.refreshing;
    const key = repositoryKey(repository);
    const branches = [...this.branches.values()].filter(branch => repositoryKey(branch.repository) === key && this.tracked(branch) && this.polledByName(branch));
    await this.read([{ repository, list: true, branches: branches.slice(0, maxBranches) }], false);
  }

  // bring one branch's data under a minute old: by name when published, else through its repository's list
  private async refreshBranch(entry: BranchEntry): Promise<void> {
    if (!this.polledByName(entry)) {
      if (this.stale(this.repositoryEntry(entry.repository))) await this.refreshRepository(entry.repository);
      return;
    }
    if (entry.refreshing !== undefined) return await entry.refreshing;
    if (this.stale(entry)) await this.read([{ repository: entry.repository, list: false, branches: [entry] }], true);
  }

  // one GraphQL read of `plans` (and the Overview's searches, with `overview`), stored as it
  // arrives; a failure keeps every entry's last data beside the problem. `full` also counts a
  // looked-up branch's threads and closing issues.
  private async read(plans: readonly Plan[], full: boolean, overview = false): Promise<void> {
    const wanted = plans.filter(plan => plan.list || plan.branches.length > 0);
    if (wanted.length === 0 && !overview) return;
    const entries = [...wanted.flatMap(plan => this.planEntries(plan)), ...(overview ? [this.overviewEntry] : [])];
    const reading = this.fetch(wanted, full, overview);
    const settled = reading.then(() => undefined, () => undefined);
    for (const entry of entries) entry.refreshing = settled;
    try {
      await reading;
    } finally {
      for (const entry of entries) if (entry.refreshing === settled) delete entry.refreshing;
    }
  }

  private async fetch(plans: readonly Plan[], full: boolean, overview: boolean): Promise<void> {
    const started = this.now();
    const searched = overview ? [this.overviewEntry] : [];
    const token = await this.token();
    if (token === undefined) return this.failed(plans, { kind: 'no-token', message: missingToken }, searched);
    let payload: GraphqlPayload;
    try {
      const { query, variables } = readQuery(plans, full, overview);
      payload = await this.client.query(token, query, variables, readAction);
    } catch (error) {
      // anything but GitHub's own trouble is a bug
      if (!(error instanceof GithubRequestError)) throw error;
      return this.failed(plans, problemOf(error), searched);
    }
    if (overview) {
      const [mine, reviews, assigned] = [at(payload, 'data', 'mine'), at(payload, 'data', 'reviews'), at(payload, 'data', 'assigned')];
      const total = (search: unknown): number => positive(at(search, 'issueCount')) ?? 0;
      // a search GitHub withheld (named in `errors`) is not an empty one
      if ([mine, reviews, assigned].some(search => search === null || typeof search !== 'object')) this.failed([], { kind: 'failing', message: graphqlError(payload, readAction).message }, searched);
      else {
        // the badge counts against the seen record, so it is read before the lists land
        await this.seen.load();
        // a list cut at its page may miss a repository's requests, which a Watch then reads itself
        const complete = nodes(reviews).length >= total(reviews);
        const viewer = at(payload, 'data', 'viewer', 'login');
        this.store(this.overviewEntry, started, { mine: nodes(mine).flatMap(myPullRow), reviews: nodes(reviews).flatMap(reviewRow), issues: nodes(assigned).flatMap(issueRow), totals: { mine: total(mine), reviews: total(reviews), issues: total(assigned) }, requests: complete ? viewerRequests(nodes(reviews)) : undefined, viewer: typeof viewer === 'string' ? viewer : undefined });
        await this.pruneSeen();
      }
    }
    plans.forEach((plan, index) => {
      const node = at(payload, 'data', `r${index}`);
      // GitHub answers for the repositories it can show and names the rest in `errors`
      if (node === null || typeof node !== 'object') return this.failed([plan], { kind: 'failing', message: graphqlError(payload, readAction).message });
      if (plan.list) {
        const [open, issues] = [at(node, 'open'), at(node, 'issues')];
        // a list GitHub withheld (named in `errors`) is not an empty one
        if (open === null || typeof open !== 'object' || issues === null || typeof issues !== 'object') this.failed([{ ...plan, branches: [] }], { kind: 'failing', message: graphqlError(payload, readAction).message });
        else this.store(this.repositoryEntry(plan.repository), started, { open: nodes(open).map(pull => readPull(pull, plan.repository)).filter((pull): pull is Pull => pull !== undefined), issues: nodes(issues).flatMap(readIssue) });
      }
      plan.branches.forEach((entry, position) => this.store(entry, started, readBranch(at(node, `b${position}`), plan.repository, forkCheckoutIdentity(entry.name) !== undefined)));
    });
  }

  // the cache entries one read fills
  private planEntries(plan: Plan): Entry[] {
    return [...(plan.list ? [this.repositoryEntry(plan.repository)] : []), ...plan.branches];
  }

  // keep what one read gave, unless a read that started later already stored newer data; the
  // revision moves when the data or its problem changes
  private store<T extends Entry>(entry: T, started: number, data: Partial<T>): void {
    if (entry.fetchedAt !== undefined && entry.fetchedAt > started) return;
    const changed = entry.problem !== undefined || (Object.keys(data) as (keyof T)[]).some(key => JSON.stringify(entry[key]) !== JSON.stringify(data[key]));
    Object.assign(entry, data, { fetchedAt: started });
    delete entry.problem;
    delete entry.failedAt;
    if (changed) this.changes += 1;
  }

  private failed(plans: readonly Plan[], problem: GithubProblem, others: readonly Entry[] = []): void {
    for (const entry of [...plans.flatMap(plan => this.planEntries(plan)), ...others]) {
      if (JSON.stringify(entry.problem) !== JSON.stringify(problem)) this.changes += 1;
      entry.problem = problem;
      entry.failedAt = this.now();
    }
  }

  // whether a pull request is this branch's: from the exact head repository, or by number for a fork checkout
  private holds(entry: BranchEntry, pull: Pull): boolean {
    const fork = forkCheckoutIdentity(entry.name);
    // contextual branches are bound to their base repository
    if (fork !== undefined) return pull.number === fork.number && (fork.repository === undefined || fork.repository === repositoryKey(entry.repository));
    // a same-name branch in the parent or another fork is not this checkout's head
    return pull.branch === entry.name && (entry.headRepository === undefined ? pull.headOnOrigin : pull.headRepository?.toLowerCase() === repositoryKey(entry.headRepository));
  }

  // the branch's pull request from the newer of its own lookup and its repository's open list:
  // an open one first, else the latest merged; one closed without merging shows nothing
  private summaryOf(entry: BranchEntry): BranchSummary {
    const listed = this.repositories.get(repositoryKey(entry.repository));
    const listedOpen = (listed?.open ?? []).filter(pull => this.holds(entry, pull));
    const own = (entry.pulls ?? []).filter(pull => this.holds(entry, pull));
    const ownNewer = entry.fetchedAt !== undefined && (listed?.fetchedAt === undefined || entry.fetchedAt >= listed.fetchedAt);
    // a lookup GitHub cut short may have missed the branch's own pull request among forks' of the same name
    const pulls = ownNewer && entry.complete === true ? own : [...listedOpen, ...own.filter(pull => ownNewer || pull.state !== 'open')];
    const chosen = pulls.find(pull => pull.state === 'open') ?? pulls.find(pull => pull.state === 'merged');
    // a lookup by name does not count threads; the open list does
    const counted = chosen?.unresolvedThreads === undefined ? listedOpen.find(pull => pull.number === chosen?.number) : undefined;
    return { ...(chosen === undefined ? {} : { pullRequest: summary({ ...chosen, ...(counted?.unresolvedThreads === undefined ? {} : { unresolvedThreads: counted.unresolvedThreads }) }) }), ...fetched(ownNewer || listed === undefined ? entry : listed) };
  }

  // what one branch's last lookup proves about one exact head; any failure or gap proves nothing
  private async cleanupStatus(entry: BranchEntry, head: string, acceptAncestor: boolean): Promise<PullRequestCleanupStatus | undefined> {
    if (entry.fetchedAt === undefined || entry.problem !== undefined || entry.complete !== true) return undefined;
    const pulls = (entry.pulls ?? []).filter(pull => this.holds(entry, pull));
    if (pulls.some(pull => pull.state === 'open')) return undefined;
    const exact = pulls.filter(pull => pull.headSha === head);
    if (exact.some(pull => pull.state === 'merged')) return 'merged';
    if (exact.length > 0) return 'closed';
    if (!acceptAncestor) return undefined;
    const finals = [...pulls.filter(pull => pull.state === 'merged'), ...pulls.filter(pull => pull.state === 'closed')];
    for (const final of finals.slice(0, maxAncestorCompares)) {
      const compared = await this.compare(entry.repository, final.headSha, head);
      if (compared === 'behind' || compared === 'identical') return final.state as PullRequestCleanupStatus;
    }
    return undefined;
  }

  // how `head` stands against `base` on GitHub, remembered once known; a failure is retried next time
  private async compare(repository: GithubRepository, base: string, head: string): Promise<unknown> {
    const key = `${repositoryKey(repository)}:${base}...${head}`;
    if (this.compares.has(key)) return this.compares.get(key);
    const token = await this.token();
    const response = await this.client.get(apiUrl(repository, `compare/${base}...${head}`), token, 'GitHub could not compare the checkout with its pull request').catch(() => undefined);
    const status = at(await response?.json().catch(() => undefined), 'status');
    if (typeof status !== 'string') return undefined;
    if (this.compares.size >= maxCompares) this.compares.delete(this.compares.keys().next().value!);
    this.compares.set(key, status);
    return status;
  }

  private async origin(path: string): Promise<GithubRepository | undefined> {
    const remote = await this.command('/usr/bin/git', [...repositoryArgs(path), 'remote', 'get-url', 'origin']);
    return remote.code === 0 ? githubRepository(remote.stdout) : undefined;
  }
}

// one well-formed comment; a deleted account reads as GitHub's own `ghost`; `mine` marks the viewer's
function prComment(value: unknown): PullRequestComment[] {
  const [id, body, createdAt, url] = [at(value, 'id'), at(value, 'body'), at(value, 'createdAt'), at(value, 'url')];
  if (typeof id !== 'string' || typeof body !== 'string' || typeof createdAt !== 'string' || typeof url !== 'string' || !url.startsWith('https://github.com/')) return [];
  const login = at(value, 'author', 'login');
  const author = typeof login === 'string' ? login : 'ghost';
  // the last edit by someone else makes the text theirs too
  const editor = at(value, 'editor', 'login');
  return [{ id, author, bot: at(value, 'author', '__typename') === 'Bot', ...(at(value, 'viewerDidAuthor') === true ? { mine: true as const } : {}), ...(typeof editor === 'string' && editor !== author ? { editedBy: editor } : {}), body, createdAt, url }];
}

// what a detail was read at: a list or branch lookup reading the pull request otherwise means it changed
const pullVersion = (pull: Pull): string => [pull.state, pull.updatedAt, pull.headSha, pull.checks, pull.conflicts, pull.unresolvedThreads].join('|');

// a link to a web page, which a check may name on any host
function webUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : undefined;
  } catch { return undefined; }
}

// one check run or commit status; a run that concluded counts as GitHub's rollup counts it, even
// one still reporting itself in progress
function readCheck(value: unknown): PullRequestCheck[] {
  const run = at(value, '__typename') === 'CheckRun';
  const [name, url] = run ? [at(value, 'name'), webUrl(at(value, 'detailsUrl'))] : [at(value, 'context'), webUrl(at(value, 'targetUrl'))];
  if (typeof name !== 'string') return [];
  const [conclusion, state] = [at(value, 'conclusion'), at(value, 'state')];
  const status: PullRequestCheck['status'] = run
    ? typeof conclusion !== 'string' ? 'pending' : conclusion === 'SUCCESS' ? 'passed' : conclusion === 'NEUTRAL' || conclusion === 'SKIPPED' ? 'skipped' : 'failed'
    : state === 'SUCCESS' ? 'passed' : state === 'FAILURE' || state === 'ERROR' ? 'failed' : 'pending';
  return [{ name, status, ...(url === undefined ? {} : { url }) }];
}

const reviewStates = { APPROVED: 'approved', CHANGES_REQUESTED: 'changes', COMMENTED: 'commented', DISMISSED: 'dismissed' } as const;

// each reviewer's latest submitted review, then those asked for a review now (teams by slug)
function readReviewers(node: unknown, head: string): PullRequestReviewer[] {
  const reviewers = new Map<string, PullRequestReviewer>();
  for (const review of nodes(at(node, 'latestReviews'))) {
    const [login, state] = [at(review, 'author', 'login'), reviewStates[at(review, 'state') as keyof typeof reviewStates]];
    if (typeof login !== 'string' || state === undefined) continue;
    const [commit, id] = [at(review, 'commit', 'oid'), at(review, 'author', 'id')];
    reviewers.set(login, { login, ...(typeof id === 'string' ? { id } : {}), ...(at(review, 'author', '__typename') === 'Bot' ? { bot: true as const } : {}), state, ...(typeof commit === 'string' && commit.toLowerCase() !== head ? { newCommits: true as const } : {}) });
  }
  for (const request of nodes(at(node, 'reviewRequests'))) {
    const reviewer = at(request, 'requestedReviewer');
    const team = at(reviewer, '__typename') === 'Team';
    const login = at(reviewer, team ? 'slug' : 'login');
    if (typeof login !== 'string') continue;
    const key = team ? `team:${login}` : login;
    const id = at(reviewer, 'id');
    reviewers.set(key, { ...reviewers.get(key) ?? { login, ...(typeof id === 'string' ? { id } : {}), ...(team ? { team: true as const } : at(reviewer, '__typename') === 'Bot' ? { bot: true as const } : {}) }, requested: true });
  }
  return [...reviewers.values()];
}

// one pull request's detail as GitHub gave it; undefined for none, or one that is not well formed
function readDetail(repository: GithubRepository, node: unknown): { data: PullRequestDetail; versions: string[] } | undefined {
  const pull = readPull(node, repository);
  if (pull === undefined) return undefined;
  const threads = nodes(at(node, 'reviewThreads')).flatMap((thread): PullRequestReviewThread[] => {
    // a thread longer than the page of its latest comments still opens with its first
    const [openerNode] = nodes(at(thread, 'opener'));
    // a comment in the viewer's unsubmitted Draft review is `pending`
    const read = (node: unknown) => prComment(node).map(comment => at(node, 'state') === 'PENDING' ? { ...comment, pending: true as const } : comment);
    const [opener] = read(openerNode);
    const latest = nodes(at(thread, 'comments')).flatMap(read);
    const comments = opener === undefined || latest.some(comment => comment.id === opener.id) ? latest : [opener, ...latest];
    const [id, path] = [at(thread, 'id'), at(thread, 'path')];
    if (typeof id !== 'string' || typeof path !== 'string' || comments.length === 0) return [];
    const line = positive(at(thread, 'line')) ?? positive(at(thread, 'originalLine'));
    const startLine = positive(at(thread, 'startLine')) ?? positive(at(thread, 'originalStartLine'));
    const diffHunk = at(openerNode ?? nodes(at(thread, 'comments'))[0], 'diffHunk');
    const resolver = at(thread, 'resolvedBy', 'login');
    const resolvedBy = typeof resolver === 'string' ? { login: resolver, ...(at(thread, 'resolvedBy', 'isViewer') === true ? { mine: true as const } : {}) } : undefined;
    return [{ id, path, ...(line === undefined ? {} : { line }), ...(startLine === undefined || startLine === line ? {} : { startLine }), ...(at(thread, 'diffSide') === 'LEFT' ? { leftSide: true as const } : {}), ...(at(openerNode, 'state') === 'PENDING' ? { pending: true as const } : {}), resolved: at(thread, 'isResolved') === true, ...(resolvedBy === undefined ? {} : { resolvedBy }), outdated: at(thread, 'isOutdated') === true, diffHunk: typeof diffHunk === 'string' ? diffHunk : '', comments }];
  });
  // a review with no summary text is only its inline threads; a pending one is the viewer's unsent draft
  const reviews = nodes(at(node, 'reviews')).flatMap(review => {
    const state = at(review, 'state');
    if (typeof state !== 'string' || state === 'PENDING') return [];
    return prComment({ ...review as object, createdAt: at(review, 'submittedAt') }).filter(comment => comment.body.trim() !== '').map(comment => ({ ...comment, state }));
  });
  // GitHub records a lone reply to a thread as a review of its own, which is not a re-review,
  // unless Post to PR added it to a Draft review the viewer then submitted
  const lonelyReply = (review: unknown) => {
    const [reply] = nodes(at(review, 'comments'));
    return at(review, 'state') === 'COMMENTED' && String(at(review, 'body') ?? '').trim() === '' && at(review, 'comments', 'totalCount') === 1 && typeof at(reply, 'replyTo', 'id') === 'string' && !replyMarkerAtEnd.test(String(at(reply, 'body') ?? '').trimEnd());
  };
  const viewerReviewCommit = nodes(at(node, 'reviews')).filter(review => at(review, 'viewerDidAuthor') === true && typeof at(review, 'state') === 'string' && at(review, 'state') !== 'PENDING' && !lonelyReply(review)).map(review => at(review, 'commit', 'oid')).filter((oid): oid is string => typeof oid === 'string' && objectId.test(oid)).at(-1);
  // the submitter's opening comment, left out when they wrote none
  const [description] = prComment(node).filter(comment => comment.body.trim() !== '');
  const mergeable = at(node, 'mergeable');
  const name = `${repository.owner}/${repository.name}`;
  // only this repository's: the panel opens a Linked issue by number
  const linkedIssues = nodes(at(node, 'closingIssuesReferences')).filter(issue => String(at(issue, 'repository', 'nameWithOwner')).toLowerCase() === name.toLowerCase()).flatMap((issue): LinkedIssue[] => {
    const [number, title, url, state] = [positive(at(issue, 'number')), at(issue, 'title'), githubUrl(at(issue, 'url')), at(issue, 'state')];
    return number === undefined || typeof title !== 'string' || url === undefined ? [] : [{ number, title, url, state: state === 'CLOSED' ? 'closed' : 'open' }];
  });
  const { unresolvedThreads: _threads, closingIssues: _closing, conflicts: _conflicts, ...fields } = pull;
  const full = (connection: unknown, limit: number) => nodes(connection).length >= limit;
  const pageFull = {
    ...(full(at(node, 'reviewThreads'), detailPageLimits.threads) ? { threads: true as const } : {}), ...(full(at(node, 'reviews'), detailPageLimits.reviews) ? { reviews: true as const } : {}),
    ...(full(at(node, 'comments'), detailPageLimits.comments) ? { comments: true as const } : {}), ...(full(at(node, 'statusCheckRollup', 'contexts'), detailPageLimits.checks) ? { checks: true as const } : {}),
    ...(full(at(node, 'latestReviews'), detailPageLimits.reviewers) || full(at(node, 'reviewRequests'), detailPageLimits.reviewers) ? { reviewers: true as const } : {})
  };
  return {
    data: {
      ...fields, id: String(at(node, 'id')), repository: name, ...(Object.keys(pageFull).length === 0 ? {} : { pageFull }), ...(description === undefined ? {} : { description }), ...(viewerReviewCommit === undefined ? {} : { viewerReviewCommit }), threads, reviews, comments: nodes(at(node, 'comments')).flatMap(prComment),
      mergeable: mergeable === 'CONFLICTING' ? 'conflicting' : mergeable === 'MERGEABLE' ? 'mergeable' : 'unknown',
      checkRuns: nodes(at(node, 'statusCheckRollup', 'contexts')).flatMap(readCheck), reviewers: readReviewers(node, pull.headSha), linkedIssues
    },
    versions: [pullVersion(pull), pullVersion({ ...pull, unresolvedThreads: undefined })]
  };
}

// one Issue's detail as GitHub gave it, with the heads of its own repository's linked pull
// requests, which find its Worktree
function readIssueDetail(repository: GithubRepository, node: unknown): { data: IssueDetail & { heads: OverviewRow['heads'] }; versions: string[] } | undefined {
  const [issue] = readIssue(node);
  const state = at(node, 'state');
  if (issue === undefined || (state !== 'OPEN' && state !== 'CLOSED')) return undefined;
  const name = `${repository.owner}/${repository.name}`;
  const body = at(node, 'body');
  const labels = nodes(at(node, 'labels')).map(label => at(label, 'name')).filter((label): label is string => typeof label === 'string');
  const linked = nodes(at(node, 'closedByPullRequestsReferences')).filter(pull => String(at(pull, 'repository', 'nameWithOwner')).toLowerCase() === name.toLowerCase()).flatMap(pull => {
    const [number, title, url, pullState] = [positive(at(pull, 'number')), at(pull, 'title'), githubUrl(at(pull, 'url')), at(pull, 'state')];
    if (number === undefined || typeof title !== 'string' || url === undefined) return [];
    return [{ pull: { number, title, url, state: pullState === 'MERGED' ? 'merged' as const : pullState === 'CLOSED' ? 'closed' as const : 'open' as const, draft: at(pull, 'isDraft') === true }, heads: pullHead(pull, number) }];
  });
  return {
    data: { ...issue, repository: name, state: state === 'OPEN' ? 'open' : 'closed', body: typeof body === 'string' ? body : '', labels, linkedPullRequests: linked.map(({ pull }) => pull), heads: linked.flatMap(({ heads }) => heads) },
    versions: [issue.updatedAt ?? '']
  };
}
