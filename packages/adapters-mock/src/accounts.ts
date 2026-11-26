import type { AccountRecord, AccountRepository } from "@agentcontext/ports";
import { IdentityState } from "./identity-state";

function copy(account: AccountRecord): AccountRecord {
  return { user: { ...account.user }, credential: { ...account.credential } };
}

export function validateAccount(account: AccountRecord): void {
  const { user, credential } = account;
  const email = user.email.trim().toLowerCase();
  if (!user.id || !email || user.email !== email || credential.userId !== user.id ||
      !credential.passwordHash || !Number.isSafeInteger(credential.credentialVersion) || credential.credentialVersion < 1) {
    throw new Error("Invalid account");
  }
}

export class InMemoryAccountRepository implements AccountRepository {
  constructor(private readonly state = new IdentityState()) {}

  async create(account: AccountRecord): Promise<boolean> {
    return this.state.write(() => {
    validateAccount(account);
    const { user } = account;
    const email = user.email;
    if (this.state.accounts.has(user.id) || this.state.emails.has(email)) return false;
    this.state.accounts.set(user.id, copy(account));
    this.state.emails.set(email, user.id);
    this.state.accessRevision += 1;
    return true;
    });
  }

  async findById(userId: string): Promise<AccountRecord | null> {
    const account = this.state.accounts.get(userId);
    return account ? copy(account) : null;
  }

  async findByEmail(email: string): Promise<AccountRecord | null> {
    const id = this.state.emails.get(email.trim().toLowerCase());
    return id ? this.findById(id) : null;
  }

  async listUsersByOrganisation(organisationId: string) {
    return [...this.state.accounts.values()].filter((account) => account.user.organisationId === organisationId)
      .map((account) => ({ ...account.user }));
  }
}
