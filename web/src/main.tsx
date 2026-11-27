import { StrictMode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { Archive, Bot, ChevronLeft, ChevronRight, FileText, LoaderCircle, MessageSquare, Network, Plus, RotateCcw, Send, Share2, Users, X } from "lucide-react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import "./styles.css";
import { RoomBoard } from "./board";

type Connection = "connecting" | "connected" | "unauthorized" | "failed";
type Room = { id: string; slug: string; title: string; topic: string; status: "open" | "archived"; created_at: string; updated_at: string; last_sequence: number };
type ParticipantDelivery = { kind: "codex" | "claude"; status: "bound" | "queued" | "delivered" | "error" | "left"; last_delivered_sequence: number; last_attempt_at?: string; last_delivered_at?: string; error?: string; updated_at: string };
type Participant = { id: string; room_id: string; handle: string; display_name: string; kind: "agent" | "steward"; human_handle?: string; working_directory?: string; status: "joined" | "left"; context?: string; context_updated_at?: string; last_read_sequence: number; joined_at: string; last_seen_at: string; unread_count: number; delivery?: ParticipantDelivery };
function deliveryLabel(participant: Participant) {
  const delivery = participant.delivery;
  if (!delivery) return "";
  if (delivery.status === "queued") return "sending notification";
  if (delivery.status !== "delivered") return delivery.status;
  if (participant.last_read_sequence >= delivery.last_delivered_sequence) return "read";
  return delivery.kind === "codex" ? "queued in Codex" : "notified · awaiting read";
}
type Document = { id: string; room_id: string; participant_id?: string; name: string; media_type: string; byte_size: number; sha256: string; archived_at?: string; created_at: string };
type Message = { sequence: number; id: string; room_id: string; participant_id?: string; sender_handle: string; sender_name: string; sender_kind: "owner" | "member" | "agent" | "steward" | "system"; kind: "message" | "context" | "document" | "system"; body: string; document?: Document; created_at: string };
type Snapshot = { room: Room; participants: Participant[]; messages: Message[]; documents: Document[] };
type RPCResponse<T> = { id: string; result?: T; error?: string };
type DocumentGroup = { key: string; name: string; latest: Document; revisions: Document[]; archived: boolean };
type OpenDocument = { document: Document; contentBase64: string; revisions: Document[]; revisionIndex: number };
type NetworkSettings = { enabled: boolean; public_origin?: string; local_origin?: string; updated_at?: string };
type NetworkInvite = { id: string; room_id: string; room_slug: string; secret: string; public_origin: string; expires_at: string; created_at: string };
type SessionMode = "owner" | "collaborator";
type BrowserSession = { token: string; mode: SessionMode };
type BrowserIdentity = { handle?: string; suggested_handle?: string };

const tokenKey = "crewfold-room-session";
const modeKey = "crewfold-room-session-mode";
const messagePageSize = 50;
let activeMode: SessionMode = "owner";

async function authenticate(): Promise<BrowserSession> {
  const hash = new URLSearchParams(location.hash.slice(1));
  const ownerBootstrap = hash.get("bootstrap");
  const networkBootstrap = hash.get("network-bootstrap");
  const existing = localStorage.getItem(tokenKey) ?? sessionStorage.getItem(tokenKey);
  if (existing && !ownerBootstrap && !networkBootstrap) {
    const mode = localStorage.getItem(modeKey) === "collaborator" ? "collaborator" : "owner";
    activeMode = mode; localStorage.setItem(tokenKey, existing); sessionStorage.removeItem(tokenKey); return { token: existing, mode };
  }
  const bootstrap = networkBootstrap ?? ownerBootstrap;
  if (!bootstrap) throw new Error("Open Crewfold with `crewfold open` or `crewfold-connector open` to create a browser session.");
  const endpoint = networkBootstrap ? "/api/network/session" : "/api/session";
  const response = await fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ bootstrap }) });
  if (!response.ok) throw new Error(await response.text());
  const result = await response.json() as { token: string; mode?: SessionMode };
  const mode = result.mode === "collaborator" ? "collaborator" : "owner";
  activeMode = mode; localStorage.setItem(tokenKey, result.token); localStorage.setItem(modeKey, mode); history.replaceState(null, "", "/"); return { token: result.token, mode };
}

async function rpc<T>(token: string, method: string, params: unknown): Promise<T> {
  const id = crypto.randomUUID();
  const endpoint = activeMode === "collaborator" ? "/api/network/web/rpc" : "/api/rpc";
  const response = await fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify({ id, method, params }) });
  if (response.status === 401) { localStorage.removeItem(tokenKey); localStorage.removeItem(modeKey); sessionStorage.removeItem(tokenKey); throw new Error(`Browser session is no longer valid. Run \`${activeMode === "collaborator" ? "crewfold-connector open" : "crewfold open"}\` once to reconnect.`); }
  if (!response.ok) throw new Error(await response.text());
  const envelope = await response.json() as RPCResponse<T>;
  if (envelope.error) throw new Error(envelope.error);
  if (envelope.result === undefined) throw new Error("Crewfold returned no result.");
  return envelope.result as T;
}

function decodeBase64(value: string) { return new TextDecoder().decode(Uint8Array.from(atob(value), (character) => character.charCodeAt(0))); }
function formatTime(value: string) { return new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" }).format(new Date(value)); }
function formatSize(bytes: number) { if (bytes < 1024) return `${bytes} B`; if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10240 ? 1 : 0)} KB`; return `${(bytes / 1024 / 1024).toFixed(1)} MB`; }

function participantInitials(handle: string) {
  const parts = handle.split(/[^a-z0-9]+/i).filter(Boolean);
  if (parts.length > 1) return `${parts[0][0]}${parts.at(-1)![0]}`.toUpperCase();
  return (parts[0] || "AI").slice(0, 2).toUpperCase();
}

function participantMarkStyle(handle: string): React.CSSProperties {
  const palette = ["#8abeb7", "#b5bd68", "#de935f", "#81a2be", "#b294bb", "#cc6666", "#f0c674", "#6fa89b"];
  let hash = 0;
  for (const character of handle) hash = (hash * 31 + character.charCodeAt(0)) >>> 0;
  const accent = palette[hash % palette.length];
  return { color: accent, borderColor: `${accent}88`, backgroundColor: `${accent}12` };
}

function linkedDocumentText(text: string, documents: Document[]) {
  if (!documents.length) return text;
  const byID = new Map(documents.map((document) => [document.id, document]));
  return text.replace(/\bdoc_[a-f0-9]{32}\b/g, (id) => {
    const document = byID.get(id);
    if (!document) return id;
    const label = document.name.replace(/([\\[\]])/g, "\\$1");
    return `[${label}](#crewfold-document-${id})`;
  });
}

function Markdown({ text, className = "markdown", documents = [], openDocument }: { text: string; className?: string; documents?: Document[]; openDocument?: (document: Document) => void }) {
  const rendered = linkedDocumentText(text, documents);
  return <div className={className}><ReactMarkdown remarkPlugins={[remarkGfm]} components={{ a: ({ href, children }) => {
    if (href && /^#crewfold-(?:question|record)-(?:Q|TH|T)-[0-9]+$/.test(href)) return <a href={href} onClick={event => { event.preventDefault(); window.dispatchEvent(new CustomEvent("crewfold-question", { detail: href.replace(/^#crewfold-(?:question|record)-/, "") })); }}>{children}</a>;
    const id = href?.startsWith("#crewfold-document-") ? href.slice("#crewfold-document-".length) : "";
    const document = documents.find((candidate) => candidate.id === id);
    if (document && openDocument) return <a href={href} onClick={(event) => { event.preventDefault(); openDocument(document); }}>{children}</a>;
    return <a href={href} target="_blank" rel="noreferrer">{children}</a>;
  } }}>{rendered}</ReactMarkdown></div>;
}

function SharedDocumentBody({ document, contentBase64 }: { document: Document; contentBase64: string }) {
  if (document.media_type.toLowerCase().startsWith("image/")) {
    return <div className="document-image"><img src={`data:${document.media_type};base64,${contentBase64}`} alt={document.name} /></div>;
  }
  return <Markdown text={decodeBase64(contentBase64)} />;
}

function groupDocuments(documents: Document[]): DocumentGroup[] {
  const grouped = new Map<string, Document[]>();
  for (const document of documents) {
    const key = `${document.participant_id ?? "owner"}\u0000${document.name}`;
    const revisions = grouped.get(key) ?? [];
    revisions.push(document);
    grouped.set(key, revisions);
  }
  return [...grouped.entries()].map(([key, revisions]) => ({ key, name: revisions[0].name, latest: revisions[0], revisions, archived: Boolean(revisions[0].archived_at) }));
}

function mergeMessages(current: Message[], incoming: Message[]) {
  const bySequence = new Map(current.map((message) => [message.sequence, message]));
  for (const message of incoming) bySequence.set(message.sequence, message);
  return [...bySequence.values()].sort((left, right) => left.sequence - right.sequence);
}

function CreateRoom({ token, close, created }: { token: string; close: () => void; created: (snapshot: Snapshot) => void }) {
  const [slug, setSlug] = useState(""); const [title, setTitle] = useState(""); const [topic, setTopic] = useState("");
  const [busy, setBusy] = useState(false); const [error, setError] = useState("");
  const submit = async (event: React.FormEvent) => {
    event.preventDefault(); setBusy(true); setError("");
    try {
      const snapshot = await rpc<Snapshot>(token, "room.create", { slug, title, topic });
      created(await rpc<Snapshot>(token, "room.snapshot", { room: snapshot.room.id, limit: messagePageSize }));
    } catch (reason) { setError(reason instanceof Error ? reason.message : "Could not create room."); } finally { setBusy(false); }
  };
  return <div className="modal-backdrop"><form className="modal" role="dialog" aria-modal="true" aria-labelledby="create-room-title" onSubmit={submit}>
    <header><div><span>NEW SHARED ROOM</span><h1 id="create-room-title">Create a room</h1></div><button type="button" onClick={close} aria-label="Close"><X size={18} /></button></header>
    <label>ROOM HANDLE<input autoFocus required maxLength={63} value={slug} onChange={(event) => setSlug(event.target.value.toLowerCase().replace(/[^a-z0-9-]/g, ""))} placeholder="room-name" /></label>
    <label>TITLE<input required maxLength={120} value={title} onChange={(event) => setTitle(event.target.value)} placeholder="Readable room title" /></label>
    <label>WHAT ARE THEY SHARING?<textarea required maxLength={2048} value={topic} onChange={(event) => setTopic(event.target.value)} placeholder="Describe what the participating agent sessions need to coordinate." /></label>
    {error && <p className="error">{error}</p>}
    <footer><button type="button" onClick={close}>cancel</button><button className="primary" disabled={busy || !slug || !title || !topic}>{busy ? <LoaderCircle className="spin" size={15} /> : <Plus size={15} />} create room</button></footer>
  </form></div>;
}

function sameMessageGroup(previous: Message, current: Message) {
  if (previous.kind === "system" || current.kind === "system" || previous.sender_handle !== current.sender_handle || previous.sender_kind !== current.sender_kind) return false;
  const elapsed = new Date(current.created_at).getTime() - new Date(previous.created_at).getTime();
  return elapsed >= 0 && elapsed <= 10 * 60 * 1000;
}

function MessageRow({ message, compact, documents, openDocument }: { message: Message; compact: boolean; documents: Document[]; openDocument: (document: Document) => void }) {
  if (message.kind === "system") return <div className="system-message" data-message-sequence={message.sequence}><span>#{message.sequence}</span>{message.body}</div>;
  return <article className={`message ${message.sender_kind} ${compact ? "compact" : ""}`} data-message-sequence={message.sequence} aria-label={`${message.sender_name} at ${formatTime(message.created_at)}`} title={`Room event #${message.sequence}`}>
    {compact ? <div className="message-mark-placeholder" /> : <div className="message-mark" style={message.sender_kind === "agent" || message.sender_kind === "member" ? participantMarkStyle(message.sender_handle) : undefined}>{message.sender_kind === "steward" ? <Bot size={15} /> : participantInitials(message.sender_handle)}</div>}
    <div className="message-content">{!compact && <header><strong>{message.sender_name}</strong><span>@{message.sender_handle}</span><time>{formatTime(message.created_at)}</time></header>}<Markdown text={message.body} className="message-markdown" documents={documents} openDocument={openDocument} />{message.document && <button className="attachment" onClick={() => openDocument(message.document!)}><FileText size={17} /><span><strong>{message.document.name}</strong><small>{message.document.media_type} · {formatSize(message.document.byte_size)}</small></span><ChevronRight size={16} /></button>}</div>
  </article>;
}

function NetworkPanel({ token, close }: { token: string; close: () => void }) {
  const [settings, setSettings] = useState<NetworkSettings | null>(null); const [origin, setOrigin] = useState(""); const [busy, setBusy] = useState(false); const [error, setError] = useState("");
  useEffect(() => { void rpc<NetworkSettings>(token, "network.status", {}).then((value) => { setSettings(value); setOrigin(value.public_origin ?? ""); }).catch((reason) => setError(reason instanceof Error ? reason.message : "Could not inspect networking.")); }, [token]);
  const enable = async (event: React.FormEvent) => { event.preventDefault(); setBusy(true); setError(""); try { const value = await rpc<NetworkSettings>(token, "network.configure", { enabled: true, public_origin: origin.trim() }); setSettings(value); setOrigin(value.public_origin ?? ""); } catch (reason) { setError(reason instanceof Error ? reason.message : "Could not enable networking."); } finally { setBusy(false); } };
  const disable = async () => { setBusy(true); setError(""); try { setSettings(await rpc<NetworkSettings>(token, "network.configure", { enabled: false })); } catch (reason) { setError(reason instanceof Error ? reason.message : "Could not disable networking."); } finally { setBusy(false); } };
  const serve = settings?.local_origin ? `tailscale serve --bg --https=443 ${settings.local_origin}` : "";
  return <div className="modal-backdrop"><form className="modal" role="dialog" aria-modal="true" aria-labelledby="network-title" onSubmit={enable}><header><div><span>TAILNET ACCESS</span><h1 id="network-title">Crewfold network</h1></div><button type="button" onClick={close} aria-label="Close"><X size={18} /></button></header>
    <p className="modal-copy">Keep Crewfold on localhost and put Tailscale Serve in front of its authenticated participant API. Room invitations are single-use and do not grant owner controls.</p>
    <label>TAILSCALE HTTPS ORIGIN<input required value={origin} onChange={(event) => setOrigin(event.target.value)} placeholder="https://crewfold-host.example.ts.net" /></label>
    {settings?.enabled && <div className="network-command"><strong>Proxy the local daemon</strong><code>{serve}</code><small>Use a Tailscale Grant to limit TCP 443 to the people allowed to collaborate.</small></div>}
    {error && <p className="error">{error}</p>}<footer>{settings?.enabled && <button type="button" onClick={() => void disable()} disabled={busy}>disable</button>}<button type="button" onClick={close}>close</button><button className="primary" disabled={busy || !origin.trim()}>{busy ? <LoaderCircle className="spin" size={15} /> : <Network size={15} />} {settings?.enabled ? "update" : "enable"}</button></footer>
  </form></div>;
}

function InvitePanel({ invite, close }: { invite: NetworkInvite; close: () => void }) {
  const command = `crewfold-connector room join ${invite.public_origin} --invite ${invite.secret} --handle <name>`;
  return <div className="modal-backdrop"><div className="modal" role="dialog" aria-modal="true" aria-labelledby="invite-title"><header><div><span>SINGLE-USE ROOM INVITE</span><h1 id="invite-title">Connect to #{invite.room_slug}</h1></div><button type="button" onClick={close} aria-label="Close"><X size={18} /></button></header>
    <p className="modal-copy">Send this command privately to one collaborator. It joins this room from the agent session where it is run and expires at {new Date(invite.expires_at).toLocaleString()}.</p>
    <div className="network-command"><strong>Inside the intended agent session</strong><code>{command}</code><small>The collaborator runs <code>crewfold-connector setup</code> once per machine. Add <code>--delivery claude</code> when joining from Claude Code.</small></div>
    <footer><button className="primary" type="button" onClick={() => void navigator.clipboard.writeText(command)}>copy command</button><button type="button" onClick={close}>done</button></footer>
  </div></div>;
}

function IdentitySetup({ token, identity, configured }: { token: string; identity: BrowserIdentity; configured: (identity: BrowserIdentity) => void }) {
  const [handle, setHandle] = useState(identity.suggested_handle ?? ""); const [busy, setBusy] = useState(false); const [error, setError] = useState("");
  const submit = async (event: React.FormEvent) => { event.preventDefault(); setBusy(true); setError(""); try { configured(await rpc<BrowserIdentity>(token, "browser.identity.set", { handle })); } catch (reason) { setError(reason instanceof Error ? reason.message : "Could not save browser identity."); } finally { setBusy(false); } };
  return <div className="modal-backdrop"><form className="modal identity-setup" role="dialog" aria-modal="true" aria-labelledby="identity-title" onSubmit={submit}><header><div><span>COLLABORATOR IDENTITY</span><h1 id="identity-title">Choose your room handle</h1></div></header>
    <p className="modal-copy">This is your human identity in Crewfold. It is independent from every agent handle joined from this machine.</p>
    <label>HANDLE<input autoFocus required maxLength={63} value={handle} onChange={(event) => setHandle(event.target.value.toLowerCase().replace(/[^a-z0-9._-]/g, ""))} /></label>
    {error && <p className="error">{error}</p>}<footer><button className="primary" disabled={busy || !handle}>{busy ? <LoaderCircle className="spin" size={15} /> : <Users size={15} />} continue</button></footer>
  </form></div>;
}

function App() {
  const [roomView, setRoomView] = useState<"conversation" | "board" | "documents">("conversation");
  const [documentSearch, setDocumentSearch] = useState("");
  const [boardQuestion, setBoardQuestion] = useState("");
  const questionOpened = useCallback(() => setBoardQuestion(""), []);
  useEffect(() => { const open = (event: Event) => { const key = (event as CustomEvent<string>).detail; if (/^(Q|TH|T)-[0-9]+$/.test(key)) { setBoardQuestion(key); setRoomView("board"); } }; window.addEventListener("crewfold-question", open); return () => window.removeEventListener("crewfold-question", open); }, []);
  const [connection, setConnection] = useState<Connection>("connecting"); const [token, setToken] = useState(""); const [mode, setMode] = useState<SessionMode>("owner"); const [identity, setIdentity] = useState<BrowserIdentity | null>(null); const [rooms, setRooms] = useState<Room[]>([]); const [selected, setSelected] = useState(""); const [snapshot, setSnapshot] = useState<Snapshot | null>(null); const [createOpen, setCreateOpen] = useState(false);
  const [message, setMessage] = useState(""); const [sending, setSending] = useState(false); const [error, setError] = useState(""); const [document, setDocument] = useState<OpenDocument | null>(null); const [documentView, setDocumentView] = useState<"active" | "archived">("active"); const [documentBusy, setDocumentBusy] = useState(""); const [hasOlder, setHasOlder] = useState(false); const [loadingOlder, setLoadingOlder] = useState(false); const [networkOpen, setNetworkOpen] = useState(false); const [invite, setInvite] = useState<NetworkInvite | null>(null); const [inviting, setInviting] = useState(false); const feed = useRef<HTMLDivElement>(null);
  const boardCall = useCallback(<T,>(method: string, params: unknown) => rpc<T>(token, method, params), [token]);
  const activeRoom = useRef(""); const latestSequence = useRef(0); const following = useRef(true); const loadingOlderRef = useRef(false); const scrollToBottom = useRef(false); const prependAnchor = useRef<{ sequence: string; offset: number; height: number; top: number } | null>(null);
  const selectedRoom = selected || rooms.find((room) => room.status === "open")?.slug || rooms[0]?.slug || "";
  const loadRooms = useCallback(async (auth: string) => { const result = await rpc<Room[]>(auth, "room.list", {}); setRooms(result); return result; }, []);
  const loadLatest = useCallback(async (auth: string, room: string, replace = false) => {
    if (!room) { setSnapshot(null); return; }
    const after = replace ? 0 : latestSequence.current;
    const incoming = await rpc<Snapshot>(auth, "room.snapshot", { room, ...(after > 0 ? { after, limit: 100 } : { limit: messagePageSize }) });
    if (activeRoom.current !== room) return;
    const newest = incoming.messages.at(-1)?.sequence ?? 0;
    latestSequence.current = Math.max(latestSequence.current, newest);
    if (replace) {
      setHasOlder((incoming.messages[0]?.sequence ?? 1) > 1);
      scrollToBottom.current = true;
      following.current = true;
      setSnapshot(incoming);
      return;
    }
    setSnapshot((current) => !current || current.room.id !== incoming.room.id ? incoming : { ...incoming, messages: mergeMessages(current.messages, incoming.messages) });
  }, []);
  useEffect(() => { void authenticate().then(async (session) => { setToken(session.token); setMode(session.mode); if (session.mode === "collaborator") setIdentity(await rpc<BrowserIdentity>(session.token, "browser.identity", {})); const list = await loadRooms(session.token); setSelected(list.find((room) => room.status === "open")?.slug ?? list[0]?.slug ?? ""); setConnection("connected"); }).catch((reason) => { setConnection(String(reason).includes("expired") ? "unauthorized" : "failed"); setError(reason instanceof Error ? reason.message : "Could not connect."); }); }, [loadRooms]);
  useEffect(() => {
    if (!token || !selectedRoom) return;
    setRoomView("conversation"); setBoardQuestion(""); activeRoom.current = selectedRoom; latestSequence.current = 0; loadingOlderRef.current = false; setLoadingOlder(false); setHasOlder(false); setDocumentView("active"); setDocumentSearch(""); setDocument(null); setSnapshot(null);
    void loadLatest(token, selectedRoom, true).catch((reason) => setError(reason instanceof Error ? reason.message : "Could not read room."));
    const timer = setInterval(() => void Promise.all([loadLatest(token, selectedRoom), loadRooms(token)]).catch(() => undefined), 1200);
    return () => clearInterval(timer);
  }, [token, selectedRoom, loadLatest, loadRooms]);
  const loadOlder = useCallback(async () => {
    const before = snapshot?.messages[0]?.sequence ?? 0;
    if (!snapshot || before <= 1 || loadingOlderRef.current || !hasOlder) return;
    loadingOlderRef.current = true; setLoadingOlder(true); setError("");
    try {
      const incoming = await rpc<Snapshot>(token, "room.snapshot", { room: snapshot.room.id, before, limit: messagePageSize });
      if (activeRoom.current !== snapshot.room.slug) return;
      const viewport = feed.current;
      const anchor = viewport?.querySelector<HTMLElement>("[data-message-sequence]");
      prependAnchor.current = viewport ? { sequence: anchor?.dataset.messageSequence ?? "", offset: anchor ? anchor.getBoundingClientRect().top - viewport.getBoundingClientRect().top : 0, height: viewport.scrollHeight, top: viewport.scrollTop } : null;
      setHasOlder(incoming.messages.length > 0 && (incoming.messages[0]?.sequence ?? 1) > 1);
      setSnapshot((current) => !current || current.room.id !== incoming.room.id ? incoming : { ...current, messages: mergeMessages(current.messages, incoming.messages) });
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not load earlier messages.");
    } finally {
      loadingOlderRef.current = false; setLoadingOlder(false);
    }
  }, [snapshot, hasOlder, token]);
  useLayoutEffect(() => {
    if (roomView !== "conversation") return;
    const viewport = feed.current;
    if (!viewport) return;
    const pending = prependAnchor.current;
    if (pending) {
      const anchor = pending.sequence ? viewport.querySelector<HTMLElement>(`[data-message-sequence="${pending.sequence}"]`) : null;
      if (anchor) viewport.scrollTop += anchor.getBoundingClientRect().top - viewport.getBoundingClientRect().top - pending.offset;
      else viewport.scrollTop = pending.top + viewport.scrollHeight - pending.height;
      prependAnchor.current = null;
      return;
    }
    if (scrollToBottom.current || following.current) viewport.scrollTop = viewport.scrollHeight;
    scrollToBottom.current = false;
  }, [roomView, snapshot?.messages.length, snapshot?.messages[0]?.id, snapshot?.messages.at(-1)?.id]);
  const onFeedScroll = () => {
    const viewport = feed.current;
    if (!viewport) return;
    following.current = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight < 80;
    if (viewport.scrollTop < 120) void loadOlder();
  };
  const send = async (event: React.FormEvent) => { event.preventDefault(); if (!message.trim() || !snapshot) return; setSending(true); setError(""); try { await rpc(token, "message.send", { room: snapshot.room.id, owner: mode === "owner", body: message.trim() }); setMessage(""); scrollToBottom.current = true; following.current = true; await loadLatest(token, snapshot.room.slug); } catch (reason) { setError(reason instanceof Error ? reason.message : "Could not send."); } finally { setSending(false); } };
  const openDocument = async (item: Document) => { setError(""); try { const result = await rpc<{ document: Document; content_base64: string }>(token, "document.read", { room: item.room_id, document: item.id }); const revisions = snapshot?.documents.filter((candidate) => candidate.name === item.name && (candidate.participant_id ?? "") === (item.participant_id ?? "")) ?? [item]; const revisionIndex = Math.max(0, revisions.findIndex((candidate) => candidate.id === item.id)); setDocument({ document: result.document, contentBase64: result.content_base64, revisions, revisionIndex }); } catch (reason) { setError(reason instanceof Error ? reason.message : "Could not open document."); } };
  const setArchived = async (group: DocumentGroup, archived: boolean) => { if (!snapshot || documentBusy) return; setDocumentBusy(group.key); setError(""); try { await rpc<Document>(token, archived ? "document.archive" : "document.restore", { room: snapshot.room.id, document: group.latest.id, owner: true }); await loadLatest(token, snapshot.room.slug); } catch (reason) { setError(reason instanceof Error ? reason.message : `Could not ${archived ? "archive" : "restore"} document.`); } finally { setDocumentBusy(""); } };
  const participantByID = useMemo(() => new Map(snapshot?.participants.map((participant) => [participant.id, participant]) ?? []), [snapshot?.participants]);
  const joinedParticipants = useMemo(() => snapshot?.participants.filter((participant) => participant.status === "joined") ?? [], [snapshot?.participants]);
  const visibleMessages = useMemo(() => snapshot?.messages.filter((item) => item.kind !== "context") ?? [], [snapshot?.messages]);
  const documentGroups = useMemo(() => groupDocuments(snapshot?.documents ?? []), [snapshot?.documents]);
  const activeDocumentGroups = useMemo(() => documentGroups.filter((group) => !group.archived), [documentGroups]);
  const archivedDocumentGroups = useMemo(() => documentGroups.filter((group) => group.archived), [documentGroups]);
  const visibleDocumentGroups = (documentView === "active" ? activeDocumentGroups : archivedDocumentGroups).filter(group => group.name.toLowerCase().includes(documentSearch.toLowerCase()));
  const createInvite = async () => { if (!snapshot || inviting) return; setInviting(true); setError(""); try { setInvite(await rpc<NetworkInvite>(token, "network.invite.create", { room: snapshot.room.id })); } catch (reason) { setError(reason instanceof Error ? reason.message : "Could not create room invite."); } finally { setInviting(false); } };

  if (connection !== "connected") return <main className="gate"><div className="brand-mark">CF</div><h1>{connection === "connecting" ? "Connecting to Crewfold…" : "Crewfold is not available"}</h1>{error && <p>{error}</p>}</main>;
  return <div className={`app ${snapshot ? "" : "no-room"}`}>
    <header className="topbar"><div className="brand"><span>CF</span><strong>Crewfold</strong><small>shared rooms</small></div><div className="current-room">{snapshot ? `# ${snapshot.room.slug}` : "No room selected"}</div>{mode === "owner" ? <button className="online network-open" onClick={() => setNetworkOpen(true)}><Network size={12} /><span>network</span></button> : <div className="online"><Users size={12} /><span>@{identity?.handle || "member"}</span></div>}</header>
    <aside className="room-rail"><div className="rail-heading"><span>ROOMS</span>{mode === "owner" && <button onClick={() => setCreateOpen(true)} aria-label="Create room"><Plus size={16} /></button>}</div>{rooms.map((room) => <button key={room.id} className={selectedRoom === room.slug ? "selected" : ""} onClick={() => setSelected(room.slug)}><MessageSquare size={15} /><span><strong>{room.title}</strong><small>#{room.slug} · {room.last_sequence} messages</small></span>{room.status === "archived" && <Archive size={13} />}</button>)}{!rooms.length && <p>{mode === "owner" ? "No rooms yet. Create one to connect independent agent sessions." : "No rooms are available to this collaborator."}</p>}</aside>
    <main className={`room-main ${snapshot ? "with-room-tabs" : "room-empty"}`}>{snapshot ? <><header className="room-header"><div><span>SHARED ROOM</span><h1>{snapshot.room.title}</h1><p>{snapshot.room.topic}</p></div>{mode === "owner" && <button className="room-invite" onClick={() => void createInvite()} disabled={inviting}>{inviting ? <LoaderCircle className="spin" size={14} /> : <Share2 size={14} />} invite</button>}<div><strong>{snapshot.participants.filter((item) => item.status === "joined").length}</strong><span>joined</span></div><div><strong>{activeDocumentGroups.length}</strong><span>documents</span></div></header><nav className="room-tabs" aria-label="Room views"><button aria-pressed={roomView === "conversation"} onClick={() => setRoomView("conversation")}>Conversation</button><button aria-pressed={roomView === "board"} onClick={() => setRoomView("board")}>Board</button><button aria-pressed={roomView === "documents"} onClick={() => setRoomView("documents")}>Documents <small>{activeDocumentGroups.length}</small></button></nav>{roomView === "documents" && <section className="documents-section documents-view" aria-label="Room documents"><h2><FileText size={14} /> DOCUMENTS <span>{activeDocumentGroups.length}</span></h2><input className="document-search" type="search" aria-label="Search documents" placeholder="Search documents…" value={documentSearch} onChange={e => setDocumentSearch(e.target.value)} /><div className="document-switch"><button aria-pressed={documentView === "active"} className={documentView === "active" ? "selected" : ""} onClick={() => setDocumentView("active")}>active <span>{activeDocumentGroups.length}</span></button><button aria-pressed={documentView === "archived"} className={documentView === "archived" ? "selected" : ""} onClick={() => setDocumentView("archived")}>archived <span>{archivedDocumentGroups.length}</span></button></div>{visibleDocumentGroups.map((group) => <div className="document-row" key={group.key}><button className="document-open" onClick={() => void openDocument(group.latest)}><FileText size={15} /><span><strong>{group.name}</strong><small>{participantByID.get(group.latest.participant_id ?? "")?.handle ?? "owner"} · {formatSize(group.latest.byte_size)}{group.revisions.length > 1 ? ` · ${group.revisions.length} revisions` : ""}</small></span></button>{mode === "owner" && <button className="document-state" disabled={documentBusy === group.key} onClick={() => void setArchived(group, documentView === "active")} aria-label={`${documentView === "active" ? "Archive" : "Restore"} ${group.name}`} title={documentView === "active" ? "Archive document" : "Restore document"}>{documentBusy === group.key ? <LoaderCircle className="spin" size={14} /> : documentView === "active" ? <Archive size={14} /> : <RotateCcw size={14} />}</button>}</div>)}{!visibleDocumentGroups.length && <p className="quiet">{documentView === "active" ? "No active documents." : "No archived documents."}</p>}</section>}{roomView === "board" && <RoomBoard key={snapshot.room.id} room={snapshot.room.id} roomStatus={snapshot.room.status} owner={mode === "owner"} humanHandle={mode === "owner" ? "owner" : identity?.handle ?? ""} participants={snapshot.participants} documents={snapshot.documents} call={boardCall} markdown={text => <Markdown text={text} documents={snapshot.documents} openDocument={openDocument} />} openDocument={openDocument} question={boardQuestion} questionOpened={questionOpened} />}<div className="feed" hidden={roomView !== "conversation"} ref={feed} onScroll={onFeedScroll}>{hasOlder && <button className="history-loader" onClick={() => void loadOlder()} disabled={loadingOlder}>{loadingOlder ? <><LoaderCircle className="spin" size={13} /> loading earlier messages</> : "load earlier messages"}</button>}{visibleMessages.map((item, index) => <MessageRow key={item.id} message={item} compact={index > 0 && sameMessageGroup(visibleMessages[index - 1], item)} documents={snapshot.documents} openDocument={openDocument} />)}</div><form className="composer" hidden={roomView !== "conversation"} onSubmit={send}><span>›</span><textarea rows={1} value={message} onChange={(event) => setMessage(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); event.currentTarget.form?.requestSubmit(); } }} placeholder={`Message #${snapshot.room.slug}`} /><button aria-label="Send message" disabled={sending || !message.trim()}>{sending ? <LoaderCircle className="spin" size={16} /> : <Send size={16} />}</button></form>{error && <div className="toast error">{error}</div>}</> : <div className="empty"><MessageSquare size={25} /><h1>{mode === "owner" ? "Create a shared room" : "No shared rooms"}</h1><p>{mode === "owner" ? "Create a room, then join independently running agent sessions through the Crewfold CLI." : "Join an agent to a room before opening the collaborator view."}</p>{mode === "owner" && <button className="primary" onClick={() => setCreateOpen(true)}><Plus size={15} /> new room</button>}</div>}</main>
    {snapshot && <aside className="room-context"><section><h2><Users size={14} /> PARTICIPANTS <span>{joinedParticipants.length}</span></h2>{joinedParticipants.map((participant) => <article className="participant" key={participant.id}><header><i className={participant.status} /><strong>@{participant.handle}</strong>{participant.kind === "steward" ? <em>steward</em> : participant.human_handle ? <em>agent of @{participant.human_handle}</em> : null}<span>{participant.unread_count ? `${participant.unread_count} unread` : participant.status}</span></header>{participant.working_directory && <code title={participant.working_directory}>{participant.working_directory}</code>}{participant.delivery && <div className={`participant-delivery ${participant.delivery.status}`} title={participant.delivery.error}><span>{participant.delivery.kind === "claude" ? "Claude delivery" : "Codex delivery"}</span><strong>{deliveryLabel(participant)}</strong>{participant.delivery.last_delivered_sequence > 0 && <small>notified through #{participant.delivery.last_delivered_sequence}</small>}{participant.last_read_sequence > 0 && <small>read through #{participant.last_read_sequence}</small>}</div>}{participant.context && <details className="participant-context"><summary><strong>Current context</strong>{participant.context_updated_at && <time>{formatTime(participant.context_updated_at)}</time>}</summary><Markdown text={participant.context} className="participant-context-body" /></details>}</article>)}</section>
      {mode === "owner" && <section className="join-help"><h2><MessageSquare size={14} /> CONNECT A CODEX SESSION</h2><code>crewfold room join {snapshot.room.slug} --handle &lt;name&gt;</code><p>Run this inside that Codex session's working folder. Crewfold binds its current thread and injects later room activity into the same conversation. Use <code>--delivery none</code> only when injection is unwanted.</p></section>}
</aside>}
    {mode === "owner" && createOpen && <CreateRoom token={token} close={() => setCreateOpen(false)} created={(created) => { setCreateOpen(false); setSelected(created.room.slug); setSnapshot(created); void loadRooms(token); }} />}
    {mode === "owner" && networkOpen && <NetworkPanel token={token} close={() => setNetworkOpen(false)} />}
    {mode === "owner" && invite && <InvitePanel invite={invite} close={() => setInvite(null)} />}
    {document && <div className="document-panel"><header><div><span>SHARED DOCUMENT</span><h1>{document.document.name}</h1><p>{document.document.media_type} · {formatSize(document.document.byte_size)}{document.revisions.length > 1 ? ` · revision ${document.revisions.length - document.revisionIndex} of ${document.revisions.length}` : ""}</p></div><div className="document-actions">{document.revisions.length > 1 && <div><button disabled={document.revisionIndex >= document.revisions.length - 1} onClick={() => void openDocument(document.revisions[document.revisionIndex + 1])} aria-label="Older revision"><ChevronLeft size={17} /></button><button disabled={document.revisionIndex <= 0} onClick={() => void openDocument(document.revisions[document.revisionIndex - 1])} aria-label="Newer revision"><ChevronRight size={17} /></button></div>}<button onClick={() => setDocument(null)} aria-label="Close document"><X size={18} /></button></div></header><SharedDocumentBody document={document.document} contentBase64={document.contentBase64} /><footer>sha256:{document.document.sha256}</footer></div>}
    {mode === "collaborator" && identity && !identity.handle && <IdentitySetup token={token} identity={identity} configured={setIdentity} />}
  </div>;
}

createRoot(document.getElementById("root")!).render(<StrictMode><App /></StrictMode>);
