import { MongoError, MongoNetworkError, MongoNetworkTimeoutError, MongoOperationTimeoutError, MongoParseError, MongoInvalidArgumentError, MongoServerSelectionError } from "mongodb";

export type Failure = "invalid_input" | "invalid_record" | "unsupported_schema" | "incompatible_index" |
  "not_found" | "conflict" | "duplicate" | "write_conflict" | "transient" | "unknown_outcome" |
  "cleanup_failed" | "timeout" | "network" | "unavailable" | "unsupported_topology" | "migration_failed";

export class PersistenceError extends Error {
  constructor(readonly code: Failure) { super(code); }
}
export function fail(code: Failure): never { throw new PersistenceError(code); }
export function classify(error: unknown): PersistenceError {
  if (error instanceof PersistenceError) return error;
  if (error instanceof MongoError) {
    if (error instanceof MongoParseError || error instanceof MongoInvalidArgumentError) return new PersistenceError("invalid_input");
    if (error.hasErrorLabel("UnknownTransactionCommitResult")) return new PersistenceError("unknown_outcome");
    if (error.code === 112) return new PersistenceError("write_conflict");
    if (error.hasErrorLabel("TransientTransactionError")) return new PersistenceError("transient");
    if (error.code === 11000) return new PersistenceError("duplicate");
    if (error.code === 85 || error.code === 86) return new PersistenceError("incompatible_index");
    if (error.code === 121) return new PersistenceError("invalid_record");
    if (error.code === 50 || error instanceof MongoOperationTimeoutError || error instanceof MongoNetworkTimeoutError) return new PersistenceError("timeout");
    if (error instanceof MongoServerSelectionError) return new PersistenceError("unavailable");
    if (error instanceof MongoNetworkError) return new PersistenceError("network");
  }
  return new PersistenceError("unavailable");
}
export async function safe<T>(operation: () => Promise<T>): Promise<T> {
  try { return await operation(); } catch (error) { throw classify(error); }
}
