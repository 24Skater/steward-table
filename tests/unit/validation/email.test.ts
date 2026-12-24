import { isEmail } from "@/lib/validation/email";
import { describe, expect, it } from "vitest";

describe("an address a guest can be written to", () => {
  it.each([
    "r&d@example.org",
    "o'brien@example.org",
    "pat.@example.org",
    ".pat@example.org",
    "pat@example.xn--p1ai",
    "pat+pew@mail.example.co.uk",
  ])("accepts %s", (address) => expect(isEmail(address)).toBe(true));

  it.each([
    "Pat <pat@example.org>",
    "a@example.org,b@example.org",
    "a@example.org;b@example.org",
    "pat@localhost",
    "pat@-example.org",
    "pat@example..org",
    "pat@example.org\r\nBcc: x@example.org",
    "pat @example.org",
    "",
  ])("refuses %j", (address) => expect(isEmail(address)).toBe(false));
});
