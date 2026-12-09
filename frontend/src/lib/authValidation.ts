import { formatMessage, getMessages, type Locale } from "@/lib/i18n";

export const PASSWORD_MIN_LENGTH = 5;
export const PASSWORD_MAX_LENGTH = 20;
export const USERNAME_MIN_LENGTH = 3;
export const USERNAME_MAX_LENGTH = 32;
export const DISPLAY_NAME_MAX_LENGTH = 64;

export const PASSWORD_REGEX = /^[A-Za-z0-9]{5,20}$/;
export const ALPHANUMERIC_ONLY_REGEX = /^[A-Za-z0-9]*$/;
export const USERNAME_REGEX = /^[A-Za-z0-9]{3,32}$/;

export type PasswordErrorCode =
  | "password_required"
  | "password_forbidden_chars"
  | "password_invalid_length";

export type UsernameErrorCode =
  | "username_required"
  | "username_forbidden_chars"
  | "username_invalid_length";

export interface PasswordValidationResult {
  valid: boolean;
  hasForbiddenChars: boolean;
  validLength: boolean;
  length: number;
  errorCode: PasswordErrorCode | null;
}

export interface UsernameValidationResult {
  valid: boolean;
  hasForbiddenChars: boolean;
  validLength: boolean;
  length: number;
  errorCode: UsernameErrorCode | null;
}

export function validatePassword(
  value: string,
  minLength: number = PASSWORD_MIN_LENGTH,
  maxLength: number = PASSWORD_MAX_LENGTH,
): PasswordValidationResult {
  const hasForbiddenChars = !ALPHANUMERIC_ONLY_REGEX.test(value);
  const validLength = value.length >= minLength && value.length <= maxLength;

  if (value.length === 0) {
    return {
      valid: false,
      hasForbiddenChars: false,
      validLength: false,
      length: 0,
      errorCode: "password_required",
    };
  }

  if (hasForbiddenChars) {
    return {
      valid: false,
      hasForbiddenChars: true,
      validLength,
      length: value.length,
      errorCode: "password_forbidden_chars",
    };
  }

  if (!validLength) {
    return {
      valid: false,
      hasForbiddenChars: false,
      validLength: false,
      length: value.length,
      errorCode: "password_invalid_length",
    };
  }

  return {
    valid: true,
    hasForbiddenChars: false,
    validLength: true,
    length: value.length,
    errorCode: null,
  };
}

export function validateUsername(
  value: string,
  minLength: number = USERNAME_MIN_LENGTH,
  maxLength: number = USERNAME_MAX_LENGTH,
): UsernameValidationResult {
  const hasForbiddenChars = !ALPHANUMERIC_ONLY_REGEX.test(value);
  const validLength = value.length >= minLength && value.length <= maxLength;

  if (value.length === 0) {
    return {
      valid: false,
      hasForbiddenChars: false,
      validLength: false,
      length: 0,
      errorCode: "username_required",
    };
  }

  if (hasForbiddenChars) {
    return {
      valid: false,
      hasForbiddenChars: true,
      validLength,
      length: value.length,
      errorCode: "username_forbidden_chars",
    };
  }

  if (!validLength) {
    return {
      valid: false,
      hasForbiddenChars: false,
      validLength: false,
      length: value.length,
      errorCode: "username_invalid_length",
    };
  }

  return {
    valid: true,
    hasForbiddenChars: false,
    validLength: true,
    length: value.length,
    errorCode: null,
  };
}

export function getPasswordValidationMessage(
  result: PasswordValidationResult,
  locale: Locale,
  bounds: { min?: number; max?: number } = {},
): string | null {
  if (!result.errorCode) {
    return null;
  }
  const min = bounds.min ?? PASSWORD_MIN_LENGTH;
  const max = bounds.max ?? PASSWORD_MAX_LENGTH;
  const v = getMessages(locale).validation;

  switch (result.errorCode) {
    case "password_required":
      return formatMessage(v.passwordRequired, { min, max });
    case "password_forbidden_chars":
      return v.passwordForbiddenChars;
    case "password_invalid_length":
      return formatMessage(v.passwordInvalidLength, {
        min,
        max,
        length: result.length,
      });
  }
}

export function getUsernameValidationMessage(
  result: UsernameValidationResult,
  locale: Locale,
  bounds: { min?: number; max?: number } = {},
): string | null {
  if (!result.errorCode) {
    return null;
  }
  const min = bounds.min ?? USERNAME_MIN_LENGTH;
  const max = bounds.max ?? USERNAME_MAX_LENGTH;
  const v = getMessages(locale).validation;

  switch (result.errorCode) {
    case "username_required":
      return formatMessage(v.usernameRequired, { min, max });
    case "username_forbidden_chars":
      return v.usernameForbiddenChars;
    case "username_invalid_length":
      return formatMessage(v.usernameInvalidLength, {
        min,
        max,
        length: result.length,
      });
  }
}
