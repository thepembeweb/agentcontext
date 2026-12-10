import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { AgentContextApiClient, AgentContextApiError } from "@agentcontext/api-client";
import ReactMarkdown, { defaultUrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import type { CitationLink } from "./citation-link";
import { useCurrentRead } from "./current-connector-read";
import { ErrorMessage } from "./ui";

type Workspace = Awaited<ReturnType<AgentContextApiClient["listWorkspaces"]>>[number];
type Document = Awaited<ReturnType<AgentContextApiClient["listDocuments"]>>[number];

function MarkdownPreview({ markdown }: { markdown: string }) {
  return <div aria-label="Markdown preview" className="markdown-preview">
    <ReactMarkdown skipHtml remarkPlugins={[remarkGfm]} urlTransform={safeMarkdownUrl}
      components={{
        a: ({ href, children }) => href ? <a href={href}>{children}</a> : <span>{children}</span>,
        img: ({ alt }) => <span>{alt}</span>
      }}>{markdown}</ReactMarkdown>
  </div>;
}

function safeMarkdownUrl(url: string): string {
  const safe = defaultUrlTransform(url);
  if (!safe || /\s/u.test(safe) || [...safe].some((character) => character.charCodeAt(0) <= 32 || character.charCodeAt(0) === 127) ||
      safe.includes("\\") || safe.startsWith("//")) return "";
  if (/^[a-z][a-z0-9+.-]*:/i.test(safe) && !/^(?:https?:|mailto:)/i.test(safe)) return "";
  return safe;
}

export function CollectionsPanel({ client, workspace, userId, source }: {
  client: AgentContextApiClient; workspace: Workspace | undefined; userId: string; source?: CitationLink | undefined;
}) {
  const queryClient = useQueryClient();
  const [blocked, setBlocked] = useState(false);
  const [clearing, setClearing] = useState(true);
  const [refreshError, setRefreshError] = useState<unknown>(null);
  const id = workspace?.id ?? "";
  const citation = useCurrentRead(["source-revision", id, source?.documentId ?? "", source?.revisionId ?? "", source?.chunkId ?? ""],
    !!source && workspace?.type === "knowledge" && workspace.access.canAccessResources && source.id === id,
    signal => client.getCitation(id, source!.documentId, source!.revisionId, source!.chunkId, signal));
  const mountedScope = useRef<string | undefined>(undefined);
  useEffect(() => {
    mountedScope.current = id;
    return () => {
      mountedScope.current = undefined;
      // React replays effects while preserving observers in development.
      queueMicrotask(() => {
        if (mountedScope.current === id) return;
        for (const key of ["knowledge", "knowledge-permissions"]) {
          const filters = { queryKey: [key, id] };
          void queryClient.cancelQueries(filters);
          queryClient.removeQueries(filters);
        }
      });
    };
  }, [id, queryClient]);
  useEffect(() => {
    if (!blocked) return;
    let active = true;
    setClearing(true);
    setRefreshError(null);
    const clear = async () => {
      await Promise.all([
        queryClient.cancelQueries({ queryKey: ["knowledge", id] }),
        queryClient.cancelQueries({ queryKey: ["knowledge-permissions", id] })
      ]);
      queryClient.removeQueries({ queryKey: ["knowledge", id] });
      queryClient.removeQueries({ queryKey: ["knowledge-permissions", id] });
      try {
        await queryClient.invalidateQueries({ queryKey: ["workspaces", userId] }, { throwOnError: true });
      } catch (error) {
        if (active) setRefreshError(error);
      } finally {
        if (active) setClearing(false);
      }
    };
    void clear();
    return () => { active = false; };
  }, [blocked, id, queryClient, userId]);

  if (blocked) return <section><h2>Collections</h2>
    <p role="alert">Knowledge access changed. Protected content has been cleared.</p>
    <ErrorMessage error={refreshError} />
    <button type="button" disabled={clearing} onClick={() => setBlocked(false)}>Refresh access</button>
  </section>;
  if (source && !citation.data) return <section><h2>Cited source revision</h2><p role="status">
    {workspace?.access.canAccessResources && citation.isFetching ? "Checking access to the cited source…" : "Cited source unavailable in this workspace."}
  </p></section>;
  return <KnowledgeContents initial={citation.data} client={client} workspace={workspace} userId={userId} onAccessLoss={() => setBlocked(true)} />;
}

function isAccessLoss(error: unknown): boolean {
  return error instanceof KnowledgeAccessLost || (error instanceof AgentContextApiError &&
    (error.details.code === "FORBIDDEN" || error.details.code === "NOT_FOUND"));
}

class KnowledgeAccessLost extends Error {}

function KnowledgeContents({ client, workspace, userId, onAccessLoss, initial }: {
  initial?: Awaited<ReturnType<AgentContextApiClient["getCitation"]>> | undefined;
  client: AgentContextApiClient; workspace: Workspace | undefined; userId: string; onAccessLoss: () => void;
}) {
  const queryClient = useQueryClient();
  const id = workspace?.id ?? "";
  const enabled = !!workspace && workspace.type === "knowledge" && workspace.access.canAccessResources;
  const collections = useQuery({ queryKey: ["knowledge", id, "collections"], queryFn: () => client.listCollections(id), enabled });
  const documents = useQuery({
    queryKey: ["knowledge", id, "documents", "collections"], enabled,
    queryFn: async () => {
      try { return await client.listDocuments(id); }
      catch (error) {
        // The review queue has its own authority. Replace cached inventory on denial.
        if (isAccessLoss(error)) return null;
        throw error;
      }
    },
    refetchInterval: query => query.state.data === null ? false : 1000,
    refetchIntervalInBackground: true
  });
  const documentInventoryDenied = documents.data === null;
  const inventoryError = collections.error || documents.error;
  const reviews = useQuery({ queryKey: ["knowledge", id, "publication-reviews"], queryFn: () => client.listPublicationReviews(id),
    enabled, refetchInterval: 1000, refetchIntervalInBackground: true });
  const [collectionId, setCollectionId] = useState(initial?.collectionId ?? "");
  const [documentId, setDocumentId] = useState(initial?.documentId ?? "");
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [tags, setTags] = useState("");
  const [reviewIntervalDays, setReviewIntervalDays] = useState("");
  const [search, setSearch] = useState("");
  const [title, setTitle] = useState("");
  const [slug, setSlug] = useState("");
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["knowledge", id] });
  const selected = collections.data?.find((item) => item.id === collectionId);
  const selectedDocument = inventoryError ? undefined :
    documents.data?.find((item) => item.id === documentId && item.collectionId === collectionId);
  const canReadAudit = !!workspace?.access.permissions.includes("audit:read");
  const activity = useQuery({
    queryKey: ["knowledge", id, "collection-activity", collectionId],
    queryFn: () => client.listAuditEvents({
      offset: 0, limit: 10, workspaceId: id, resourceType: "knowledge-collection", resourceId: collectionId
    }),
    enabled: enabled && !documentInventoryDenied && !!selected && canReadAudit
  });
  const permissions = useKnowledgePermissions(client, id, userId, selected?.id, selectedDocument?.id, enabled && !documentInventoryDenied);
  const lostAccess = [permissions.error, collections.error, activity.error, reviews.error].some(isAccessLoss);
  useEffect(() => { if (lostAccess) onAccessLoss(); }, [lostAccess, onAccessLoss]);
  useEffect(() => {
    if (!documentInventoryDenied) return;
    setCollectionId("");
    setDocumentId("");
    for (const kind of ["revisions", "publications", "collection-activity"]) {
      const filters = { queryKey: ["knowledge", id, kind] };
      void queryClient.cancelQueries(filters);
      queryClient.removeQueries(filters);
    }
  }, [documentInventoryDenied, id, queryClient]);
  const canCreate = permissions.allowed("create");
  const canUpdateCollection = permissions.allowed("collectionUpdate");
  const canDeleteCollection = permissions.allowed("collectionDelete");
  const canUpdateDocument = permissions.allowed("documentUpdate");
  const canDeleteDocument = permissions.allowed("documentDelete");
  const knownCreate = permissions.known("create");
  const knownCollectionUpdate = permissions.known("collectionUpdate");
  const knownCollectionDelete = permissions.known("collectionDelete");
  const knownDocumentUpdate = permissions.known("documentUpdate");
  const knownDocumentDelete = permissions.known("documentDelete");
  const createCollection = useMutation({
    mutationFn: async () => {
      await permissions.require("create");
      return client.createCollection(id, { name, description, tags: parseTags(tags),
        reviewIntervalDays: parseReviewInterval(reviewIntervalDays) });
    },
    onSuccess: async (created) => { setCollectionId(created.id); setName(""); setDescription(""); setTags(""); setReviewIntervalDays(""); await refresh(); }
  });
  const createDocument = useMutation({
    mutationFn: async () => {
      await permissions.require("createDocument");
      return client.createDocument(id, { collectionId, title, slug, description: "", tags: [], markdown: "", changeSummary: "Created" });
    },
    onSuccess: async (created) => { setDocumentId(created.id); setTitle(""); setSlug(""); await refresh(); }
  });
  const importFiles = useMutation({
    mutationFn: async (files: File[]) => {
      for (const file of files) {
        if (!file.name.toLowerCase().endsWith(".md") || file.size > 500000) throw new Error("Choose Markdown files under 500 KB.");
        const fileTitle = file.name.slice(0, -3);
        const fileSlug = fileTitle.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
        if (!fileSlug) throw new Error("Each file needs a name containing letters or numbers.");
        await permissions.require("createDocument");
        await client.createDocument(id, { collectionId, title: fileTitle, slug: fileSlug, description: "",
          tags: [], markdown: await file.text(), changeSummary: "Imported Markdown" });
        await refresh();
      }
    },
    onSuccess: refresh
  });
  const updateCollection = useMutation({
    mutationFn: async () => {
      await permissions.require("collectionUpdate");
      return client.updateCollection(id, collectionId, { name, description, tags: parseTags(tags),
        reviewIntervalDays: parseReviewInterval(reviewIntervalDays) });
    },
    onSuccess: refresh
  });
  const archiveCollection = useMutation({
    mutationFn: async () => { await permissions.require("collectionDelete"); return client.archiveCollection(id, collectionId); },
    onSuccess: refresh
  });
  useEffect(() => {
    setName(selected?.name ?? ""); setDescription(selected?.description ?? ""); setTags(selected?.tags.join(", ") ?? "");
    setReviewIntervalDays(selected?.reviewIntervalDays?.toString() ?? "");
  }, [selected?.id, selected?.name, selected?.description, selected?.tags.join(","), selected?.reviewIntervalDays]);

  if (!workspace || workspace.type !== "knowledge") return <section><h2>Collections</h2><p>Select a knowledge workspace.</p></section>;
  if (!workspace.access.canAccessResources) return <section><h2>Collections</h2><p>Administrative access does not grant access to knowledge resources.</p></section>;
  if (lostAccess) return <section><h2>Collections</h2><p role="alert">Knowledge access changed. Clearing protected content.</p></section>;
  return <section><h2>Collections and documents</h2>
    <p>Authorised workspace members can review drafts here. Published revisions become searchable after indexing.</p>
    {(collections.isLoading || documents.isLoading) && <p>Loading knowledge...</p>}
    <ErrorMessage error={permissions.error} />
    <div className="card"><h3>Review queue</h3>
      <ErrorMessage error={reviews.error} />
      {reviews.data?.filter((review) => ["awaiting-review", "approved", "changes-requested"].includes(review.status)).map((review) => {
        const doc = inventoryError || reviews.error ? undefined : documents.data?.find((item) => item.id === review.documentId);
        return doc && <p key={review.id}><button type="button" className="quiet" onClick={() => {
          setCollectionId(doc.collectionId); setDocumentId(doc.id);
        }}>{doc.title} — {review.status} — revision {review.revisionId}</button></p>;
      })}
    </div>
    {!reviews.error && reviews.data?.filter(review => review.protectedReview?.canReview).map(review =>
      <AssignedPublicationReview key={`${id}-${review.id}-${review.version}`} client={client} workspaceId={id} review={review} />)}
    {documentInventoryDenied || inventoryError ? <div className="card"><h3>Collections</h3>
      {documentInventoryDenied && <p role="status">Document inventory is unavailable with your current access.</p>}
      <ErrorMessage error={inventoryError} />
      <button type="button" disabled={collections.isFetching || documents.isFetching} onClick={() => {
        void collections.refetch();
        void documents.refetch();
      }}>Refresh inventory</button>
    </div> : <>
    <div className="card"><h3>Collections</h3>
      {collections.data?.length === 0 && <p>No collections yet.</p>}
      <ul>{collections.data?.map((collection) => <li key={collection.id}>
        <button type="button" className="quiet" onClick={() => { setCollectionId(collection.id); setDocumentId(""); }}>
          {collection.name} ({collection.status})
        </button>
      </li>)}</ul>
      <button type="button" className="secondary" onClick={() => { setCollectionId(""); setDocumentId(""); }}>New collection</button>
      {(knownCreate || selected) && <form className="stack" onSubmit={(event) => {
        event.preventDefault(); if (selected) updateCollection.mutate(); else createCollection.mutate();
      }}>
        <label>Collection name<input value={name} onChange={(event) => setName(event.target.value)} required maxLength={100} readOnly={!!selected && !knownCollectionUpdate} /></label>
        <label>Description<input value={description} onChange={(event) => setDescription(event.target.value)} maxLength={1000} readOnly={!!selected && !knownCollectionUpdate} /></label>
        <label>Tags, comma-separated<input value={tags} onChange={(event) => setTags(event.target.value)} readOnly={!!selected && !knownCollectionUpdate} /></label>
        <label>Review interval, days (optional)<input type="number" min={1} max={3650} value={reviewIntervalDays}
          onChange={(event) => setReviewIntervalDays(event.target.value)} readOnly={!!selected && !knownCollectionUpdate} /></label>
        <button disabled={selected ? !canUpdateCollection || selected.status === "archived" : !canCreate} type="submit">{selected ? "Update collection" : "Create collection"}</button>
      </form>}
      {selected && knownCollectionDelete && selected.status === "active" && <button type="button" className="secondary" disabled={!canDeleteCollection}
        onClick={() => archiveCollection.mutate()}>Archive collection</button>}
      <ErrorMessage error={createCollection.error || updateCollection.error || archiveCollection.error} />
      {selected && <div><h4>Collection activity</h4>
        {!canReadAudit ? <p>Collection activity requires workspace audit access.</p> : <>
          {activity.isLoading && <p>Loading activity...</p>}
          <ErrorMessage error={activity.error} />
          {activity.data?.items.length === 0 && <p>No collection activity yet.</p>}
          {activity.data && <ul>{activity.data.items.map((event) => <li key={event.id}>
            {event.action} · {new Date(event.timestamp).toLocaleString()}
          </li>)}</ul>}
        </>}
      </div>}
    </div>
    {selected && <div className="card"><h3>Documents in {selected.name}</h3>
      <label>Filter documents<input value={search} onChange={(event) => setSearch(event.target.value)} /></label>
      <ul>{documents.data?.filter((item) => item.collectionId === collectionId &&
        `${item.title} ${item.tags.join(" ")}`.toLowerCase().includes(search.toLowerCase())).map((item) =>
        <li key={item.id}><button type="button" className="quiet" onClick={() => setDocumentId(item.id)}>{item.title} ({item.status})</button></li>)}</ul>
      {knownCreate && knownCollectionUpdate && selected.status === "active" && <>
        <form className="stack" onSubmit={(event) => { event.preventDefault(); createDocument.mutate(); }}>
          <label>Document title<input required maxLength={200} value={title} onChange={(event) => setTitle(event.target.value)} /></label>
          <label>Document slug<input required pattern="[a-z0-9]+(-[a-z0-9]+)*" maxLength={200} value={slug} onChange={(event) => setSlug(event.target.value)} /></label>
          <button type="submit" disabled={createDocument.isPending || !permissions.allowed("createDocument")}>Create document</button>
        </form>
        <label>Import Markdown files<input type="file" accept=".md,text/markdown" multiple onChange={(event) => {
          const files = Array.from(event.target.files ?? []); event.target.value = "";
          if (files.length) importFiles.mutate(files);
        }} disabled={importFiles.isPending || !permissions.allowed("createDocument")} /></label>
        <p>Files are imported individually; earlier files remain if a later import fails.</p>
      </>}
      <ErrorMessage error={createDocument.error || importFiles.error} />
    </div>}
    {selectedDocument && <DocumentEditor key={`${id}-${selectedDocument.id}`} client={client} workspaceId={id}
      document={selectedDocument} initialRevision={initial?.documentId === selectedDocument.id ? initial.revisionId : undefined} canUpdate={canUpdateDocument && selected?.status === "active"} canDelete={canDeleteDocument && selected?.status === "active"}
      knownUpdate={knownDocumentUpdate && selected?.status === "active"} knownDelete={knownDocumentDelete && selected?.status === "active"}
      requirePermission={permissions.require} onAccessLoss={onAccessLoss} />}
    {selectedDocument && <PublicationPanel key={`${id}-${selectedDocument.id}-publication`} client={client} workspaceId={id}
      document={selectedDocument} reviews={reviews.data?.filter((review) => review.documentId === selectedDocument.id) ?? []}
      canUpdate={canUpdateDocument} canPublish={permissions.allowed("documentPublish")}
      requirePermission={permissions.require} onAccessLoss={onAccessLoss} />}
    </>}
  </section>;
}

function parseTags(tags: string): string[] { return tags.split(",").map((tag) => tag.trim()).filter(Boolean); }
function parseReviewInterval(value: string): number | null {
  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 3650 ? parsed : null;
}

type Capability = "create" | "createDocument" | "collectionUpdate" | "collectionDelete" | "documentUpdate" | "documentDelete" | "documentPublish";

function useKnowledgePermissions(client: AgentContextApiClient, workspaceId: string, userId: string,
  collectionId: string | undefined, documentId: string | undefined, enabled: boolean) {
  const [fresh, setFresh] = useState(false);
  const query = useQuery({
    queryKey: ["knowledge-permissions", workspaceId, userId, collectionId, documentId],
    enabled, staleTime: 0, refetchInterval: 1000, refetchIntervalInBackground: true, refetchOnWindowFocus: "always",
    queryFn: async () => {
      const start = performance.now();
      const evaluate = (resourceType: "knowledge-collection" | "knowledge-document", resourceId: string,
        action: "knowledge:update" | "knowledge:delete" | "knowledge:publish") =>
        client.evaluatePermission(workspaceId, { userId, resourceType, resourceId, action });
      const [workspaces, collectionUpdate, collectionDelete, documentUpdate, documentDelete, documentPublish] = await Promise.all([
        client.listWorkspaces().then((items) => {
          const current = items.find((item) => item.id === workspaceId);
          if (!current || current.type !== "knowledge" || !current.access.canAccessResources) {
            throw new KnowledgeAccessLost("Workspace access changed.");
          }
          return items;
        }),
        collectionId ? evaluate("knowledge-collection", collectionId, "knowledge:update") : null,
        collectionId ? evaluate("knowledge-collection", collectionId, "knowledge:delete") : null,
        documentId ? evaluate("knowledge-document", documentId, "knowledge:update") : null,
        documentId ? evaluate("knowledge-document", documentId, "knowledge:delete") : null,
        documentId ? evaluate("knowledge-document", documentId, "knowledge:publish") : null
      ]);
      const decisions = [collectionUpdate, collectionDelete, documentUpdate, documentDelete, documentPublish].filter((value) => value !== null);
      const duration = Math.min(1500, ...decisions.map((value) => value.validForMs ?? 0));
      const canCreate = workspaces.find((item) => item.id === workspaceId)?.access.permissions.includes("knowledge:create") ?? false;
      const access: Record<Capability, boolean> = {
        create: canCreate, createDocument: canCreate && !!collectionUpdate?.allowed,
        collectionUpdate: !!collectionUpdate?.allowed, collectionDelete: !!collectionDelete?.allowed,
        documentUpdate: !!documentUpdate?.allowed, documentDelete: !!documentDelete?.allowed, documentPublish: !!documentPublish?.allowed
      };
      return { access, deadline: start + duration };
    }
  });
  useEffect(() => {
    setFresh(false);
    if (!enabled || query.isFetching || query.error || !query.data) return;
    const remaining = query.data.deadline - performance.now();
    if (remaining <= 0) return;
    setFresh(true);
    const timer = window.setTimeout(() => setFresh(false), remaining);
    return () => window.clearTimeout(timer);
  }, [enabled, query.data, query.error, query.isFetching]);
  return {
    error: query.error,
    known: (capability: Capability) => enabled && !query.error && !!query.data?.access[capability],
    allowed: (capability: Capability) =>
      enabled && fresh && !query.isFetching && !query.error && !!query.data?.access[capability] &&
      performance.now() < query.data.deadline,
    require: async (capability: Capability) => {
      const result = await query.refetch();
      if (result.error) throw result.error;
      if (!result.data || performance.now() >= result.data.deadline || !result.data.access[capability]) {
        throw new Error("Permission changed or expired; refresh and try again.");
      }
    }
  };
}

type Review = Awaited<ReturnType<AgentContextApiClient["listPublicationReviews"]>>[number];

function AssignedPublicationReview({ client, workspaceId, review }: { client: AgentContextApiClient; workspaceId: string; review: Review }) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [message, setMessage] = useState("");
  const projection = useCurrentRead(["knowledge", workspaceId, "publication-review", review.id, String(review.version)],
    open, signal => client.getProtectedPublicationProjection(workspaceId, review.id, signal));
  const version = projection.data?.review.version;
  const decision = useMutation({
    mutationFn: async (approve: boolean) => {
      const current = projection.readLatest();
      if (!current || current.review.version !== review.version || current.review.status !== "awaiting-review") {
        throw new Error("Review access changed. Reopen the revision.");
      }
      if (approve) return client.approvePublicationReview(workspaceId, review.id, current.review.version);
      return client.requestPublicationChanges(workspaceId, review.id, current.review.version, message);
    },
    onSettled: async () => {
      setOpen(false);
      setMessage("");
      await queryClient.invalidateQueries({ queryKey: ["knowledge", workspaceId, "publication-reviews"] });
    }
  });
  return <section className="card" aria-label="Assigned publication review">
    <h3>Assigned publication review</h3>
    <p>Revision {review.revisionId} · {review.status} · expires {review.protectedReview?.expiresAt}</p>
    <button type="button" onClick={() => setOpen(!open)}>{open ? "Close revision" : "Open assigned revision"}</button>
    {open && (version === review.version && projection.data
      ? <><MarkdownPreview markdown={projection.data.markdown} />
        {review.status === "awaiting-review" && <>
          <button type="button" disabled={decision.isPending} onClick={() => decision.mutate(true)}>Approve revision</button>
          <label>Requested changes<input maxLength={1000} value={message} onChange={event => setMessage(event.target.value)} /></label>
          <button type="button" disabled={decision.isPending || !message.trim()} onClick={() => decision.mutate(false)}>Request changes</button>
        </>}
      </>
      : <p role="status">{projection.isFetching ? "Checking review access…" : "Review access unavailable."}</p>)}
    <ErrorMessage error={decision.error} />
  </section>;
}

function PublicationPanel({ client, workspaceId, document, reviews, canUpdate, canPublish, requirePermission, onAccessLoss }: {
  client: AgentContextApiClient; workspaceId: string; document: Document;
  reviews: Awaited<ReturnType<AgentContextApiClient["listPublicationReviews"]>>;
  canUpdate: boolean; canPublish: boolean; requirePermission: (capability: Capability) => Promise<void>; onAccessLoss: () => void;
}) {
  const queryClient = useQueryClient();
  const [message, setMessage] = useState("");
  const [reviewerId, setReviewerId] = useState("");
  const [expiry, setExpiry] = useState("");
  const history = useQuery({ queryKey: ["knowledge", workspaceId, "publications", document.id],
    queryFn: () => client.listDocumentPublications(workspaceId, document.id) });
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["knowledge", workspaceId] });
  const operation = useMutation({
    mutationFn: async (action: { type: "submit" } | { type: "approve" | "publish" | "changes" | "authorize" | "revoke"; id: string; version: number } |
      { type: "retry"; id: string } |
      { type: "archive"; id: string }) => {
      await requirePermission(action.type === "submit" ? "documentUpdate" : "documentPublish");
      if (action.type === "submit") return client.submitPublicationReview(workspaceId, document.id, document.currentDraftRevisionId ?? "");
      if (action.type === "authorize") return client.authorizePublicationReviewer(workspaceId, action.id, action.version,
        reviewerId.trim(), new Date(expiry).toISOString());
      if (action.type === "revoke") return client.revokePublicationReviewer(workspaceId, action.id, action.version);
      if (action.type === "approve") return client.approvePublicationReview(workspaceId, action.id, action.version);
      if (action.type === "publish") return client.publishReview(workspaceId, action.id, action.version);
      if (action.type === "changes") return client.requestPublicationChanges(workspaceId, action.id, action.version, message);
      if (action.type === "retry") return client.retryPublicationIndexing(workspaceId, document.id, action.id);
      return client.archivePublication(workspaceId, document.id, action.id);
    },
    onSuccess: async () => { setMessage(""); await refresh(); }
  });
  const lostAccess = isAccessLoss(history.error) || isAccessLoss(operation.error);
  useEffect(() => { if (lostAccess) onAccessLoss(); }, [lostAccess, onAccessLoss]);
  if (lostAccess) return <div className="card"><p role="alert">Knowledge access changed. Clearing protected content.</p></div>;
  const current = reviews.find((review) => review.revisionId === document.currentDraftRevisionId);
  return <div className="card"><h3>Review and publication</h3>
    <ErrorMessage error={history.error || operation.error} />
    {document.status !== "archived" && !current && document.currentDraftRevisionId !== document.publishedRevisionId &&
      <button type="button" disabled={!canUpdate || operation.isPending} onClick={() => operation.mutate({ type: "submit" })}>Submit current revision for review</button>}
    {reviews.map((review) => <div key={review.id}>
      <p>Revision {review.revisionId} · {review.status} · author {review.authorId}</p>
      {review.protectedReview && <>
        <p>Review access {review.protectedReview.status}
          {review.protectedReview.reviewerId && ` · ${review.protectedReview.reviewerId}`}
          {review.protectedReview.expiresAt && ` · expires ${review.protectedReview.expiresAt}`}</p>
        {review.protectedReview.canManage && review.status === "awaiting-review" &&
          ["pending", "expired", "revoked"].includes(review.protectedReview.status) &&
          <form onSubmit={event => { event.preventDefault(); operation.mutate({ type: "authorize", id: review.id, version: review.version }); }}>
            <label>Reviewer ID<input required maxLength={128} value={reviewerId} onChange={event => setReviewerId(event.target.value)} /></label>
            <label>Review expiry<input required type="datetime-local" value={expiry} onChange={event => setExpiry(event.target.value)} /></label>
            <button type="submit" disabled={!canPublish || operation.isPending || !reviewerId.trim() || !expiry}>Authorize reviewer</button>
          </form>}
        {review.protectedReview.canManage && review.protectedReview.reviewerId && review.protectedReview.status !== "revoked" &&
          ["awaiting-review", "approved"].includes(review.status) &&
          <button type="button" disabled={!canPublish || operation.isPending} onClick={() =>
            operation.mutate({ type: "revoke", id: review.id, version: review.version })}>Revoke review access</button>}
      </>}
      {review.changeRequest && <p>Changes requested by {review.changeRequest.requestedBy}: {review.changeRequest.message}</p>}
      {review.approvals.map((approval) => <p key={approval.id}>Approval by {approval.reviewerId} · {approval.policy}
        {approval.invalidatedAt ? " · invalidated" : ""}</p>)}
      {review.status === "awaiting-review" && !review.protectedReview && <>
        <button type="button" disabled={!canPublish || operation.isPending} onClick={() =>
          operation.mutate({ type: "approve", id: review.id, version: review.version })}>Approve revision</button>
        <label>Requested changes<input maxLength={1000} value={message} onChange={(event) => setMessage(event.target.value)} /></label>
        <button type="button" disabled={!canPublish || !message.trim() || operation.isPending} onClick={() =>
          operation.mutate({ type: "changes", id: review.id, version: review.version })}>Request changes</button>
      </>}
      {review.status === "approved" && <button type="button" disabled={!canPublish || operation.isPending} onClick={() =>
        operation.mutate({ type: "publish", id: review.id, version: review.version })}>Publish revision</button>}
    </div>)}
    <h4>Publication history</h4>
    {history.data?.map((item) => <p key={item.id}>Revision {item.revisionId} · {item.status} · indexing {item.indexingStatus}
      · published by {item.publishedBy}
      {item.indexingStatus === "failed" && <button type="button" disabled={!canPublish || operation.isPending} onClick={() =>
        operation.mutate({ type: "retry", id: item.id })}>Retry indexing</button>}
      {item.status === "published" && <button type="button" disabled={!canPublish || operation.isPending} onClick={() =>
        operation.mutate({ type: "archive", id: item.id })}>Archive publication</button>}</p>)}
  </div>;
}

function DocumentEditor({ client, workspaceId, document, canUpdate, canDelete, knownUpdate, knownDelete, requirePermission, onAccessLoss, initialRevision }: {
  initialRevision?: string | undefined;
  client: AgentContextApiClient; workspaceId: string; document: Document; canUpdate: boolean; canDelete: boolean;
  knownUpdate: boolean; knownDelete: boolean;
  requirePermission: (capability: Capability) => Promise<void>;
  onAccessLoss: () => void;
}) {
  const queryClient = useQueryClient();
  const [markdown, setMarkdown] = useState("");
  const [title, setTitle] = useState(document.title);
  const [slug, setSlug] = useState(document.slug);
  const [description, setDescription] = useState(document.description);
  const [tags, setTags] = useState(document.tags.join(", "));
  const [baseRevision, setBaseRevision] = useState<string | null>(null);
  const [comparison, setComparison] = useState(initialRevision ?? "");
  const revisions = useQuery({ queryKey: ["knowledge", workspaceId, "revisions", document.id],
    queryFn: () => client.listDocumentRevisions(workspaceId, document.id) });
  const lostAccess = isAccessLoss(revisions.error);
  useEffect(() => { if (lostAccess) onAccessLoss(); }, [lostAccess, onAccessLoss]);
  useEffect(() => {
    if (baseRevision !== null) return;
    const revision = revisions.data?.find((item) => item.id === document.currentDraftRevisionId);
    if (revision) { setMarkdown(revision.markdown); setBaseRevision(revision.id); }
  }, [revisions.data, document.currentDraftRevisionId, baseRevision]);
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["knowledge", workspaceId] });
  const save = useMutation({
    mutationFn: async () => {
      await requirePermission("documentUpdate");
      return client.saveDocument(workspaceId, document.id, { title, slug, description, tags: parseTags(tags),
        markdown, changeSummary: "Edited draft", expectedRevisionId: baseRevision ?? "" });
    },
    onSuccess: async (result) => { setBaseRevision(result.currentDraftRevisionId); await refresh(); }
  });
  const restore = useMutation({
    mutationFn: async () => {
      await requirePermission("documentUpdate");
      return client.restoreDocument(workspaceId, document.id, {
        revisionId: comparison, expectedRevisionId: baseRevision ?? "", changeSummary: "Restored revision"
      });
    },
    onSuccess: async (result) => {
      if (historical) setMarkdown(historical.markdown);
      setBaseRevision(result.currentDraftRevisionId);
      await refresh();
    }
  });
  const archive = useMutation({
    mutationFn: async () => {
      await requirePermission("documentDelete");
      return client.archiveDocument(workspaceId, document.id, { expectedRevisionId: baseRevision ?? "" });
    },
    onSuccess: refresh
  });
  const historical = revisions.data?.find((item) => item.id === comparison);
  const revisionHeading = useRef<HTMLHeadingElement>(null);
  const focusedSource = useRef(false);
  useEffect(() => {
    if (initialRevision && historical?.id === initialRevision && revisionHeading.current && !focusedSource.current) {
      revisionHeading.current.focus();
      focusedSource.current = true;
    }
  }, [baseRevision, initialRevision, historical?.id]);
  if (lostAccess) return <div className="card"><p role="alert">Knowledge access changed. Clearing protected content.</p></div>;
  if (revisions.error) return <div className="card"><h3>Document</h3><ErrorMessage error={revisions.error} /></div>;
  return <div className="card"><h3>Document: {document.title}</h3><p>Status: {document.status}</p>
    {revisions.isLoading && <p>Loading revision history...</p>}
    <ErrorMessage error={save.error || restore.error || archive.error} />
    {baseRevision && <>
      <form className="stack" onSubmit={(event) => { event.preventDefault(); save.mutate(); }}>
        <label>Title<input required maxLength={200} value={title} onChange={(event) => setTitle(event.target.value)} readOnly={!knownUpdate} /></label>
        <label>Slug<input required pattern="[a-z0-9]+(-[a-z0-9]+)*" maxLength={200} value={slug} onChange={(event) => setSlug(event.target.value)} readOnly={!knownUpdate} /></label>
        <label>Description<input maxLength={1000} value={description} onChange={(event) => setDescription(event.target.value)} readOnly={!knownUpdate} /></label>
        <label>Tags, comma-separated<input value={tags} onChange={(event) => setTags(event.target.value)} readOnly={!knownUpdate} /></label>
        <div className="markdown-split">
          <label>Markdown<textarea rows={12} maxLength={500000} value={markdown} onChange={(event) => setMarkdown(event.target.value)} readOnly={!knownUpdate} /></label>
          <div><h4>Preview</h4><MarkdownPreview markdown={markdown} /></div>
        </div>
        {knownUpdate && document.status !== "archived" && <button type="submit" disabled={save.isPending || !canUpdate}>Save draft</button>}
      </form>
      <button type="button" className="secondary" onClick={() => {
        const url = URL.createObjectURL(new Blob([markdown], { type: "text/markdown;charset=utf-8" }));
        const link = window.document.createElement("a");
        link.href = url; link.download = `${document.slug}.md`; link.click(); URL.revokeObjectURL(url);
      }}>Export Markdown</button>
      <h4>Version history</h4>
      <label>Compare with revision<select value={comparison} onChange={(event) => setComparison(event.target.value)}>
        <option value="">Select revision</option>
        {revisions.data?.map((revision) => <option key={revision.id} value={revision.id}>Revision {revision.revisionNumber} ({revision.id}) — {revision.changeSummary}</option>)}
      </select></label>
      {historical && <div><div className="markdown-split">
        <div><h4>Current editor content</h4><MarkdownPreview markdown={markdown} /></div>
        <div><h4 ref={revisionHeading} tabIndex={-1}>Selected revision {historical.revisionNumber}</h4><MarkdownPreview markdown={historical.markdown} /></div>
      </div>
        {knownUpdate && document.status !== "archived" && <button type="button" disabled={restore.isPending || !canUpdate}
          onClick={() => restore.mutate()}>Restore as new draft</button>}</div>}
      {knownDelete && document.status !== "archived" && <button type="button" className="secondary" disabled={archive.isPending || !canDelete}
        onClick={() => archive.mutate()}>Archive document</button>}
    </>}
  </div>;
}
