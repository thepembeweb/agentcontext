import { beforeEach, expect, it, vi } from "vitest";
import type { MongoInfrastructure } from "@agentcontext/adapters-mongodb";
import { verifyPilotVault } from "./pilot-vault";

const { confirm, pin } = vi.hoisted(() => ({ confirm: vi.fn(), pin: vi.fn() }));
vi.mock("@agentcontext/adapters-mongodb/secrets", async importOriginal => ({
  ...await importOriginal<typeof import("@agentcontext/adapters-mongodb/secrets")>(),
  verifyProviderCompatibility: pin,
  confirmDeployment: vi.fn(),
  vaultAccess: () => ({ confirm })
}));

const key = { arn: "arn:aws:secretsmanager:us-east-1:111122223333:secret:synthetic/key-AbCdEf", version: "a".repeat(32) };
const receipt = { arn: "arn:aws:secretsmanager:us-east-1:111122223333:secret:synthetic/receipt-AbCdEf", version: "b".repeat(32) };
const env = { PILOT_VAULT_KEYS: JSON.stringify([{ id: "kek-v1", ...key }]), PILOT_RECEIPT_KEY: JSON.stringify(receipt),
  SECRET_ACTIVE_KEY_ID: "kek-v1", SECRET_DEPLOYMENT_ID: "synthetic" };
const findOne = vi.fn();
const db = { collection: () => ({ findOne }) } as unknown as MongoInfrastructure["db"];
beforeEach(() => vi.resetAllMocks());

it("reads only pinned references, clears input buffers before confirmation and leaves the database read-only", async () => {
  const kek = Buffer.alloc(32, 1);
  const receiptKey = Buffer.alloc(32, 2);
  const signal = new AbortController().signal;
  const read = vi.fn().mockResolvedValueOnce(kek).mockResolvedValueOnce(receiptKey);
  confirm.mockImplementation(() => {
    expect(kek.equals(Buffer.alloc(32))).toBe(true);
    expect(receiptKey.equals(Buffer.alloc(32))).toBe(true);
  });

  await verifyPilotVault(db, env, read, signal);

  expect(read.mock.calls).toEqual([[key, signal], [receipt, signal]]);
  expect(confirm).toHaveBeenCalledWith(db, true);
  expect(findOne).toHaveBeenCalledWith({ deployment: "synthetic" }, { projection: { _id: 1 }, timeoutMS: 5000 });
});

it("checks provider compatibility before any bootstrap read", async () => {
  const read = vi.fn();
  pin.mockRejectedValueOnce(new Error("provider-mismatch"));
  await expect(verifyPilotVault(db, env, read, new AbortController().signal)).rejects.toThrow("provider-mismatch");
  expect(read).not.toHaveBeenCalled();
});

it("zeroes a partially read keyring when bootstrap is interrupted", async () => {
  const kek = Buffer.alloc(32, 3);
  const controller = new AbortController();
  const read = vi.fn(() => { controller.abort(); return Promise.resolve(kek); });

  await expect(verifyPilotVault(db, env, read, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
  expect(read).toHaveBeenCalledTimes(1);
  expect(kek.equals(Buffer.alloc(32))).toBe(true);
  expect(confirm).not.toHaveBeenCalled();
});

it("rejects receipt and KEK reuse and zeroes both buffers", async () => {
  const kek = Buffer.alloc(32, 4);
  const receiptKey = Buffer.alloc(32, 4);
  const read = vi.fn().mockResolvedValueOnce(kek).mockResolvedValueOnce(receiptKey);
  await expect(verifyPilotVault(db, env, read, new AbortController().signal)).rejects.toThrow();
  expect(kek.equals(Buffer.alloc(32))).toBe(true);
  expect(receiptKey.equals(Buffer.alloc(32))).toBe(true);
  expect(confirm).not.toHaveBeenCalled();
});
