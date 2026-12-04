import assert from "node:assert/strict";
import { test } from "node:test";
import {
  GITHUB_NAME,
  InvalidTrigger,
  matchesGithub,
  parseFilter,
  TRIGGER_SOURCES,
  type GithubEvent,
  type GithubFilter,
} from "../../src/triggers/filter.ts";
import { fc } from "./fc.ts";

const name = fc.stringMatching(GITHUB_NAME);
const repository = fc.stringMatching(/^[A-Za-z0-9_.-]{1,20}\/[A-Za-z0-9_.-]{1,20}$/);
const pullRequest = fc.integer({ min: 1, max: 1_000_000 });
const source = fc.constantFrom(...TRIGGER_SOURCES);

const recased = (text: string, flips: boolean[]): string => [...text].map((c, i) => (flips[i % flips.length] ? c.toUpperCase() : c.toLowerCase())).join("");

const rawGithubFilter = fc.record({
  event: name,
  actions: fc.option(fc.array(name, { maxLength: 10 }), { nil: undefined }),
  repository: fc.option(fc.tuple(fc.constantFrom("", " ", "  "), repository, fc.constantFrom("", " ", "  ")).map((p) => p.join("")), { nil: undefined }),
  pullRequest: fc.option(pullRequest, { nil: undefined }),
}, { requiredKeys: ["event"] });

const parsedGithub = rawGithubFilter.map((raw) => {
  const parsed = parseFilter("github", raw);
  assert.equal(parsed.source, "github");
  return parsed.source === "github" ? parsed.filter : assert.fail("not a github filter");
});

const wrongType = (type: string, other: string): string => (other === type ? `${type}_x` : other);

/** An event that meets every condition the filter sets, with unrelated payload fields around it. */
function satisfying(f: GithubFilter, pick: number, flips: boolean[], viaIssue: boolean, noise: unknown): GithubEvent {
  const payload: Record<string, unknown> = { noise };
  if (f.actions.length > 0) payload.action = f.actions[pick % f.actions.length];
  if (f.repository !== null) payload.repository = { full_name: recased(f.repository, flips) };
  if (f.pullRequest !== null) {
    if (viaIssue) payload.issue = { number: f.pullRequest, pull_request: {} };
    else payload.pull_request = { number: f.pullRequest };
  }
  return { type: f.event, payload };
}

const satisfyingEvent = fc.tuple(parsedGithub, fc.nat(), fc.array(fc.boolean(), { minLength: 1, maxLength: 7 }), fc.boolean(), fc.jsonValue());

test("parseFilter gives a filter or throws InvalidTrigger for any input", () => {
  const keys = fc.constantFrom("event", "actions", "repository", "pullRequest", "contains", "other");
  const nearMisses = fc.dictionary(keys, fc.oneof(fc.jsonValue(), name, repository, pullRequest, fc.array(fc.jsonValue()), fc.string()));
  const mixedFields = fc.record(
    {
      event: fc.oneof({ weight: 3, arbitrary: name }, fc.jsonValue()),
      actions: fc.oneof({ weight: 3, arbitrary: fc.array(name, { maxLength: 12 }) }, fc.jsonValue(), fc.array(fc.oneof(name, fc.jsonValue()), { maxLength: 4 })),
      repository: fc.oneof({ weight: 3, arbitrary: repository }, fc.jsonValue(), fc.string()),
      pullRequest: fc.oneof({ weight: 3, arbitrary: pullRequest }, fc.jsonValue(), fc.double()),
      contains: fc.oneof(fc.string({ maxLength: 250 }), fc.jsonValue()),
    },
    { requiredKeys: [] },
  );
  fc.assert(
    fc.property(source, fc.oneof(fc.anything(), fc.jsonValue(), nearMisses, mixedFields), (src, raw) => {
      try {
        const parsed = parseFilter(src, raw);
        assert.equal(parsed.source, src);
        if (parsed.source === "github") {
          const { event, actions, repository: repo, pullRequest: pr } = parsed.filter;
          assert.match(event, GITHUB_NAME);
          assert.ok(actions.length <= 10 && new Set(actions).size === actions.length && actions.every((a) => GITHUB_NAME.test(a)));
          assert.ok(repo === null || /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo));
          assert.ok(pr === null || (Number.isInteger(pr) && pr >= 1));
        } else {
          assert.ok(parsed.filter.contains === null || (parsed.filter.contains.trim() === parsed.filter.contains && parsed.filter.contains !== ""));
        }
      } catch (err) {
        assert.ok(err instanceof InvalidTrigger, `threw ${String(err)}`);
      }
    }),
  );
});

test("a parsed filter parses to itself, as the stored copy is read back", () => {
  fc.assert(
    fc.property(parsedGithub, (filter) => {
      assert.deepEqual(parseFilter("github", filter), { source: "github", filter });
    }),
  );
});

test("a GitHub filter matches an event that meets it", () => {
  fc.assert(
    fc.property(satisfyingEvent, ([filter, pick, flips, viaIssue, noise]) => {
      assert.ok(matchesGithub(filter, satisfying(filter, pick, flips, viaIssue, noise)), JSON.stringify(filter));
    }),
  );
});

test("a GitHub filter rejects an event with a different event type, action, repository or pull request", () => {
  fc.assert(
    fc.property(satisfyingEvent, name, repository, pullRequest, ([filter, pick, flips, viaIssue, noise], other, otherRepository, otherPull) => {
      const ok = satisfying(filter, pick, flips, viaIssue, noise);
      assert.equal(matchesGithub(filter, { ...ok, type: wrongType(filter.event, other) }), false, "event type");

      if (filter.actions.length > 0) {
        const action = filter.actions.includes(other) ? `${other}_x` : other;
        assert.equal(matchesGithub(filter, { ...ok, payload: { ...ok.payload, action } }), false, "action");
        const { action: _, ...withoutAction } = ok.payload;
        assert.equal(matchesGithub(filter, { ...ok, payload: withoutAction }), false, "no action");
      }

      if (filter.repository !== null) {
        const repo = otherRepository.toLowerCase() === filter.repository.toLowerCase() ? `${otherRepository}x` : otherRepository;
        assert.equal(matchesGithub(filter, { ...ok, payload: { ...ok.payload, repository: { full_name: repo } } }), false, "repository");
        const { repository: _, ...withoutRepository } = ok.payload;
        assert.equal(matchesGithub(filter, { ...ok, payload: withoutRepository }), false, "no repository");
      }

      if (filter.pullRequest !== null) {
        const number = otherPull === filter.pullRequest ? otherPull + 1 : otherPull;
        const different = viaIssue ? { ...ok.payload, issue: { number, pull_request: {} } } : { ...ok.payload, pull_request: { number } };
        assert.equal(matchesGithub(filter, { ...ok, payload: different }), false, "pull request number");
        const { issue: _i, pull_request: _p, ...withoutPull } = ok.payload;
        assert.equal(matchesGithub(filter, { ...ok, payload: withoutPull }), false, "no pull request");
        assert.equal(matchesGithub(filter, { ...ok, payload: { ...withoutPull, issue: { number: filter.pullRequest } } }), false, "a plain issue is not a pull request");
      }
    }),
  );
});

test("matchesGithub answers true or false for any payload", () => {
  fc.assert(
    fc.property(parsedGithub, fc.string(), fc.dictionary(fc.string(), fc.jsonValue()), (filter, type, payload) => {
      assert.equal(typeof matchesGithub(filter, { type, payload }), "boolean");
    }),
  );
});
