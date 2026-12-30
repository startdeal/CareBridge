// Internal messages between members of the team. Separate from tickets, notes and anything a customer sees.
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { NavLink, useNavigate, useParams, useSearchParams } from 'react-router';
import { useInfiniteQuery } from '@tanstack/react-query';
import { Ban, ChevronLeft, CornerUpLeft, EllipsisVertical, Lock, Megaphone, MessagesSquare, Pencil, Send, SquarePen, Trash2, UserPlus, Users as UsersIcon, X } from 'lucide-react';
import { MESSAGE_AUDIENCE_LABEL, MESSAGE_AUDIENCES, MESSAGE_MAX, type MessageAudience } from '@sscc/shared';
import { api, ApiError, queryClient, useAction, useGet, withQuery, type ChatMessage, type Colleague, type Conversation, type ConversationKind, type ConversationRow, type FileInfo, type FoundMessage, type Member, type Page } from '../api.ts';
import { FileList, FilePicker, withFiles } from '../components/Files.tsx';
import { useDismiss } from '../Layout.tsx';
import { useLive } from '../live.ts';
import { useCan, useMe } from '../session.tsx';
import { Ago, Avatar, Button, cx, Dialog, Empty, ErrorState, Field, fmtTime, FormDialog, Load, Loading, SearchBox, Tag, useConfirm } from '../ui.tsx';

/** Sent with each new message, so sending it again after a lost answer does not add it twice. */
const newId = () => [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');
/** What is typed but not sent, kept while moving between conversations (until the page is closed). */
const drafts = new Map<string, string>();
/** A bulk message being answered, by the direct conversation the answer is written in, until it is sent or cancelled or that conversation is left. */
const bulkReplies = new Map<string, ChatMessage>();
const fileUrl = (f: FileInfo) => `/api/messages/files/${f.id}`;
const filesText = (n: number) => (n === 1 ? '1 file' : `${n} files`);
const DELETED = 'This message was deleted';
/** One line for a message in the list or in a reply. */
const brief = (m: { body: string; files: number; deleted: boolean }) => (m.deleted ? DELETED : m.body || filesText(m.files));

const KIND_ICON = { GROUP: UsersIcon, ANNOUNCEMENT: Megaphone };
function Mark({ kind, name, size = 36 }: { kind: ConversationKind; name: string; size?: number }) {
  if (kind === 'DIRECT') return <Avatar name={name} size={size} />;
  const Icon = KIND_ICON[kind];
  return <span aria-hidden className="grid shrink-0 place-items-center rounded-full bg-sunken text-muted" style={{ width: size, height: size }}><Icon size={size * 0.47} strokeWidth={1.7} /></span>;
}

/** Opens the conversation with one person, new or not. */
function useOpenDirect(onOpen?: (id: string) => void) {
  const go = useNavigate();
  return useAction((userId: string) => api.post<{ id: string }>('/messages/direct', { userId }), { onDone: ({ id }) => { onOpen?.(id); void go(`/messages/${id}`); } });
}

export function Messages() {
  const { id } = useParams();
  const can = useCan();
  const [dialog, setDialog] = useState<'direct' | 'group' | 'bulk' | null>(null);
  const [q, setQ] = useState('');
  const close = () => setDialog(null);
  const bulk = can('messages.bulk');
  return (
    // As tall as the window leaves, so the list and the conversation scroll on their own and the message box stays in view.
    <div className="grid h-[calc(100dvh-193px)] min-h-[400px] lg:h-[calc(100dvh-137px)] lg:grid-cols-[320px_minmax(0,1fr)]">
      <aside className={cx('flex min-h-0 min-w-0 flex-col lg:border-r lg:border-line lg:pr-5', id && 'max-lg:hidden')}>
        <header className="mb-3 flex items-center justify-between gap-2"><h1>Messages</h1><Button kind="primary" sm icon={SquarePen} onClick={() => setDialog('direct')}>New message</Button></header>
        {bulk && <div className="mb-3 grid grid-cols-2 gap-2"><Button sm icon={UsersIcon} onClick={() => setDialog('group')}>New group</Button><Button sm icon={Megaphone} onClick={() => setDialog('bulk')}>Bulk message</Button></div>}
        <SearchBox value={q} onChange={setQ} placeholder="Search people and messages" className="mb-2" />
        <div className="min-h-0 flex-1 overflow-y-auto"><ConversationList key={q} q={q} />{q.trim().length >= 2 && <Found q={q.trim()} />}</div>
      </aside>
      <section aria-label="Conversation" className={cx('flex min-h-0 min-w-0 flex-col lg:pl-6', !id && 'max-lg:hidden')}>
        {id ? <Thread key={id} id={id} /> : <div className="m-auto"><Empty icon={MessagesSquare} title="Choose a conversation">Messages here stay inside your team. Customers never see them.</Empty></div>}
      </section>
      {dialog === 'direct' && <NewDirect onClose={close} />}
      {dialog === 'group' && bulk && <NewGroup onClose={close} />}
      {dialog === 'bulk' && bulk && <BulkMessage onClose={close} />}
    </div>
  );
}

// ---------- List ----------
const PAGE = 30;
function ConversationList({ q }: { q: string }) {
  const [size, setSize] = useState(PAGE);
  const list = useGet<Page<ConversationRow>>(withQuery('/messages/conversations', { q: q.trim(), pageSize: size }), { keep: true, poll: useLive() ? undefined : 20_000 });
  return (
    <Load q={list}>{(d) => !d.items.length ? (q ? <p className="px-2 py-3 text-sm text-muted">No person or group has this in the name.</p> : <Empty icon={MessagesSquare} title="No messages yet">Start with New message.</Empty>) : <>
      <ul>{d.items.map((c) => (
        <li key={c.id}>
          <NavLink to={`/messages/${c.id}`} className="flex gap-3 rounded-md px-2 py-2.5 hover:bg-hover aria-[current=page]:bg-accent-soft">
            <Mark kind={c.kind} name={c.title} />
            <span className="min-w-0 flex-1">
              <span className="flex items-baseline gap-2"><span className={cx('min-w-0 flex-1 truncate', c.unread ? 'font-semibold' : 'font-medium')}>{c.title}</span><Ago d={c.lastMessageAt} className="shrink-0 text-xs text-muted" /></span>
              <span className="flex items-center gap-2"><span className={cx('min-w-0 flex-1 truncate text-sm', c.unread ? 'text-ink' : 'text-muted')}>{c.last ? `${c.last.mine ? 'You: ' : c.kind === 'GROUP' ? `${c.last.sender}: ` : ''}${brief(c.last)}` : 'No messages yet'}</span>
                {c.unread > 0 && <span className="num shrink-0 rounded-full bg-primary px-1.5 text-[11px] leading-[18px] font-semibold text-on-primary">{c.unread > 99 ? '99+' : c.unread}<span className="sr-only"> unread</span></span>}</span>
            </span>
          </NavLink>
        </li>
      ))}</ul>
      {d.total > d.items.length && size < 100 && <button className="link w-full py-3 text-sm" onClick={() => setSize(Math.min(100, size + PAGE))}>Show more conversations</button>}
      {d.total > 100 && size >= 100 && <p className="py-3 text-center text-sm text-muted">Search to find older conversations.</p>}
    </>}</Load>
  );
}

function Found({ q }: { q: string }) {
  const r = useGet<FoundMessage[]>(withQuery('/messages/search', { q }), { keep: true });
  return (
    <div className="mt-4">
      <h2 className="px-2 text-sm">In messages</h2>
      <Load q={r} rows={3}>{(l) => !l.length ? <p className="px-2 py-3 text-sm text-muted">No message contains “{q}”.</p> : (
        <ul>{l.map((m) => (
          <li key={m.id}><NavLink to={`/messages/${m.conversation.id}?at=${m.seq}`} className="block rounded-md px-2 py-2.5 hover:bg-hover">
            <span className="flex items-baseline gap-2"><span className="min-w-0 flex-1 truncate font-medium">{m.conversation.title}</span><Ago d={m.createdAt} className="shrink-0 text-xs text-muted" /></span>
            <span className="line-clamp-2 text-sm break-words text-muted">{m.mine ? 'You' : m.sender}: {m.body || m.files.join(', ')}</span>
          </NavLink></li>
        ))}</ul>
      )}</Load>
    </div>
  );
}

// ---------- One conversation ----------
const useVisible = () => {
  const [v, set] = useState(!document.hidden);
  useEffect(() => { const f = () => set(!document.hidden); document.addEventListener('visibilitychange', f); return () => document.removeEventListener('visibilitychange', f); }, []);
  return v;
};

function Thread({ id }: { id: string }) {
  const live = useLive(), visible = useVisible();
  const [sp, setSp] = useSearchParams();
  const at = /^\d{1,9}$/.test(sp.get('at') ?? '') ? Number(sp.get('at')) : null; // a message opened from the search
  const poll = live ? undefined : 10_000;
  const conv = useGet<Conversation>(`/messages/conversations/${id}`, { poll });
  const url = `/messages/conversations/${id}/messages`;
  const pages = useInfiniteQuery({
    queryKey: [url], initialPageParam: 0, refetchInterval: poll,
    queryFn: ({ pageParam }) => api.get<{ items: ChatMessage[]; more: boolean }>(withQuery(url, { before: pageParam || undefined })),
    getNextPageParam: (last) => (last.more ? last.items.at(-1)!.seq : undefined),
  });
  const found = useGet<{ items: ChatMessage[] }>(at ? withQuery(url, { around: at }) : null);
  const [replyTo, setReply] = useState<ChatMessage | null>(bulkReplies.get(id) ?? null);
  const setReplyTo = (m: ChatMessage | null) => { bulkReplies.delete(id); setReply(m); };
  useEffect(() => () => { bulkReplies.delete(id); }, [id]);
  const [panel, setPanel] = useState<'members' | ChatMessage | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const latest = useCallback(() => { setSp({}, { replace: true }); box.current?.scrollTo({ top: 0 }); }, [setSp]);

  // Read as soon as it is on screen: up to the newest message that is loaded, never further.
  const newest = pages.data ? pages.data.pages[0]!.items[0]?.seq ?? 0 : null;
  const told = useRef(-1);
  useEffect(() => {
    if (newest === null || at || !visible || told.current >= newest) return;
    const was = told.current;
    told.current = newest;
    api.post(`/messages/conversations/${id}/read`, { seq: newest })
      .then(() => { if (!live) void queryClient.invalidateQueries({ predicate: (q) => typeof q.queryKey[0] === 'string' && /^\/(messages\/(unread-count|conversations(\?|$))|notifications)/.test(q.queryKey[0]) }); })
      .catch(() => { told.current = was; });
  }, [id, newest, at, visible, live]);

  // Taken out of the group, or not theirs: nothing of it stays on screen.
  const gone = [conv.error, pages.error].find((e) => e instanceof ApiError && e.status === 404);
  if (gone) return <div className="m-auto"><Empty icon={Lock} title="You can't open this conversation">It does not exist, or you are no longer in it.</Empty></div>;
  if (!conv.data || !pages.data) { const e = conv.error ?? pages.error; return e ? <ErrorState error={e} retry={() => { void conv.refetch(); void pages.refetch(); }} /> : <Loading />; }
  const c = conv.data, shown = (at ? found.data?.items ?? [] : pages.data.pages.flatMap((p) => p.items)).toReversed();
  const count = c.members?.length ?? 0;
  const answering = replyTo && !shown.find((m) => m.id === replyTo.id)?.deleted ? replyTo : null; // deleted while a reply was being written
  return (
    <>
      <header className="flex shrink-0 items-center gap-3 border-b border-line pb-3">
        <NavLink to="/messages" className="btn btn-ghost btn-sm btn-icon -ml-2 lg:hidden" aria-label="All conversations"><ChevronLeft size={16} /></NavLink>
        <Mark kind={c.kind} name={c.title} />
        <div className="min-w-0 flex-1">
          <h2 className="truncate">{c.title}</h2>
          <p className="truncate text-sm text-muted">{c.kind === 'DIRECT' ? `${c.person?.role ?? ''}${c.person && !c.person.isActive ? ' · Account deactivated' : ''}` : c.kind === 'GROUP' ? `Group · ${count} ${count === 1 ? 'member' : 'members'}` : `Bulk message from ${c.createdBy.name} to ${c.audience === 'SELECTED' ? 'selected people' : MESSAGE_AUDIENCE_LABEL[c.audience!].toLowerCase()}`}</p>
        </div>
        {c.kind === 'GROUP' && <Button sm icon={UsersIcon} onClick={() => setPanel('members')}>{c.canManage ? 'Manage group' : 'Members'}</Button>}
      </header>
      {at !== null && <p className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-line bg-sunken px-3 py-2 text-sm">Showing messages around the one you found.<button className="link" onClick={latest}>Go to the latest messages</button></p>}
      {/* Reversed, with one child: the browser keeps it at the newest message, and in place when older ones are added above. */}
      <div ref={box} role="log" aria-label={`Messages in ${c.title}`} tabIndex={0} className="flex min-h-0 flex-1 flex-col-reverse overflow-y-auto focus-visible:outline-offset-[-2px]">
        <div className="mt-auto py-4 pr-2">
          {!at && pages.hasNextPage && <div className="mb-3 text-center"><Button sm kind="ghost" busy={pages.isFetchingNextPage} onClick={() => void pages.fetchNextPage()}>Show earlier messages</Button></div>}
          {at && found.error ? <ErrorState error={found.error} /> : at && !found.data ? <Loading rows={4} /> : null}
          {!shown.length && !at && <p className="py-6 text-center text-muted">{c.canPost ? 'No messages yet. Write the first one below.' : 'No messages yet.'}</p>}
          <ol>{shown.map((m, i) => <Bubble key={m.id} m={m} prev={shown[i - 1]} c={c} target={m.seq === at} onReply={c.canPost && !m.deleted ? () => setReplyTo(m) : undefined} onReaders={() => setPanel(m)} />)}</ol>
        </div>
      </div>
      {c.canPost ? <Composer c={c} replyTo={answering} onCancelReply={() => setReplyTo(null)} onSent={() => { setReplyTo(null); latest(); }} /> : <CannotPost c={c} last={pages.data.pages.flatMap((p) => p.items).find((m) => !m.deleted)} />}
      {panel === 'members' && <GroupPanel c={c} onClose={() => setPanel(null)} />}
      {panel && panel !== 'members' && <Readers id={id} m={panel} onClose={() => setPanel(null)} />}
    </>
  );
}

const clock = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
const day = new Intl.DateTimeFormat(undefined, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
const sameDay = (a: string, b: string) => new Date(a).toDateString() === new Date(b).toDateString();
const dayName = (d: string) => (sameDay(d, new Date().toISOString()) ? 'Today' : sameDay(d, new Date(Date.now() - 86_400_000).toISOString()) ? 'Yesterday' : day.format(new Date(d)));

/** What one can do with one's own message, behind the three dots. The server checks whose it is. */
function MessageMenu({ onEdit, onDelete }: { onEdit?: () => void; onDelete: () => void }) {
  const [open, setOpen] = useState(false);
  const ref = useDismiss(open, () => setOpen(false));
  const item = 'flex w-full items-center gap-2.5 px-4 py-2 text-left text-sm text-ink hover:bg-hover', pick = (f: () => void) => () => { setOpen(false); f(); };
  return (
    <div className="relative" ref={ref}>
      <button type="button" aria-label="Message options" title="Message options" aria-expanded={open} onClick={() => setOpen(!open)} className="grid size-7 place-items-center rounded-md hover:bg-hover hover:text-ink"><EllipsisVertical size={15} /></button>
      {/* Upwards: below the newest message there is no room. */}
      {open && <div className="menu absolute right-0 bottom-8 z-30 w-36 overflow-hidden py-1.5">
        {onEdit && <button type="button" className={item} onClick={pick(onEdit)}><Pencil size={15} />Edit</button>}
        <button type="button" className={cx(item, 'text-urgent-text')} onClick={pick(onDelete)}><Trash2 size={15} />Delete</button>
      </div>}
    </div>
  );
}

function EditMessage({ m, conversationId, onClose }: { m: ChatMessage; conversationId: string; onClose: () => void }) {
  const [body, setBody] = useState(m.body);
  const input = useRef<HTMLTextAreaElement>(null);
  const save = useAction(() => api.patch(`/messages/conversations/${conversationId}/messages/${m.id}`, { body }), { quiet: true, onDone: onClose });
  const ready = (!!body.trim() || m.files.length > 0) && !save.isPending;
  const submit = () => { if (!ready) return; if (body.trim() === m.body) onClose(); else save.mutate(); };
  useEffect(() => { const t = input.current; t?.focus(); t?.setSelectionRange(t.value.length, t.value.length); }, []);
  return (
    <form className="w-[min(420px,70vw)] max-w-full" onSubmit={(e) => { e.preventDefault(); submit(); }}>
      <textarea ref={input} aria-label="Edit message" rows={2} maxLength={MESSAGE_MAX} value={body} onChange={(e) => setBody(e.target.value)} className="input max-h-48 [field-sizing:content]"
        onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); onClose(); } if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && enterSends()) { e.preventDefault(); submit(); } }} />
      {save.error && <p role="alert" className="mt-1.5 text-sm text-urgent-text">{save.error.fields.body ?? save.error.message}</p>}
      <div className="mt-2 flex justify-end gap-2"><Button kind="ghost" sm onClick={onClose}>Cancel</Button><Button kind="primary" sm type="submit" busy={save.isPending} disabled={!ready}>Save</Button></div>
    </form>
  );
}

function Bubble({ m, prev, c, target, onReply, onReaders }: { m: ChatMessage; prev?: ChatMessage; c: Conversation; target: boolean; onReply?: () => void; onReaders: () => void }) {
  const ref = useRef<HTMLLIElement>(null);
  useLayoutEffect(() => { if (target) ref.current?.scrollIntoView({ block: 'center' }); }, [target]);
  const confirm = useConfirm(), [editing, setEditing] = useState(false);
  const del = useAction(() => api.del(`/messages/conversations/${c.id}/messages/${m.id}`), { done: 'Message deleted' });
  const askDelete = async () => { if (await confirm({ title: 'Delete this message?', body: `Everyone in this conversation will see “${DELETED}” instead${m.files.length ? ', and its files can no longer be opened' : ''}. You cannot undo this.`, confirm: 'Delete', danger: true })) del.mutate(); };
  const edits = editing && !m.deleted; // it may be deleted in another window meanwhile
  const newDay = !prev || !sameDay(prev.createdAt, m.createdAt), run = !newDay && prev?.sender.id === m.sender.id;
  return (
    <li ref={ref}>
      {newDay && <p className="my-4 text-center text-sm text-muted">{dayName(m.createdAt)}</p>}
      <div className={cx('flex flex-col', run ? 'mt-1.5' : 'mt-4', m.mine ? 'items-end' : 'items-start')}>
        {!m.mine && !run && c.kind !== 'DIRECT' && <p className="mb-1 text-sm font-medium">{m.sender.name}</p>}
        {m.mine && <span className="sr-only">You wrote:</span>}
        <div className={cx('max-w-[min(68ch,88%)] min-w-0 rounded-lg border px-3 py-2', m.mine ? 'border-transparent bg-accent-soft' : 'border-line bg-surface', target && 'ring-2 ring-primary')}>
          {m.deleted && <p className="text-muted italic"><Ban size={14} aria-hidden className="mr-1.5 inline align-[-2px]" />{DELETED}</p>}
          {m.replyTo && <p className="mb-1.5 border-l-2 border-line-strong pl-2 text-sm text-muted"><span className="font-medium">{m.replyTo.sender}</span><span className="line-clamp-2 break-words">{brief(m.replyTo)}</span></p>}
          {edits ? <EditMessage m={m} conversationId={c.id} onClose={() => setEditing(false)} /> : m.body && <p className="break-words whitespace-pre-wrap">{m.body}</p>}
          {m.files.length > 0 && <div className={cx('w-[min(420px,70vw)] max-w-full [&_ul]:grid-cols-1', m.body && 'mt-2')}><FileList files={m.files} href={fileUrl} /></div>}
        </div>
        <div className="mt-0.5 flex min-h-7 items-center gap-2 px-1 text-xs text-muted">
          <time dateTime={m.createdAt} title={fmtTime(m.createdAt)}>{clock.format(new Date(m.createdAt))}</time>
          {m.editedAt && <span title={`Edited ${fmtTime(m.editedAt)}`}>Edited</span>}
          {m.read && !m.deleted && (c.kind === 'DIRECT' ? <span>{m.read.by ? 'Read' : 'Sent'}</span> : m.read.of > 0 && <button className="hover:text-ink hover:underline" onClick={onReaders}>Read by {m.read.by} of {m.read.of}</button>)}
          {onReply && <button className="font-medium hover:text-ink hover:underline" onClick={onReply} aria-label={`Reply to ${m.mine ? 'your message' : m.sender.name}`}>Reply</button>}
          {/* A bulk message goes to everyone who got it, so changing its text takes the permission to send one. */}
          {m.mine && !m.deleted && !edits && <MessageMenu onEdit={c.kind !== 'ANNOUNCEMENT' || c.canPost ? () => setEditing(true) : undefined} onDelete={() => void askDelete()} />}
        </div>
      </div>
    </li>
  );
}

/** Touch keyboards have no Shift+Enter, so there Enter starts a new line and the button sends. */
const enterSends = () => window.matchMedia('(pointer: fine)').matches;

function Composer({ c, replyTo, onCancelReply, onSent }: { c: Conversation; replyTo: ChatMessage | null; onCancelReply: () => void; onSent: () => void }) {
  const [body, setText] = useState(drafts.get(c.id) ?? '');
  const [files, setFiles] = useState<File[]>([]);
  const id = useId(), input = useRef<HTMLTextAreaElement>(null);
  const clientId = useMemo(newId, [body, files, replyTo]); // another message once anything in it changes
  const setBody = (v: string) => { setText(v); if (v) drafts.set(c.id, v); else drafts.delete(c.id); };
  const send = useAction(() => api.post(`/messages/conversations/${c.id}/messages`, withFiles({ body, clientId, replyToId: replyTo?.id }, files)), { onDone: () => { setBody(''); setFiles([]); onSent(); input.current?.focus(); } });
  const ready = (!!body.trim() || files.length > 0) && !send.isPending;
  useEffect(() => { if (replyTo) input.current?.focus(); }, [replyTo]);
  useEffect(() => { if (enterSends()) input.current?.focus(); }, []);
  return (
    <form className="shrink-0 border-t border-line pt-3" onSubmit={(e) => { e.preventDefault(); if (ready) send.mutate(); }}>
      {replyTo && <div className="mb-2 flex items-start gap-2 border-l-2 border-primary pl-3 text-sm"><p className="min-w-0 flex-1 text-muted"><span className="font-medium text-ink">Replying to {replyTo.mine ? 'yourself' : replyTo.sender.name}</span><span className="line-clamp-1 break-words">{replyTo.body || filesText(replyTo.files.length)}</span></p><Button kind="ghost" sm icon={X} aria-label="Cancel reply" onClick={onCancelReply} /></div>}
      <label htmlFor={id} className="sr-only">Message</label>
      <textarea ref={input} id={id} rows={2} maxLength={MESSAGE_MAX} value={body} onChange={(e) => setBody(e.target.value)} className="input mb-2 max-h-48 [field-sizing:content]"
        placeholder={c.kind === 'DIRECT' ? `Write to ${c.title}` : c.kind === 'GROUP' ? `Write to ${c.title}` : 'Add to this bulk message'}
        onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && enterSends()) { e.preventDefault(); if (ready) send.mutate(); } }} />
      <FilePicker files={files} onChange={setFiles}><Button kind="primary" type="submit" className="ml-auto" icon={Send} busy={send.isPending} disabled={!ready}>Send</Button></FilePicker>
    </form>
  );
}

function CannotPost({ c, last }: { c: Conversation; /** The newest message in it. */ last?: ChatMessage }) {
  const me = useMe();
  // The answer carries which message it is to, as any reply does, so nothing is written into the box.
  const open = useOpenDirect((id) => { if (last) bulkReplies.set(id, last); });
  const from = c.createdBy;
  if (c.kind !== 'ANNOUNCEMENT') return <p className="shrink-0 border-t border-line py-4 text-muted">{c.title} no longer has an active account, so nothing can be sent. The conversation is kept.</p>;
  if (from.id === me.id) return <p className="shrink-0 border-t border-line py-4 text-muted">You no longer have the bulk messaging permission, so you cannot add to this.</p>;
  return <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-t border-line py-3"><p className="text-muted">Only {from.name} can write here.</p><Button icon={CornerUpLeft} busy={open.isPending} onClick={() => open.mutate(from.id)}>Reply to {from.name}</Button></div>;
}

const PersonLine = ({ p, children }: { p: Member; children?: ReactNode }) => (
  <li className="flex items-center gap-3 border-b border-line py-2"><Avatar name={p.name} /><span className="min-w-0 flex-1"><span className="block truncate font-medium">{p.name}</span><span className="block truncate text-sm text-muted">{p.role}{!p.isActive && ' · Account deactivated'}</span></span>{children}</li>
);

function Readers({ id, m, onClose }: { id: string; m: ChatMessage; onClose: () => void }) {
  const q = useGet<{ read: Member[]; unread: Member[] }>(`/messages/conversations/${id}/messages/${m.id}/readers`);
  return (
    <Dialog title="Who has read this" side onClose={onClose}>
      <div className="p-6"><Load q={q}>{(d) => ([['Read', d.read], ['Not read yet', d.unread]] as const).map(([label, l]) => <section key={label} className="mb-6"><h3 className="mb-1">{label} <span className="num font-normal text-muted">{l.length}</span></h3><ul>{l.map((p) => <PersonLine key={p.id} p={p} />)}</ul></section>)}</Load></div>
    </Dialog>
  );
}

// ---------- Choosing people ----------
const usePeople = () => useGet<Colleague[]>('/messages/people');
const matches = (p: Colleague, q: string) => `${p.name} ${p.role}`.toLowerCase().includes(q.trim().toLowerCase());

function NewDirect({ onClose }: { onClose: () => void }) {
  const people = usePeople();
  const [q, setQ] = useState('');
  const open = useOpenDirect(onClose);
  return (
    <Dialog title="New message" side onClose={onClose}>
      <div className="p-6">
        <input type="search" className="input mb-3" autoFocus placeholder="Search by name or role" aria-label="Search by name or role" value={q} onChange={(e) => setQ(e.target.value)} />
        <Load q={people}>{(all) => { const l = all.filter((p) => matches(p, q)); return !l.length ? <Empty icon={UsersIcon} title="No one found" /> : (
          <ul>{l.map((p) => <li key={p.id}><button className="flex w-full items-center gap-3 rounded-md border-b border-line px-2 py-2.5 text-left hover:bg-hover" disabled={open.isPending} onClick={() => open.mutate(p.id)}><Avatar name={p.name} size={32} /><span className="min-w-0"><span className="block truncate font-medium">{p.name}</span><span className="block truncate text-sm text-muted">{p.role}</span></span></button></li>)}</ul>
        ); }}</Load>
      </div>
    </Dialog>
  );
}

const IS: Record<Exclude<MessageAudience, 'SELECTED'>, (p: Colleague) => boolean> = { EVERYONE: () => true, DEVELOPERS: (p) => p.roleType === 'DEVELOPER', SALES: (p) => p.roleType === 'SALES' };

/** Several people: search, tick, or tick everyone shown. */
function PeoplePicker({ value, onChange, without = [], error }: { value: string[]; onChange: (ids: string[]) => void; without?: string[]; error?: string }) {
  const people = usePeople();
  const [q, setQ] = useState('');
  const [who, setWho] = useState<Exclude<MessageAudience, 'SELECTED'>>('EVERYONE');
  return (
    <fieldset>
      <legend className="mb-1.5 text-sm font-medium">People <span className="num font-normal text-muted">{value.length} chosen</span></legend>
      <div className="mb-2 grid gap-2 sm:grid-cols-2">
        <input type="search" className="input" placeholder="Search by name or role" aria-label="Search by name or role" value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') e.preventDefault(); }} />
        <select className="input" aria-label="Show" value={who} onChange={(e) => setWho(e.target.value as typeof who)}>{(['EVERYONE', 'DEVELOPERS', 'SALES'] as const).map((k) => <option key={k} value={k}>{MESSAGE_AUDIENCE_LABEL[k]}</option>)}</select>
      </div>
      <Load q={people} rows={4}>{(all) => {
        const l = all.filter((p) => IS[who](p) && matches(p, q) && !without.includes(p.id)), left = l.filter((p) => !value.includes(p.id));
        return !l.length ? <p className="py-4 text-muted">No one found.</p> : <>
          <button type="button" className="link mb-1 text-sm" onClick={() => onChange(left.length ? [...value, ...left.map((p) => p.id)] : value.filter((id) => !l.some((p) => p.id === id)))}>{left.length ? `Choose all ${l.length} shown` : 'Clear these'}</button>
          <ul className="max-h-64 overflow-y-auto border-y border-line">{l.map((p) => <li key={p.id}><label className="flex cursor-pointer items-center gap-3 px-2 py-2 hover:bg-hover"><input type="checkbox" className="size-4 shrink-0" checked={value.includes(p.id)} onChange={(e) => onChange(e.target.checked ? [...value, p.id] : value.filter((x) => x !== p.id))} /><span className="min-w-0 flex-1 truncate">{p.name}</span><Tag>{p.role}</Tag></label></li>)}</ul>
        </>;
      }}</Load>
      {error && <p role="alert" className="mt-1.5 text-sm text-urgent-text">{error}</p>}
    </fieldset>
  );
}

// ---------- Groups and bulk messages (messages.bulk) ----------
const Problem = ({ e, shown }: { e: ApiError | null; shown: string[] }) => (e && !shown.some((k) => e.fields[k]) ? <p role="alert" className="font-medium text-urgent-text">{e.message}</p> : null);

function NewGroup({ onClose }: { onClose: () => void }) {
  const go = useNavigate();
  const [name, setName] = useState('');
  const [userIds, setUserIds] = useState<string[]>([]);
  const clientId = useMemo(newId, [name, userIds]);
  const save = useAction(() => api.post<{ id: string }>('/messages/groups', { name, userIds, clientId }), { quiet: true, done: 'Group created', onDone: ({ id }) => { onClose(); void go(`/messages/${id}`); } });
  return (
    <FormDialog title="New group" side onClose={onClose} onSubmit={() => save.mutate()} submit="Create group" busy={save.isPending} disabled={!name.trim() || !userIds.length}>
      <Problem e={save.error} shown={['name', 'userIds']} />
      <Field label="Group name" required error={save.error?.fields.name} hint="Everyone in the group sees each other and can write.">{(p) => <input {...p} className="input" maxLength={80} autoFocus value={name} onChange={(e) => setName(e.target.value)} />}</Field>
      <PeoplePicker value={userIds} onChange={setUserIds} error={save.error?.fields.userIds} />
    </FormDialog>
  );
}

function BulkMessage({ onClose }: { onClose: () => void }) {
  const go = useNavigate();
  const people = usePeople().data;
  const [v, set] = useState({ title: '', body: '', audience: 'EVERYONE' as MessageAudience });
  const [userIds, setUserIds] = useState<string[]>([]);
  const [files, setFiles] = useState<File[]>([]);
  const clientId = useMemo(newId, [v, userIds, files]);
  const count = (a: MessageAudience) => (a === 'SELECTED' ? userIds.length : people?.filter(IS[a]).length ?? 0);
  const n = count(v.audience);
  const send = useAction(() => api.post<{ id: string }>('/messages/announcements', withFiles({ ...v, clientId, userIds: v.audience === 'SELECTED' ? userIds.join(',') : undefined }, files)), { quiet: true, done: 'Message sent', onDone: ({ id }) => { onClose(); void go(`/messages/${id}`); } });
  const e = send.error?.fields ?? {};
  return (
    <FormDialog title="Bulk message" side onClose={onClose} onSubmit={() => send.mutate()} submit={n ? `Send to ${n} ${n === 1 ? 'person' : 'people'}` : 'Send'} busy={send.isPending} disabled={!v.title.trim() || !(v.body.trim() || files.length) || !n}>
      <Problem e={send.error} shown={['title', 'body', 'audience', 'userIds']} />
      <fieldset>
        <legend className="mb-1.5 text-sm font-medium">Send to</legend>
        <div className="grid gap-x-4 sm:grid-cols-2">{MESSAGE_AUDIENCES.map((a) => <label key={a} className="flex cursor-pointer items-center gap-2.5 py-1.5"><input type="radio" name="audience" className="size-4 accent-primary" checked={v.audience === a} onChange={() => set({ ...v, audience: a })} />{MESSAGE_AUDIENCE_LABEL[a]}{a !== 'SELECTED' && people && <span className="num text-sm text-muted">{count(a)}</span>}</label>)}</div>
        <p className="mt-1 text-sm text-muted">Each person gets it once. Only you can write in it; they answer you in a direct message.</p>
        {e.audience && <p role="alert" className="mt-1.5 text-sm text-urgent-text">{e.audience}</p>}
      </fieldset>
      {v.audience === 'SELECTED' && <PeoplePicker value={userIds} onChange={setUserIds} error={e.userIds} />}
      <Field label="Title" required error={e.title}>{(p) => <input {...p} className="input" maxLength={120} value={v.title} onChange={(x) => set({ ...v, title: x.target.value })} />}</Field>
      <Field label="Message" required error={e.body}>{(p) => <textarea {...p} className="input" rows={6} maxLength={MESSAGE_MAX} value={v.body} onChange={(x) => set({ ...v, body: x.target.value })} />}</Field>
      <FilePicker files={files} onChange={setFiles} />
    </FormDialog>
  );
}

function GroupPanel({ c, onClose }: { c: Conversation; onClose: () => void }) {
  const me = useMe();
  const confirm = useConfirm();
  const [mode, setMode] = useState<'name' | 'add' | null>(null);
  const remove = useAction((userId: string) => api.del(`/messages/groups/${c.id}/members/${userId}`), { done: 'Removed from the group' });
  const ask = async (m: Member) => { if (await confirm({ title: `Remove ${m.name}?`, body: 'They can no longer open this group or its files. What they wrote stays.', confirm: 'Remove', danger: true })) remove.mutate(m.id); };
  return (
    <Dialog title={c.title} side onClose={onClose}>
      <div className="p-6">
        {c.canManage && <div className="mb-4 flex flex-wrap gap-2"><Button sm icon={UserPlus} onClick={() => setMode('add')}>Add people</Button><Button sm icon={Pencil} onClick={() => setMode('name')}>Rename</Button></div>}
        <h3 className="mb-1">Members <span className="num font-normal text-muted">{c.members?.length}</span></h3>
        <ul>{c.members?.map((m) => <PersonLine key={m.id} p={m}>{c.canManage && m.id !== me.id && <Button kind="ghost" sm icon={Trash2} aria-label={`Remove ${m.name}`} title="Remove from the group" onClick={() => void ask(m)} />}</PersonLine>)}</ul>
      </div>
      {mode === 'name' && <RenameGroup c={c} onClose={() => setMode(null)} />}
      {mode === 'add' && <AddMembers c={c} onClose={() => setMode(null)} />}
    </Dialog>
  );
}
function RenameGroup({ c, onClose }: { c: Conversation; onClose: () => void }) {
  const [name, setName] = useState(c.title);
  const save = useAction(() => api.patch(`/messages/groups/${c.id}`, { name }), { quiet: true, done: 'Group renamed', onDone: onClose });
  return <FormDialog title="Rename group" onClose={onClose} onSubmit={() => save.mutate()} submit="Save" busy={save.isPending} disabled={!name.trim()}><Field label="Group name" required error={save.error?.fields.name ?? save.error?.message}>{(p) => <input {...p} className="input" maxLength={80} autoFocus value={name} onChange={(e) => setName(e.target.value)} />}</Field></FormDialog>;
}
function AddMembers({ c, onClose }: { c: Conversation; onClose: () => void }) {
  const [userIds, setUserIds] = useState<string[]>([]);
  const save = useAction(() => api.post(`/messages/groups/${c.id}/members`, { userIds }), { quiet: true, done: 'Added to the group', onDone: onClose });
  return (
    <FormDialog title="Add people" side onClose={onClose} onSubmit={() => save.mutate()} submit={userIds.length ? `Add ${userIds.length}` : 'Add'} busy={save.isPending} disabled={!userIds.length}>
      <Problem e={save.error} shown={['userIds']} />
      <p className="text-muted">They will be able to read everything already written in this group.</p>
      <PeoplePicker value={userIds} onChange={setUserIds} without={c.members?.map((m) => m.id)} error={save.error?.fields.userIds} />
    </FormDialog>
  );
}
