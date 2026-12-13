import { describe, expect, it } from "vitest";
import {
  getPasswordValidationMessage,
  getUsernameValidationMessage,
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  USERNAME_MAX_LENGTH,
  USERNAME_MIN_LENGTH,
  validatePassword,
  validateUsername,
} from "@/lib/authValidation";

describe("authValidation", () => {
  it("validates password presence, ASCII alphanumeric charset, and bounds", () => {
    expect(validatePassword("").errorCode).toBe("password_required");
    expect(validatePassword("abc!12").errorCode).toBe("password_forbidden_chars");
    expect(validatePassword("abc 12").errorCode).toBe("password_forbidden_chars");
    expect(validatePassword("ａｂｃ１２").errorCode).toBe("password_forbidden_chars");
    expect(validatePassword("ab12").errorCode).toBe("password_invalid_length");
    expect(validatePassword("a".repeat(PASSWORD_MAX_LENGTH + 1)).errorCode).toBe(
      "password_invalid_length",
    );

    const minValid = validatePassword("a".repeat(PASSWORD_MIN_LENGTH));
    expect(minValid).toMatchObject({ valid: true, errorCode: null, length: PASSWORD_MIN_LENGTH });

    const maxValid = validatePassword("Z".repeat(PASSWORD_MAX_LENGTH));
    expect(maxValid).toMatchObject({ valid: true, errorCode: null, length: PASSWORD_MAX_LENGTH });
  });

  it("validates username presence, ASCII alphanumeric charset, and bounds", () => {
    expect(validateUsername("").errorCode).toBe("username_required");
    expect(validateUsername("alice_01").errorCode).toBe("username_forbidden_chars");
    expect(validateUsername("ab").errorCode).toBe("username_invalid_length");
    expect(validateUsername("u".repeat(USERNAME_MAX_LENGTH + 1)).errorCode).toBe(
      "username_invalid_length",
    );

    const minValid = validateUsername("a".repeat(USERNAME_MIN_LENGTH));
    expect(minValid).toMatchObject({ valid: true, errorCode: null, length: USERNAME_MIN_LENGTH });

    const maxValid = validateUsername("U".repeat(USERNAME_MAX_LENGTH));
    expect(maxValid).toMatchObject({ valid: true, errorCode: null, length: USERNAME_MAX_LENGTH });
  });

  it("formats localized error messages for ja and en and returns null when valid", () => {
    const validPw = validatePassword("Pass123");
    expect(getPasswordValidationMessage(validPw, "en")).toBeNull();
    expect(getPasswordValidationMessage(validPw, "ja")).toBeNull();

    const shortPw = validatePassword("abc");
    const enPwMsg = getPasswordValidationMessage(shortPw, "en");
    const jaPwMsg = getPasswordValidationMessage(shortPw, "ja");
    expect(enPwMsg).toContain("5");
    expect(enPwMsg).toContain("3");
    expect(jaPwMsg).toContain("3");

    const invalidUser = validateUsername("bad-user");
    expect(getUsernameValidationMessage(invalidUser, "en")).toBeTruthy();
    expect(getUsernameValidationMessage(invalidUser, "ja")).toBeTruthy();
    expect(getUsernameValidationMessage(validateUsername("alice01"), "en")).toBeNull();
  });
});
