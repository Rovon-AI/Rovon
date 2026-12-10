import { describe, expect, it } from "vitest";
import { sanitizeNextPath } from "@/components/AppSessionProvider";

describe("sanitizeNextPath", () => {
  it("allows safe internal paths with query strings", () => {
    expect(sanitizeNextPath("/datasets")).toBe("/datasets");
    expect(sanitizeNextPath("  /datasets/ds-123?tab=edit  ")).toBe("/datasets/ds-123?tab=edit");
    expect(sanitizeNextPath("/teams/team-1")).toBe("/teams/team-1");
    expect(sanitizeNextPath("/settings?section=playback")).toBe("/settings?section=playback");
  });

  it("falls back to /home for missing, empty, or login-loop values", () => {
    expect(sanitizeNextPath(null)).toBe("/home");
    expect(sanitizeNextPath(undefined)).toBe("/home");
    expect(sanitizeNextPath("")).toBe("/home");
    expect(sanitizeNextPath("   ")).toBe("/home");
    expect(sanitizeNextPath("/login")).toBe("/home");
    expect(sanitizeNextPath("/login?next=%2Fdatasets")).toBe("/home");
  });

  it("blocks open-redirect payloads targeting external hosts or schemes", () => {
    expect(sanitizeNextPath("https://evil.example/phish")).toBe("/home");
    expect(sanitizeNextPath("http://evil.example")).toBe("/home");
    expect(sanitizeNextPath("//evil.example/path")).toBe("/home");
    expect(sanitizeNextPath("/\\evil.example/path")).toBe("/home");
    expect(sanitizeNextPath("javascript:alert(1)")).toBe("/home");
    expect(sanitizeNextPath("datasets")).toBe("/home");
  });
});
