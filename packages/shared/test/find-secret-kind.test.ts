import { describe, expect, it } from "vitest";
import { entropy, findSecretKind } from "../src/secret-rules.mjs";

// Every secret-shaped string here is made up, and each one is built from pieces at test time so
// this file never holds a literal token a scanner could read as real. None of them is a real key.
const made = (...parts: string[]) => parts.join("");

// Mixed characters, so the openai-key rule's entropy filter (over 3.5) keeps it.
const varied = "aB3dE5gH7jK9mN1pQ3sT5vX7zC2fG4hJ6kL8";

const anthropicKey = made("sk-ant-", "api03-", varied);
const openaiKey = made("sk-", "proj-", varied);
const repeatedOpenaiShaped = made("sk-", "proj-", "a".repeat(40));

const githubPat = made("github_pat_", "A1b2C3d4E5f6G7h8I9j0K1");
const awsExampleKey = made("AKIA", "EXAMPLE", "123456789");
const awsLookalikeKey = made("AKIA", "ABCDEFGH", "12345678");
const placeholderUrl = made("https://bob:", "changeme", "123@example.com/db");
const madeUpUrl = made("https://bob:", "Zx9Qw2Lp", "@example.com/db");

describe("findSecretKind (BOS-3061)", () => {
  it("names an sk-ant- key as anthropic-key, not openai-key", () => {
    expect(findSecretKind(anthropicKey)).toBe("anthropic-key");
  });

  it("names a varied sk-proj- key as openai-key only while its entropy is over 3.5", () => {
    expect(entropy(openaiKey)).toBeGreaterThan(3.5);
    expect(findSecretKind(openaiKey)).toBe("openai-key");

    expect(entropy(repeatedOpenaiShaped)).toBeLessThanOrEqual(3.5);
    expect(findSecretKind(repeatedOpenaiShaped)).toBeNull();
  });

  it("names a github_pat_ token as github-token", () => {
    expect(findSecretKind(githubPat)).toBe("github-token");
  });

  it("does not treat an obvious placeholder as a secret", () => {
    expect(findSecretKind(awsExampleKey)).toBeNull();
    expect(findSecretKind(placeholderUrl)).toBeNull();

    // Controls: the same shapes with made-up values are secrets, so each null above comes from
    // the rule's placeholder filter rather than from the shape not matching at all.
    expect(findSecretKind(awsLookalikeKey)).toBe("aws-access-key");
    expect(findSecretKind(madeUpUrl)).toBe("url-with-credentials");
  });

  it("gives null for ordinary text", () => {
    expect(findSecretKind("The quick brown fox jumps over the lazy dog.")).toBeNull();
    expect(findSecretKind("Please change your password soon.")).toBeNull();
    expect(findSecretKind("")).toBeNull();
  });

  it("gives the same answer when called twice on the same text", () => {
    const text = [anthropicKey, openaiKey, githubPat, awsExampleKey, placeholderUrl].join(" ");
    const first = findSecretKind(text);
    expect(first).toBe("anthropic-key");
    for (let n = 0; n < 3; n++) expect(findSecretKind(text)).toBe(first);

    // An earlier call on another text must not carry over: every call starts from the first rule.
    expect(findSecretKind(openaiKey)).toBe("openai-key");
    expect(findSecretKind(text)).toBe(first);
  });
});
