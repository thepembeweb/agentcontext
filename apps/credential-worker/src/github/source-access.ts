import { evaluateScopedPermission } from "@agentcontext/application";
import { IamState,KnowledgeRequest,PersistenceError,fingerprint,gitHubWorkspaceContentRevision,sealGitHubSource,type MongoCredentialLifecycle,type MongoInfrastructure } from "@agentcontext/adapters-mongodb";
import { githubId,type GitHubConnection } from "@agentcontext/contracts/github-setup";
import { githubPath,githubReadRef,githubRepositoryInventory,githubSnapshotLimits,githubSourceBatch,
  type GitHubReadResult } from "@agentcontext/contracts/github-reads";
import { githubInventoryRequest,githubSnapshotRequest } from "./workload-requests";
export { githubSourceRequest,githubInventoryRequest,githubSnapshotRequest } from "./workload-requests";
import { inspectJson,sha256 } from "@agentcontext/domain";
import type { Clock,IdGenerator } from "@agentcontext/ports";
import { z } from "zod";
import { credentialActor,credentialReadActor,type credentialSessionProof } from "../session";
import { githubOperationBudget,type GitHubCredentialAction,type GitHubOperationControl } from "./action";
import type { GitHubRepositoryReads } from "./reads";
import { GitHubFailure } from "./transport";

const sourceAcquisition = githubSnapshotRequest.partial({ sourceRevision: true });
const codeFile = /(?:^|\/)(?:readme|license)(?:\.[^./]+)?$|\.(?:md|mdx|rst|txt|adoc|ts|tsx|js|jsx|py|java|go|rs|cs|c|h|sql|json|yaml|yml|toml|html|css)$/iu;
const sensitive = /(?:^|\/)(?:\.env(?:\.[^/]*)?|\.git|\.npmrc|\.netrc|id_(?:rsa|dsa|ecdsa|ed25519)|node_modules|dist|build)(?:\/|$)|\.(?:pem|key|p12|pfx)$/iu;
const deny = (): never => { throw new GitHubFailure("authority-denied"); };

export function githubSourceAccess(runtime: MongoInfrastructure,clock: Clock,ids: IdGenerator,organisationId: string,connection: GitHubConnection,
  configurationPin: string,lifecycle: MongoCredentialLifecycle,action: GitHubCredentialAction,reads: GitHubRepositoryReads,
  signer: { verificationKey: string; sign(value: Uint8Array): string }, allowedRepository: (id: number) => boolean = () => true,
  assertDeployment?: () => void) {
  async function admitSnapshot(proof: z.input<typeof credentialSessionProof>,input: unknown,control: GitHubOperationControl) {
    const parsed = sourceAcquisition.safeParse(input);
    if (!parsed.success) return deny();
    const { workspaceId,sourceId,connectorId,sourceRevision } = parsed.data,budget = githubOperationBudget(clock,control);
    const actor = await budget.run(() => credentialActor(runtime,clock,organisationId,workspaceId,proof));
    const admitted = await budget.run(() => runtime.transaction("github-source-admission",async tx => {
      const state = new IamState(tx,organisationId),now = clock.now();
      const workspace = await state.workspace(workspaceId),organisation = await state.organisation();
      const account = await state.account({ id: actor.principalId });
      const session = await state.session({ id: actor.sessionId,userId: actor.principalId },now);
      const membership = await state.one("iam_memberships",{ workspaceId,userId: actor.principalId,status: "active" });
      const mode = await state.one("workspace_modes",{ workspaceId,status: "active" });
      const row = await state.one("source_bindings",{ workspaceId,id: sourceId });
      const saved = row && await state.one("source_binding_versions",{ workspaceId,id: sourceId,revision: row.revision });
      if (!saved || fingerprint(saved.value) !== fingerprint(row?.value) || !workspace || workspace.type !== "knowledge" || workspace.status !== "active" || !organisation || !account || !session ||
        session.credentialVersion !== account.credential.credentialVersion || !membership || !mode || row?.value.type !== "git" ||
        row.value.connectorId !== connectorId || (sourceRevision !== undefined && row.revision !== sourceRevision)) {
        throw new PersistenceError("not_found");
      }
      const repositoryId = githubId.safeParse(Number(row.value.configuration.repository));
      if (!repositoryId.success || String(repositoryId.data) !== row.value.configuration.repository || !allowedRepository(repositoryId.data)) return deny();
      const grants = (await state.bounded("iam_grants",{ workspaceId },256)).map(r => r.value);
      let validUntil = Date.parse(session.expiresAt);
      for (const permission of ["knowledge:read","knowledge:update"] as const) {
        const result = evaluateScopedPermission({ workspace,organisation,user: account.user,membership,grants,now,action: permission,
          resource: { type: "knowledge-source",id: sourceId,workspaceId } });
        if (!result.decision.allowed) return deny();
        validUntil = Math.min(validUntil,result.validUntil ?? Infinity);
      }
      const request = new KnowledgeRequest(runtime,actor,clock,await state.revision(),mode.authorityRevision,mode.dependencyRevision,
        validUntil,await gitHubWorkspaceContentRevision(tx,actor));
      return { request,row,repositoryId: repositoryId.data,configuration: row.value.configuration };
    },"snapshot",{ signal: budget.signal,remainingMS: budget.remainingMS })).catch((error:unknown) => {
      if (error instanceof PersistenceError && error.code === "not_found") return deny();
      throw error;
    });
    return { admitted,budget,actor,sourceId,connectorId };
  }
  return {
    verificationKey: signer.verificationKey,
    async inventory(proof: { sessionToken: string },input: unknown,control: GitHubOperationControl) {
      const parsed = githubInventoryRequest.safeParse(input);
      if (!parsed.success) return deny();
      const { workspaceId,connectorId } = parsed.data,budget = githubOperationBudget(clock,control);
      const actor = await budget.run(() => credentialReadActor(runtime,clock,organisationId,workspaceId,proof));
      return budget.run(() => runtime.transaction("github-read-inventory",async tx => {
        const state = new IamState(tx,organisationId);
        const mode = await state.one("workspace_modes",{ workspaceId,status: "active" });
        const connector = mode && await state.one("connector_activations",{ workspaceId,id: connectorId,mode: mode.mode,status: "active" });
        if (!mode || !connector?.githubEnrollment) return deny();
        const ids = connector.resources.filter(r => r.member.provider === "github" && r.member.kind === "repository" &&
          r.member.region === null && r.capabilities.includes("read")).map(r => githubId.parse(Number(r.member.providerResourceId)));
        if (ids.length > 64) return deny();
        const repositories: number[] = [];
        let selected: Awaited<ReturnType<MongoCredentialLifecycle["activeGitHub"]>> | undefined,validUntil = Infinity;
        for (const id of [...new Set(ids)].filter(allowedRepository).sort((a,b) => a-b)) {
          const active = await lifecycle.activeGitHub(actor,connectorId,id,configurationPin,tx).catch((error: unknown) => {
            if (error instanceof PersistenceError && error.code === "not_found") return null;
            throw error;
          });
          if (!active) continue;
          repositories.push(id);
          selected = active;
          validUntil = Math.min(validUntil,active.validUntil);
        }
        if (!selected) return deny();
        return githubRepositoryInventory.parse({ kind: "canonical-local",providerObserved: false,connectorId,originId: connector.originId,
          mode: mode.mode,credentialRevision: selected.revision,validUntil,repositories,ownerId: selected.credential.ownerId,
          createdBy: selected.createdBy,issuedAt: new Date(selected.credential.issuedAt).toISOString() });
      },"snapshot",{ signal: budget.signal,remainingMS: budget.remainingMS }));
    },

    async inspectSnapshot(proof:z.input<typeof credentialSessionProof>,input:unknown,control:GitHubOperationControl) {
      await admitSnapshot(proof,input,control);
    },

    async snapshot(proof: z.input<typeof credentialSessionProof>,input: unknown,control: GitHubOperationControl) {
      const { admitted,budget,actor,sourceId,connectorId } = await admitSnapshot(proof,input,control);
      const { request,row,repositoryId,configuration } = admitted;
      const rootPath = githubPath.safeParse(configuration.directory.startsWith("/")
        ? configuration.directory : configuration.directory.replace(/\/$/u,""));
      const requestedRef = githubReadRef.safeParse(configuration.branch);
      if (!rootPath.success || !requestedRef.success) throw new GitHubFailure("invalid-configuration");
      const root = rootPath.data,ref = requestedRef.data;
      const inRoot = (path: string) => !root || path === root || path.startsWith(root+"/");
      const allowed = (path: string) => inRoot(path) && !sensitive.test(path) && codeFile.test(path) &&
        (!configuration.extensions.length || configuration.extensions.some(extension => path.endsWith(extension)));
      if (configuration.filePaths.some(path => !path || !githubPath.safeParse(path).success || !inRoot(path))) {
        throw new GitHubFailure("invalid-configuration");
      }
      let selected: Awaited<ReturnType<MongoCredentialLifecycle["activeGitHub"]>> | undefined;
      const transactionBudget = { signal: budget.signal,remainingMS: budget.remainingMS };
      const authority = { current: () => budget.run(() => request.retrievalTransaction("github-source-continuation",async rows => {
        const current = await rows.one("source_bindings",{ id: sourceId,revision: row.revision });
        if (!current || fingerprint(current.value) !== fingerprint(row.value)) return deny();
        selected = await lifecycle.activeGitHub(actor,connectorId,repositoryId,configurationPin,rows.tx);
        return { ...selected,authorityPin: fingerprint([selected,sourceId,row.revision]),validUntil: Math.min(request.deadline,selected.validUntil) };
      },transactionBudget)) };
      const batch = await action.run(authority,actor,connectorId,repositoryId,true,budget,
        async (material,fence,acquire) => {
          const snapshot = await reads.read("github.repository.ref.resolve",{ repositoryId,ref },connection,material,fence,acquire);
          const pinned = { repositoryId,ref: snapshot.commitSha };
          const match = (item: { ownerId: number; fullName: string; commitSha: string }) => {
            if (item.ownerId !== snapshot.ownerId || item.fullName !== snapshot.fullName || item.commitSha !== snapshot.commitSha) return deny();
          };
          const files = [...new Set(configuration.filePaths.filter(allowed))].sort();
          const directories = configuration.filePaths.length ? [] : [root];
          let visited = 0,incomplete = false;
          while (directories.length && visited < githubSnapshotLimits.directories && files.length <= githubSnapshotLimits.files) {
            const path = directories.shift()!;
            visited++;
            const directory = await reads.read("github.repository.directory.list",{ ...pinned,path },connection,material,fence,acquire);
            match(directory);
            incomplete ||= !directory.complete;
            for (const entry of directory.entries) {
              if (!inRoot(entry.path) || sensitive.test(entry.path)) continue;
              if (entry.type === "directory") directories.push(entry.path);
              else if (entry.type === "file" && allowed(entry.path)) files.push(entry.path);
            }
          }
          incomplete ||= directories.length > 0 || files.length > githubSnapshotLimits.files;
          const items: z.output<typeof githubSourceBatch>["items"] = [];
          let bytes = 0;
          for (const path of files.slice(0,githubSnapshotLimits.files)) {
            let file: GitHubReadResult<"github.repository.file.read">;
            try { file = await reads.read("github.repository.file.read",{ ...pinned,path },connection,material,fence,acquire); }
            catch (error) {
              if (error instanceof GitHubFailure && ["unsupported-content","response-limit","path-unavailable"].includes(error.code)) {
                incomplete = true;
                continue;
              }
              throw error;
            }
            match(file);
            if (bytes + file.size > githubSnapshotLimits.bytes) { incomplete = true; break; }
            const decision = inspectJson(file.content,githubSnapshotLimits.bytes,{ content: true });
            if (decision !== "allow" && decision !== "instruction-like") { incomplete = true; continue; }
            bytes += file.size;
            items.push({ externalResourceId: await sha256(JSON.stringify([repositoryId,path])),sourceLocator: file.sourceUrl,
              externalRevision: file.commitSha,title: path.slice(0,200),content: file.content,contentHash: await sha256(file.content),sourceUpdatedAt: null,
              metadata: { kind: "connector",resourceId: connectorId,providerResourceId: String(repositoryId),filePath: path,
                credentialVersion: String(selected!.revision),ownerId: String(file.ownerId),repositoryName: file.fullName,
                requestedRef: ref,commitSha: file.commitSha,blobSha: file.blobSha,
                sourceRevision: fingerprint([sourceId,connectorId,configuration]),trust: file.trust,
                ...(selected!.credential.ownership.type === "organisation" && { managedResourceId: fingerprint({
                  connectorId,provider: "github",kind: "repository",providerResourceId: String(repositoryId),region: null
                }) }) } });
          }
          return { items,failures: incomplete ? ["Repository snapshot was incomplete."] : [],
            ownerId: snapshot.ownerId,commitSha: snapshot.commitSha };
        },undefined,githubSnapshotLimits.providerRequests);
      const { ownerId,commitSha,items,failures } = batch;
      const original = selected!;
      const result = githubSourceBatch.parse({ items,failures,acquisitionId: fingerprint([actor,sourceId,ids.next("github-acquisition")]),
        credentialRevision: original.revision,validUntil: Math.min(request.deadline,original.validUntil,budget.deadline) });
      await budget.run(() => request.retrievalTransaction("github-source-seal",async rows => {
        assertDeployment?.();
        const current = await rows.one("source_bindings",{ id: sourceId,revision: row.revision });
        const active = await lifecycle.activeGitHub(actor,connectorId,repositoryId,configurationPin,rows.tx);
        if (!current || fingerprint(current.value) !== fingerprint(row.value) || fingerprint(active) !== fingerprint(original)) return deny();
        await sealGitHubSource(rows,request,{ sourceId,sourceRevision: row.revision,configurationDigest: fingerprint(configuration),
          connectorId,repositoryId,ownerId,commitSha,versionId: original.reference.versionId,connection,requestedRef: ref },result,signer.sign);
        assertDeployment?.();
      },transactionBudget));
      return result;
    }
  };
}
