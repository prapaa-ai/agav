import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';
// @ts-expect-error scripts are executed by Node, not part of the application build
import { validateReview, needsReview, monitorAdvisories, liveAcknowledgedAdvisories } from '../../scripts/runtime-monitor.mjs';
const policy = JSON.parse(readFileSync('security/runtime-review.json', 'utf8'));
const now = Date.parse(policy.reviewedAt);
const versions = { bun: '1.5.0', lsquic: '4.11.2', 'ls-qpack': '2.7.0', 'lol-html': '2.7.2', sqlite: '3.54.1', 'whisper.cpp': '1.7.6', miniaudio: '0.11.22' };
const advisory = { ghsa_id: 'GHSA-fg6p-g89q-65wr', severity: 'high', vulnerabilities: [{ patched_versions: '4.11.2' }] };
// A HIGH advisory that is NOT acknowledged in the policy, for asserting the
// unsuppressed fail-closed path.
const unackedAdvisory = { ghsa_id: 'GHSA-aaaa-bbbb-cccc', severity: 'high', vulnerabilities: [{ patched_versions: '4.11.2' }] };
const acknowledged = {
  component: 'lsquic',
  ghsa: 'GHSA-fg6p-g89q-65wr',
  reason: 'Fixture acknowledgment for testing scoped, time-bound advisory handling.',
  expires: '2027-01-23T00:00:00Z',
};
const acknowledgedPolicy = { ...policy, acknowledgedAdvisories: [acknowledged] };
describe('runtime monitoring', () => {
  it('expires at the review deadline, rejects future and malformed dates and missing sources', () => {
    expect(validateReview(policy, now)).toEqual(policy);
    expect(() => validateReview(policy, now + 30 * 86400000)).toThrow(/expired/);
    expect(() => validateReview(policy, now - 1)).toThrow(/future/);
    expect(() => validateReview({ ...policy, reviewedAt: '2026-02-30T00:00:00Z' }, now)).toThrow();
    expect(() => validateReview({ ...policy, maxAgeDays: 365 }, now)).toThrow();
    expect(() => validateReview({ ...policy, sources: { bun: 'oven-sh/bun' } }, now)).toThrow();
  });
  it('detects the actual vulnerable lsquic version and accepts an explicit fixed version', () => {
    expect(needsReview(advisory, '4.10.2')).toBe(true);
    expect(needsReview(advisory, '4.11.2')).toBe(false);
    expect(needsReview({ ...advisory, vulnerabilities: [] }, '4.11.2')).toBe(true);
    expect(needsReview({ ...advisory, vulnerabilities: [{ patched_versions: 'unknown' }] }, '4.11.2')).toBe(true);
    expect(needsReview({ ...advisory, withdrawn_at: '2026-10-25' }, '4.10.2')).toBe(false);
    expect(() => needsReview({}, '4.10.2')).toThrow();
  });
  it('queries every source and propagates auth, timeouts, and no redirects', async () => {
    const fetcher = vi.fn().mockResolvedValue({ ok: true, json: async () => [] });
    await expect(monitorAdvisories(versions, policy, fetcher, 'fixture')).resolves.toContain('not exhaustive');
    // One advisory-feed request per recorded source (now 7: Bun + 4 vendored native
    // libs + the two native voice components).
    expect(fetcher).toHaveBeenCalledTimes(7);
    expect(fetcher.mock.calls[0][1]).toMatchObject({ redirect: 'error', headers: { Authorization: 'Bearer fixture' } });
  });
  it.each([403, 429, 500])('fails closed on HTTP %i', async status => {
    await expect(monitorAdvisories(versions, policy, async () => ({ ok: false, status }))).rejects.toThrow(`HTTP ${status}`);
  });
  it('fails on malformed responses and unresolved findings', async () => {
    await expect(monitorAdvisories(versions, policy, async () => ({ ok: true, json: async () => ({}) }))).rejects.toThrow(/Invalid/);
    await expect(monitorAdvisories({ ...versions, 'lsquic': '4.10.2' }, policy, async (url: string) => ({ ok: true, json: async () => url.includes('lsquic') ? [unackedAdvisory] : [] }))).rejects.toThrow(unackedAdvisory.ghsa_id);
  });
  it('follows pagination and fails if the bounded scan cannot finish', async () => {
    const withdrawn = { ...advisory, withdrawn_at: '2026-10-25' };
    const fetcher = vi.fn(async (url: string) => ({ ok: true, json: async () => url.includes('page=2') ? [] : Array(100).fill(withdrawn) }));
    await monitorAdvisories(versions, policy, fetcher);
    // Two pages fetched per source (full page 1, empty page 2) across all 7 sources.
    expect(fetcher).toHaveBeenCalledTimes(14);
    await expect(monitorAdvisories(versions, policy, async () => ({ ok: true, json: async () => Array(100).fill(withdrawn) }))).rejects.toThrow(/pagination/);
  });
  it('suppresses an acknowledged advisory until it expires, scoped per component', () => {
    // A live acknowledgment suppresses that exact (component, advisory) pair;
    // it does not mask the same id on a different component or another advisory.
    const acks = liveAcknowledgedAdvisories(acknowledgedPolicy, now);
    expect(acks.has('lsquic:GHSA-fg6p-g89q-65wr')).toBe(true);
    expect(needsReview(advisory, '4.10.2', acks, 'lsquic')).toBe(false);
    expect(needsReview(advisory, '4.10.2', acks, 'bun')).toBe(true);
    expect(needsReview(unackedAdvisory, '4.10.2', acks, 'lsquic')).toBe(true);
  });
  it('ignores an expired acknowledgment and fails closed again', async () => {
    const expires = acknowledged.expires;
    const afterExpiry = Date.parse(expires) + 1;
    // Past expiry the ack is gone, so the acknowledged advisory re-blocks.
    expect(liveAcknowledgedAdvisories(acknowledgedPolicy, afterExpiry).size).toBe(0);
    expect(needsReview(advisory, '4.10.2', liveAcknowledgedAdvisories(acknowledgedPolicy, afterExpiry), 'lsquic')).toBe(true);
    await expect(monitorAdvisories({ ...versions, 'lsquic': '4.10.2' }, acknowledgedPolicy,
      async (url: string) => ({ ok: true, json: async () => url.includes('lsquic') ? [advisory] : [] }),
      undefined, afterExpiry)).rejects.toThrow(advisory.ghsa_id);
  });
  it('live monitoring honours the acknowledgment within its window', async () => {
    // The acknowledged lsquic advisory does not fail the run before expiry.
    await expect(monitorAdvisories(versions, acknowledgedPolicy,
      async (url: string) => ({ ok: true, json: async () => url.includes('lsquic') ? [advisory] : [] }),
      undefined, now)).resolves.toContain('not exhaustive');
  });
  it('rejects a malformed or over-long-lived acknowledgment', () => {
    const base = acknowledged;
    // Missing/short reason, bad ghsa, unknown component, non-UTC date, and an
    // expiry at/ before the review date are all invalid (fail closed).
    expect(() => validateReview({ ...policy, acknowledgedAdvisories: [{ ...base, ghsa: 'not-a-ghsa' }] }, now)).toThrow();
    expect(() => validateReview({ ...policy, acknowledgedAdvisories: [{ ...base, component: 'openssl' }] }, now)).toThrow();
    expect(() => validateReview({ ...policy, acknowledgedAdvisories: [{ ...base, reason: 'short' }] }, now)).toThrow();
    expect(() => validateReview({ ...policy, acknowledgedAdvisories: [{ ...base, expires: '2027-01-23' }] }, now)).toThrow();
    expect(() => validateReview({ ...policy, acknowledgedAdvisories: [{ ...base, expires: policy.reviewedAt }] }, now)).toThrow(/after the review date/);
    expect(() => validateReview({ ...policy, acknowledgedAdvisories: 'nope' }, now)).toThrow();
  });
  it('gates releases on live monitoring and runs scheduled monitoring on both branches', () => {
    const release = parse(readFileSync('.github/workflows/release.yml', 'utf8'));
    expect(release.jobs['dependency-audit'].steps.some((s: any) => s.run === 'node scripts/check-runtime-security.mjs --live')).toBe(true);
    const workflow = parse(readFileSync('.github/workflows/security-monitor.yml', 'utf8'));
    expect(workflow.on.schedule).toHaveLength(1);
    expect(workflow.jobs.monitor.strategy.matrix.branch).toEqual(['main', 'beta']);
    expect(workflow.jobs.monitor.strategy['fail-fast']).toBe(false);
    expect(workflow.jobs.monitor.steps.some((s: any) => s['continue-on-error'])).toBe(false);
  });
});
