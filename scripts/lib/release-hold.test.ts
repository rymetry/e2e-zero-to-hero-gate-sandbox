import { describe, expect, it } from 'vitest';
import {
  evaluateGraphqlHoldIssue,
  parseHoldIssueGraphqlResponse,
} from './release-hold.mjs';

const repo = 'owner/site';
const options = {
  expectedRepo: repo,
  expectedIssueNumber: 42,
  owners: ['owner'],
};
const event = {
  id: 'CE-1',
  createdAt: '2026-12-19T01:00:00Z',
  actor: { login: 'owner' },
  closer: null,
};
const issue = {
  number: 42,
  state: 'OPEN',
  author: { login: 'owner' },
  timelineItems: { totalCount: 1, nodes: [event] },
};
const data = { repository: { nameWithOwner: repo, issue } };

describe('hold issue query', () => {
  it('uses the returned repository and the latest event even for a reopened hold', () => {
    const parsed = parseHoldIssueGraphqlResponse({ data, errors: [] });
    expect(parsed).toEqual({ ...issue, repo });
    expect(evaluateGraphqlHoldIssue(parsed, options)).toEqual({
      kind: 'OPEN',
      blocksDeploy: true,
      reason: 'HOLD_OPEN',
      holdEventId: 'open:42:after:CE-1',
      holdReleasedAt: null,
      holdReleasedMs: null,
      lastClosedAt: event.createdAt,
    });
  });
  it('allows a history longer than the last event query', () => {
    const parsed = parseHoldIssueGraphqlResponse({
      data: {
        repository: {
          nameWithOwner: repo,
          issue: { ...issue, timelineItems: { totalCount: 6, nodes: [event] } },
        },
      },
    });
    expect(evaluateGraphqlHoldIssue(parsed, options).holdEventId).toBe(
      'open:42:after:CE-1',
    );
  });
  it('rejects partial GraphQL data even when it looks releasable', () => {
    expect(() => parseHoldIssueGraphqlResponse({ data, errors: {} })).toThrow(
      '公開保留管理 Issue の GraphQL errors が不正です',
    );
    expect(() =>
      parseHoldIssueGraphqlResponse({
        data,
        errors: [{ message: 'denied' }, null, 'unavailable'],
      }),
    ).toThrow(/^denied; null; unavailable$/);
    expect(() =>
      parseHoldIssueGraphqlResponse({ data, errors: [{ message: 'denied' }] }),
    ).toThrow(/^denied$/);
  });
  it.each([
    null,
    {},
    { data: null },
    { data: { repository: null } },
    { data: { repository: { issue: null } } },
  ])('treats absent issue data as unavailable (%j)', (response) => {
    expect(parseHoldIssueGraphqlResponse(response)).toBeNull();
  });
  it('does not infer a repository from untrusted issue fields', () => {
    const parsed = parseHoldIssueGraphqlResponse({
      data: { repository: { nameWithOwner: 42, issue: { ...issue, repo } } },
    });
    expect(parsed?.repo).toBe('');
    expect(evaluateGraphqlHoldIssue(parsed, options).reason).toBe(
      'HOLD_ISSUE_INVALID',
    );
  });
  it('rejects a second event instead of selecting from unordered history', () => {
    const two = {
      ...issue,
      timelineItems: { totalCount: 2, nodes: [event, event] },
    };
    expect(() =>
      parseHoldIssueGraphqlResponse({
        data: { repository: { nameWithOwner: repo, issue: two } },
      }),
    ).toThrow(
      '公開保留管理 Issue の最新 ClosedEvent が 1 件に絞られていません',
    );
  });
  it.each([
    undefined,
    { totalCount: 0, nodes: [event] },
    { totalCount: 1, nodes: [] },
    { totalCount: 0, nodes: null },
    { totalCount: -1, nodes: [] },
    { totalCount: 0.5, nodes: [] },
    { totalCount: 1.5, nodes: [event] },
    { totalCount: '1', nodes: [event] },
    { totalCount: 1, nodes: [{ ...event, id: ' A' }] },
    { totalCount: 1, nodes: [{ ...event, id: 'A ' }] },
    { totalCount: 1, nodes: [null] },
    { totalCount: 1, nodes: [{ ...event, id: ' ' }] },
    { totalCount: 1, nodes: [{ ...event, createdAt: 'invalid' }] },
  ])('keeps incomplete history closed to operations (%j)', (timelineItems) => {
    const parsed = parseHoldIssueGraphqlResponse({
      data: {
        repository: { nameWithOwner: repo, issue: { ...issue, timelineItems } },
      },
    });
    expect(evaluateGraphqlHoldIssue(parsed, options).reason).toBe(
      'HOLD_ISSUE_UNAVAILABLE',
    );
  });
});
