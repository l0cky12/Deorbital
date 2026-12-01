import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { robotsAllows } from "../src/tools/robots.ts";

const allows = (txt: string, target: string, agent = "deorbital") => robotsAllows(txt, agent, target);

describe("robots.txt rules", () => {
  it("allows everything when the file has no rules for us", () => {
    assert.equal(allows("", "/anything"), true);
    assert.equal(allows("User-agent: otherbot\nDisallow: /", "/anything"), true);
  });

  it("blocks a disallowed prefix and nothing else", () => {
    const txt = "User-agent: *\nDisallow: /private";
    assert.equal(allows(txt, "/private"), false);
    assert.equal(allows(txt, "/private/deep?x=1"), false);
    assert.equal(allows(txt, "/public"), true);
  });

  it("treats an empty Disallow as allow-all", () => {
    assert.equal(allows("User-agent: *\nDisallow:", "/x"), true);
  });

  it("lets the longest matching rule win, and Allow win a tie", () => {
    const txt = "User-agent: *\nDisallow: /docs\nAllow: /docs/public";
    assert.equal(allows(txt, "/docs/secret"), false);
    assert.equal(allows(txt, "/docs/public/a"), true);
    assert.equal(allows("User-agent: *\nDisallow: /a\nAllow: /a", "/a"), true);
  });

  it("supports * wildcards and a $ end anchor", () => {
    const txt = "User-agent: *\nDisallow: /*.pdf$\nDisallow: /tmp/*/cache";
    assert.equal(allows(txt, "/files/report.pdf"), false);
    assert.equal(allows(txt, "/files/report.pdf?download=1"), true);
    assert.equal(allows(txt, "/tmp/a/cache"), false);
    assert.equal(allows(txt, "/tmp/a/b/cache/x"), false);
    assert.equal(allows(txt, "/tmp/cache"), true);
  });

  it("prefers the group that names us over the * group", () => {
    const txt = "User-agent: *\nDisallow: /\n\nUser-agent: Deorbital\nAllow: /\nDisallow: /admin";
    assert.equal(allows(txt, "/page", "deorbital"), true);
    assert.equal(allows(txt, "/admin", "deorbital"), false);
    assert.equal(allows(txt, "/page", "someone-else"), false);
  });

  it("matches the product token exactly, not as a substring", () => {
    assert.equal(allows("User-agent: or\nDisallow: /", "/x"), true);
    assert.equal(allows("User-agent: deorbital-web\nDisallow: /", "/x"), true);
  });

  it("shares one rule list across stacked user-agent lines", () => {
    const txt = "User-agent: a\nUser-agent: deorbital\nDisallow: /x";
    assert.equal(allows(txt, "/x"), false);
  });

  it("ignores comments, blank lines, unknown fields and rules before any user-agent", () => {
    const txt = "Disallow: /early\n# note\nSitemap: https://x/s.xml\nUser-agent: * # everyone\nDisallow: /x # no\nCrawl-delay: 5";
    assert.equal(allows(txt, "/early"), true);
    assert.equal(allows(txt, "/x"), false);
  });

  it("answers fast to a hostile file full of wildcards", () => {
    const txt = `User-agent: *\nDisallow: /${"*a".repeat(5_000)}b`;
    const t0 = performance.now();
    assert.equal(allows(txt, `/${"a".repeat(2_000)}`), true);
    assert.ok(performance.now() - t0 < 1_000);
  });
});
