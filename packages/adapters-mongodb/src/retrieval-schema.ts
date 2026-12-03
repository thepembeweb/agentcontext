import { z } from "zod";
import { KnowledgeChunkDto } from "@agentcontext/contracts";
import { embeddingV1,embeddingProfiles, validVector } from "@agentcontext/domain";

const id = KnowledgeChunkDto.shape.id, hash = KnowledgeChunkDto.shape.contentHash;
const integer = z.number().int().nonnegative().safe();
const header = z.object({ schemaVersion: z.literal(1),organisationId: id,workspaceId: id,id,revision: integer.positive() }).strict();
const binding = header.extend({ documentId: id,revisionId: id,publicationId: id,collectionId: id });
export const retrievalSchemas = {
  retrieval_serving: header.extend({ embedding: id,chunking: id,activationId: hash,changedAt: z.string().datetime() }),
  retrieval_migrations: header.extend({ source: hash,targetEmbedding: id,targetChunking: id,fromActivation: hash,
    members: z.array(z.object({ documentId: id,revisionId: id,publicationId: id,generationId: hash }).strict()).max(128),
    previousDependency: integer,originalActor: id,createdAt: z.string().datetime(),activatedAt: z.string().datetime().nullable(),activatedBy: id.nullable(),
    replacements: z.array(hash).max(128) }),
  retrieval_profiles: header.extend({ definition: z.string().max(8192), createdAt: z.string().datetime() }),
  retrieval_generations: binding.extend({ manifest: z.array(hash).max(1000), manifestHash: hash, contentHash: hash,
    chunking: id,embedding: id, previous: hash.nullable(), previousRevision: id.nullable(),createdAt: z.string().datetime(),
    status: z.enum(["building","waiting","active","retained","failed"]),failure: id.nullable(),reservedMicroUsd: integer }),
  retrieval_active: header.extend({ generationId: hash }),
  retrieval_chunks: header.extend({ value: KnowledgeChunkDto }),
  retrieval_projections: binding.extend({ generationId: hash,chunkId: hash,ordinal: integer,content: KnowledgeChunkDto.shape.content,
    contentHash: hash,headingPath: KnowledgeChunkDto.shape.headingPath,title: z.string().max(200),embeddingProfile: id,
    vector: z.array(z.number().finite()).length(embeddingV1.dimensions).optional(),
    compactVector: z.array(z.number().finite()).length(embeddingProfiles.compact.dimensions).optional(),
    operationId: id, vectorHash: hash }).refine(row => row.embeddingProfile === embeddingV1.version ?
      !row.compactVector && validVector(row.vector,embeddingV1.dimensions) : row.embeddingProfile === embeddingProfiles.compact.version &&
      !row.vector && validVector(row.compactVector,embeddingProfiles.compact.dimensions)),
  retrieval_operations: header.extend({ generationId: hash.nullable(),principalId: id,kind: z.enum(["document-embedding","query-embedding","rerank"]),
    sessionId: id,issueDigest: hash,originalId: hash.nullable(),recoveredBy: id.nullable(),recoverySessionId: id.nullable(),recoveredAt: z.string().datetime().nullable(),
    expiresAt: z.string().datetime(),model: id,billingUnit: id,microUsdPerMillion: integer,
    inputs: z.array(hash).max(33),profile: id,pricing: id,issuedAt: z.string().datetime(),reservedMicroUsd: integer,
    tokens: integer.nullable(),estimatedMicroUsd: integer.nullable(),outputHash: hash.nullable(),state: z.enum(["issued","settled","unknown"]) })
};
export const retrievalIndexes = [
  ...(Object.keys(retrievalSchemas) as (keyof typeof retrievalSchemas)[]).map(collection => ({
    collection,name: collection+"_identity",keys: ["organisationId","workspaceId","id"],unique: true })),
  { collection: "retrieval_projections" as const,name: "retrieval_member_ordinal",
    keys: ["organisationId","workspaceId","generationId","ordinal"],unique: true },
  { collection: "retrieval_generations" as const,name: "retrieval_publication",
    keys: ["organisationId","workspaceId","publicationId","status"],unique: false }
];
