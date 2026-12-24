export function isObjectDeleteComplete(status: number): boolean {
  return (status >= 200 && status < 300) || status === 404;
}

export function isMissingMultipartUploadError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const value = error as { name?: string; $metadata?: { httpStatusCode?: number } };
  return value.$metadata?.httpStatusCode === 404 || value.name === "NoSuchUpload" || value.name === "NotFound";
}
