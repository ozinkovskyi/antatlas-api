import { describe, it, expect } from "vitest";
import { AppError, NotFoundError, UnauthorizedError, BadRequestError, ConflictError } from "../errors.js";

describe("AppError", () => {
  it("has correct name, message, statusCode, and code", () => {
    const err = new AppError("something broke", 503, "SERVICE_UNAVAILABLE");
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(AppError);
    expect(err.name).toBe("AppError");
    expect(err.message).toBe("something broke");
    expect(err.statusCode).toBe(503);
    expect(err.code).toBe("SERVICE_UNAVAILABLE");
  });

  it("defaults to statusCode 500 and undefined code", () => {
    const err = new AppError("oops");
    expect(err.statusCode).toBe(500);
    expect(err.code).toBeUndefined();
  });
});

describe("NotFoundError", () => {
  it("has statusCode 404 and code NOT_FOUND", () => {
    const err = new NotFoundError();
    expect(err.statusCode).toBe(404);
    expect(err.code).toBe("NOT_FOUND");
    expect(err.name).toBe("NotFoundError");
    expect(err.message).toBe("Resource not found");
  });

  it("accepts a custom message", () => {
    const err = new NotFoundError("Page not found");
    expect(err.message).toBe("Page not found");
  });

  it("is an instanceof AppError and Error", () => {
    const err = new NotFoundError();
    expect(err).toBeInstanceOf(AppError);
    expect(err).toBeInstanceOf(Error);
  });
});

describe("UnauthorizedError", () => {
  it("has statusCode 401 and code UNAUTHORIZED", () => {
    const err = new UnauthorizedError();
    expect(err.statusCode).toBe(401);
    expect(err.code).toBe("UNAUTHORIZED");
    expect(err.name).toBe("UnauthorizedError");
  });
});

describe("BadRequestError", () => {
  it("has statusCode 400 and code BAD_REQUEST", () => {
    const err = new BadRequestError();
    expect(err.statusCode).toBe(400);
    expect(err.code).toBe("BAD_REQUEST");
  });
});

describe("ConflictError", () => {
  it("has statusCode 409 and code CONFLICT", () => {
    const err = new ConflictError();
    expect(err.statusCode).toBe(409);
    expect(err.code).toBe("CONFLICT");
  });
});
