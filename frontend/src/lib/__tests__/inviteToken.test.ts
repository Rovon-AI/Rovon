import { describe, expect, it } from "vitest";
import {
  buildInviteUrl,
  copyTextToClipboard,
  extractInviteTokenFromHash,
  isInviteTokenWellFormed,
} from "@/lib/inviteToken";
import { sanitizeNextPath } from "@/lib/sessionTeamStorage";

describe("inviteToken", () => {
  const validToken = "a".repeat(43);

  it("validates token length and url-safe base64 alphabet", () => {
    expect(isInviteTokenWellFormed(validToken)).toBe(true);
    expect(isInviteTokenWellFormed("Abc_0123-xyz".repeat(4))).toBe(true);
    expect(isInviteTokenWellFormed("too-short")).toBe(false);
    expect(isInviteTokenWellFormed("a".repeat(129))).toBe(false);
    expect(isInviteTokenWellFormed("bad token with spaces " + "a".repeat(25))).toBe(false);
    expect(isInviteTokenWellFormed("bad/slash/" + "a".repeat(35))).toBe(false);
  });

  it("extracts valid tokens from URL fragments and rejects malformed hashes", () => {
    expect(extractInviteTokenFromHash(`#${validToken}`)).toBe(validToken);
    expect(extractInviteTokenFromHash(validToken)).toBe(validToken);
    expect(extractInviteTokenFromHash("#short")).toBeNull();
    expect(extractInviteTokenFromHash("")).toBeNull();
  });

  it("builds invite URLs preferring validated backend url and falling back safely to origin", () => {
    expect(
      buildInviteUrl(`/invites#${validToken}`, `https://app.example/invites#${validToken}`),
    ).toBe(`https://app.example/invites#${validToken}`);
    expect(
      buildInviteUrl(`/invites#${validToken}`, "javascript:alert(1)", "https://local.example"),
    ).toBe(`https://local.example/invites#${validToken}`);
    expect(buildInviteUrl(`/invites#${validToken}`, null, "https://local.example")).toBe(
      `https://local.example/invites#${validToken}`,
    );
  });

  it("allows /invites return path while blocking open redirects", () => {
    expect(sanitizeNextPath("/invites")).toBe("/invites");
    expect(sanitizeNextPath("//evil.example")).toBe("/home");
    expect(sanitizeNextPath("/\\evil.example")).toBe("/home");
    expect(sanitizeNextPath("https://evil.example")).toBe("/home");
    expect(sanitizeNextPath("/login")).toBe("/home");
  });

  it("handles copyTextToClipboard safely without throwing in non-browser contexts", async () => {
    expect(await copyTextToClipboard("")).toBe(false);
    expect(await copyTextToClipboard("https://example.com/invites#abc")).toBe(false);
  });
});
