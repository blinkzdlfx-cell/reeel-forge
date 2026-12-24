import { describe, expect, it } from "vitest";
import { isMissingMultipartUploadError, isObjectDeleteComplete } from "../src/storage-utils.ts";

describe("idempotent object storage cleanup", () => {
  it("treats successful deletes and already-missing objects as complete", () => {
    expect(isObjectDeleteComplete(204)).toBe(true);
    expect(isObjectDeleteComplete(200)).toBe(true);
    expect(isObjectDeleteComplete(404)).toBe(true);
  });

  it("does not hide authorization or server failures", () => {
    expect(isObjectDeleteComplete(403)).toBe(false);
    expect(isObjectDeleteComplete(500)).toBe(false);
  });

  it("treats an already-removed multipart upload as complete", () => {
    expect(isMissingMultipartUploadError({ name: "NoSuchUpload" })).toBe(true);
    expect(isMissingMultipartUploadError({ name: "NotFound" })).toBe(true);
    expect(isMissingMultipartUploadError({ $metadata: { httpStatusCode: 404 } })).toBe(true);
  });

  it("does not hide unrelated multipart failures", () => {
    expect(isMissingMultipartUploadError({ name: "AccessDenied", $metadata: { httpStatusCode: 403 } })).toBe(false);
    expect(isMissingMultipartUploadError(new Error("network failure"))).toBe(false);
  });
});
