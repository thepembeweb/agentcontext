import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { AgentContextApiClient, AgentContextApiError } from "@agentcontext/api-client";
import { ErrorMessage } from "./ui";

type Workspace = Awaited<ReturnType<AgentContextApiClient["listWorkspaces"]>>[number];
type Note = Awaited<ReturnType<AgentContextApiClient["listQuickNotes"]>>[number];
type Capability = "update" | "delete" | "promote";

class WorkspaceAccessLost extends Error {}

function isAccessLoss(error: unknown): boolean {
  return error instanceof WorkspaceAccessLost || (error instanceof AgentContextApiError &&
    (error.details.code === "FORBIDDEN" || error.details.code === "NOT_FOUND"));
}

export function QuickNotesPanel({ client, workspace, userId }: {
  client: AgentContextApiClient; workspace: Workspace | undefined; userId: string;
}) {
  const queryClient = useQueryClient();
  const id = workspace?.id ?? "";
  const [blocked, setBlocked] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [refreshError, setRefreshError] = useState<unknown>(null);
  useEffect(() => () => {
    void queryClient.cancelQueries({ queryKey: ["quick-notes", id] });
    queryClient.removeQueries({ queryKey: ["quick-notes", id] });
  }, [id, queryClient]);
  useEffect(() => {
    if (!blocked) return;
    let active = true;
    setClearing(true);
    setRefreshError(null);
    const clear = async () => {
      await queryClient.cancelQueries({ queryKey: ["quick-notes", id] });
      queryClient.removeQueries({ queryKey: ["quick-notes", id] });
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
  if (blocked) return <section><h2>Quick Notes</h2>
    <p role="alert">Knowledge access changed. Protected content has been cleared.</p>
    <ErrorMessage error={refreshError} />
    <button disabled={clearing} onClick={() => setBlocked(false)}>Refresh access</button>
  </section>;
  return <QuickNotesContents client={client} workspace={workspace} userId={userId} onAccessLoss={() => setBlocked(true)} />;
}

function QuickNotesContents({ client, workspace, userId, onAccessLoss }: {
  client: AgentContextApiClient; workspace: Workspace | undefined; userId: string; onAccessLoss: () => void;
}) {
  const queryClient = useQueryClient();
  const id = workspace?.id ?? "";
  const enabled = !!workspace && workspace.type === "knowledge" && workspace.access.canAccessResources;
  const [selectedId, setSelectedId] = useState("");
  const [selectedForRefinement, setSelectedForRefinement] = useState<string[]>([]);
  const [search, setSearch] = useState("");
  const [tag, setTag] = useState("");
  const [title, setTitle] = useState("");
  const [content, setContent] = useState("");
  const [tags, setTags] = useState("");
  const notes = useQuery({
    queryKey: ["quick-notes", id, "list"], queryFn: () => client.listQuickNotes(id), enabled,
    refetchInterval: 1000, refetchIntervalInBackground: true
  });
  const workspaces = useQuery({
    queryKey: ["quick-notes", id, "workspace"], enabled, refetchInterval: 1000, refetchIntervalInBackground: true,
    queryFn: async () => {
      const current = (await client.listWorkspaces()).find((item) => item.id === id);
      if (!current || current.type !== "knowledge" || !current.access.canAccessResources) throw new WorkspaceAccessLost();
      return current;
    }
  });
  const collections = useQuery({
    queryKey: ["quick-notes", id, "collections"], queryFn: () => client.listCollections(id), enabled,
    refetchInterval: 1000, refetchIntervalInBackground: true
  });
  const lostAccess = [notes.error, workspaces.error, collections.error].some(isAccessLoss);
  useEffect(() => { if (lostAccess) onAccessLoss(); }, [lostAccess, onAccessLoss]);
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["quick-notes", id] });
  const create = useMutation({
    mutationFn: async () => {
      const result = await workspaces.refetch();
      if (result.error) throw result.error;
      if (!result.data?.access.permissions.includes("knowledge:create")) throw new Error("Permission changed; refresh and try again.");
      return client.createQuickNote(id, { title, content, tags: parseTags(tags) });
    },
    onSuccess: async (note) => { setTitle(""); setContent(""); setTags(""); setSelectedId(note.id); await refresh(); }
  });
  const selected = notes.data?.find((note) => note.id === selectedId);
  const filtered = notes.data?.filter((note) =>
    `${note.title} ${note.content} ${note.tags.join(" ")}`.toLowerCase().includes(search.toLowerCase()) &&
    (!tag || note.tags.some((item) => item.toLowerCase() === tag.toLowerCase())));
  const canCreate = !!workspaces.data?.access.permissions.includes("knowledge:create") && !workspaces.error;
  const selectedCount = selectedForRefinement.filter((noteId) => notes.data?.some((note) => note.id === noteId && note.status === "active")).length;

  if (!workspace || workspace.type !== "knowledge") return <section><h2>Quick Notes</h2><p>Select a knowledge workspace.</p></section>;
  if (!workspace.access.canAccessResources) return <section><h2>Quick Notes</h2><p>Administrative access does not grant access to knowledge resources.</p></section>;
  if (lostAccess) return <section><h2>Quick Notes</h2><p role="alert">Knowledge access changed. Clearing protected content.</p></section>;
  if (notes.error || workspaces.error || collections.error) return <section><h2>Quick Notes</h2>
    <ErrorMessage error={notes.error || workspaces.error || collections.error} /></section>;
  return <section><h2>Quick Notes</h2>
    <p>Notes are unverified observations. They are not published or included in knowledge search.</p>
    {(notes.isLoading || workspaces.isLoading || collections.isLoading) && <p>Loading notes...</p>}
    <div className="card">
      <label>Search notes<input type="search" value={search} onChange={(event) => setSearch(event.target.value)} /></label>
      <label>Filter by tag<input value={tag} onChange={(event) => setTag(event.target.value.trim())} /></label>
      {filtered?.length === 0 && <p>No notes match.</p>}
      <ul>{filtered?.map((note) => <li key={note.id}>
        <button className="quiet" onClick={() => setSelectedId(note.id)}>{note.title} ({note.status})</button>
        {note.status === "active" && <label><input type="checkbox" checked={selectedForRefinement.includes(note.id)}
          onChange={(event) => {
            const checked = event.target.checked;
            setSelectedForRefinement((previous) => checked ? [...previous, note.id] : previous.filter((item) => item !== note.id));
          }} />Select {note.title} for refinement</label>}
      </li>)}</ul>
      <p>{selectedCount} selected for refinement. Selection is temporary; the refinement workflow is not yet available.</p>
    </div>
    {canCreate && <form className="card stack" onSubmit={(event) => { event.preventDefault(); create.mutate(); }}>
      <h3>Create note</h3>
      <label>Note title<input required maxLength={200} value={title} onChange={(event) => setTitle(event.target.value)} /></label>
      <label>Note content<textarea maxLength={500000} value={content} onChange={(event) => setContent(event.target.value)} /></label>
      <label>Note tags, comma-separated<input value={tags} onChange={(event) => setTags(event.target.value)} /></label>
      <button disabled={create.isPending}>Create note</button><ErrorMessage error={create.error} />
    </form>}
    {selected && <QuickNoteEditor key={selected.id} client={client} workspaceId={id} userId={userId} note={selected}
      collections={collections.data ?? []} canCreate={canCreate} onAccessLoss={onAccessLoss} />}
  </section>;
}

function parseTags(value: string): string[] { return value.split(",").map((tag) => tag.trim()).filter(Boolean); }

function QuickNoteEditor({ client, workspaceId, userId, note, collections, canCreate, onAccessLoss }: {
  client: AgentContextApiClient; workspaceId: string; userId: string; note: Note;
  collections: Awaited<ReturnType<AgentContextApiClient["listCollections"]>>;
  canCreate: boolean; onAccessLoss: () => void;
}) {
  const queryClient = useQueryClient();
  const [title, setTitle] = useState(note.title);
  const [content, setContent] = useState(note.content);
  const [tags, setTags] = useState(note.tags.join(", "));
  const [version, setVersion] = useState(note.version);
  const [collectionId, setCollectionId] = useState("");
  const [slug, setSlug] = useState("");
  const [fresh, setFresh] = useState(false);
  const chosenCollection = collections.find((item) => item.id === collectionId && item.status === "active")?.id ?? "";
  const access = useQuery({
    queryKey: ["quick-notes", workspaceId, "permissions", userId, note.id, chosenCollection],
    staleTime: 0, refetchInterval: 1000, refetchIntervalInBackground: true,
    queryFn: async () => {
      const start = performance.now();
      const evaluate = (resourceType: "quick-note" | "knowledge-collection", resourceId: string,
        action: "knowledge:update" | "knowledge:delete") =>
        client.evaluatePermission(workspaceId, { userId, resourceType, resourceId, action });
      const [update, remove, target] = await Promise.all([
        evaluate("quick-note", note.id, "knowledge:update"), evaluate("quick-note", note.id, "knowledge:delete"),
        chosenCollection ? evaluate("knowledge-collection", chosenCollection, "knowledge:update") : null
      ]);
      const decisions = [update, remove, target].filter((item) => item !== null);
      const deadline = start + Math.min(1500, ...decisions.map((item) => item.validForMs ?? 0));
      return { update: update.allowed, delete: remove.allowed, promote: !!target?.allowed, deadline };
    }
  });
  const lostAccess = isAccessLoss(access.error);
  useEffect(() => { if (lostAccess) onAccessLoss(); }, [lostAccess, onAccessLoss]);
  useEffect(() => {
    setFresh(false);
    if (access.isFetching || access.error || !access.data) return;
    const remaining = access.data.deadline - performance.now();
    if (remaining <= 0) return;
    setFresh(true);
    const timer = window.setTimeout(() => setFresh(false), remaining);
    return () => window.clearTimeout(timer);
  }, [access.data, access.error, access.isFetching]);
  const allowed = (capability: Capability) => fresh && !access.isFetching && !access.error &&
    !!access.data?.[capability] && performance.now() < access.data.deadline;
  const require = async (capability: Capability) => {
    const result = await access.refetch();
    if (result.error) throw result.error;
    if (!result.data || performance.now() >= result.data.deadline || !result.data[capability]) {
      throw new Error("Permission changed or expired; refresh and try again.");
    }
  };
  const refresh = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["quick-notes", workspaceId] }),
      queryClient.invalidateQueries({ queryKey: ["knowledge", workspaceId] })
    ]);
  };
  const save = useMutation({
    mutationFn: async () => { await require("update"); return client.updateQuickNote(workspaceId, note.id,
      { title, content, tags: parseTags(tags), expectedVersion: version }); },
    onSuccess: async (updated) => { setVersion(updated.version); await refresh(); }
  });
  const archive = useMutation({
    mutationFn: async () => { await require("delete"); return client.archiveQuickNote(workspaceId, note.id, { expectedVersion: version }); },
    onSuccess: async (updated) => { setVersion(updated.version); await refresh(); }
  });
  const promote = useMutation({
    mutationFn: async () => {
      if (!canCreate) throw new Error("Permission changed; refresh and try again.");
      await require("promote");
      return client.promoteQuickNote(workspaceId, note.id, { collectionId: chosenCollection, slug, expectedVersion: version });
    },
    onSuccess: refresh
  });
  if (lostAccess) return <p role="alert">Knowledge access changed. Clearing protected content.</p>;
  if (access.error) return <div className="card"><ErrorMessage error={access.error} /></div>;
  const editable = note.status === "active" && !!access.data?.update;
  return <div className="card"><h3>Note: {note.title}</h3><p>Status: {note.status} · Version {note.version}</p>
    {note.version !== version && <div><p role="alert">This note changed elsewhere. Reload it before saving.</p>
      <button className="secondary" type="button" onClick={() => {
        setTitle(note.title); setContent(note.content); setTags(note.tags.join(", ")); setVersion(note.version);
      }}>Reload note</button></div>}
    <form className="stack" onSubmit={(event) => { event.preventDefault(); save.mutate(); }}>
      <label>Edit title<input required maxLength={200} value={title} readOnly={!editable} onChange={(event) => setTitle(event.target.value)} /></label>
      <label>Edit content<textarea maxLength={500000} value={content} readOnly={!editable} onChange={(event) => setContent(event.target.value)} /></label>
      <label>Edit tags, comma-separated<input value={tags} readOnly={!editable} onChange={(event) => setTags(event.target.value)} /></label>
      {editable && <button disabled={save.isPending || !allowed("update")}>Save note</button>}
    </form>
    {note.status === "active" && access.data?.delete && <button className="secondary" disabled={archive.isPending || !allowed("delete")}
      onClick={() => archive.mutate()}>Archive note</button>}
    {note.status === "active" && canCreate && <form className="stack" onSubmit={(event) => { event.preventDefault(); promote.mutate(); }}>
      <h4>Promote to draft</h4>
      <p>Promotion copies the saved note to an unpublished draft. Save edits first.</p>
      <label>Target collection<select required value={chosenCollection} onChange={(event) => setCollectionId(event.target.value)}>
        <option value="">Select collection</option>
        {collections.filter((item) => item.status === "active").map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select></label>
      <label>Document slug<input required pattern="[a-z0-9]+(-[a-z0-9]+)*" maxLength={200} value={slug}
        onChange={(event) => setSlug(event.target.value)} /></label>
      <button disabled={promote.isPending || !chosenCollection || !allowed("promote")}>Promote to draft</button>
      {promote.data && <p role="status">Created draft: {promote.data.title}</p>}
    </form>}
    <ErrorMessage error={save.error || archive.error || promote.error} />
  </div>;
}
