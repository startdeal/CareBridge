// Reaching a lead by phone or WhatsApp, and recording how a call went.
import { useEffect, useState } from 'react';
import { Copy, MessageCircle, Phone } from 'lucide-react';
import { CALL_OUTCOME_LABEL, CALL_OUTCOMES, type CallOutcome } from '@sscc/shared';
import { api, useAction, type LeadRow } from './api.ts';
import { endCall, startCall, watchCalls, type PendingCall } from './calls.ts';
import { phoneNumber } from './phone.ts';
import { useCan, useMe } from './session.tsx';
import { cx, Field, FormDialog, toast } from './ui.tsx';

type Reachable = Pick<LeadRow, 'number' | 'phone' | 'contactName' | 'businessName'>;

/** Notes the call, so that its outcome is asked for afterwards. Only for people who may record it. */
function useCallNote(l: Reachable) {
  const me = useMe(), can = useCan();
  return () => { if (can('leads.edit')) startCall({ user: me.id, lead: l.number, name: [l.contactName, l.businessName].filter(Boolean).join(', ') }); };
}

export function PhoneLink({ l }: { l: Reachable }) {
  return <a className="hover:underline" href={`tel:${phoneNumber(l.phone).dial}`} onClick={useCallNote(l)}>{l.phone}</a>;
}

/** Call, WhatsApp and Copy number, as icons or with their names (`short` fits the list on a phone). Nothing for a lead without a phone number. */
export function ContactButtons({ l, labels }: { l: Reachable; labels?: boolean | 'short' }) {
  const note = useCallNote(l);
  if (!l.phone) return null;
  const { dial, whatsapp } = phoneNumber(l.phone);
  const who = l.contactName || l.businessName;
  const cls = cx('btn btn-sm', !labels && 'btn-ghost btn-icon');
  const copy = () => void (navigator.clipboard ? navigator.clipboard.writeText(dial) : Promise.reject(new Error('Not available')))
    .then(() => toast.success(`Copied ${dial}`), () => toast.error(`Could not copy. The number is ${dial}`));
  const noWhatsApp = 'WhatsApp needs the full number with its country code';
  return (
    <div role="group" aria-label={`Contact ${who}`} className={cx('flex', labels && 'flex-wrap gap-2')}>
      <a href={`tel:${dial}`} onClick={note} className={cls} aria-label={`Call ${who}`} title={`Call ${dial}`}><Phone size={16} aria-hidden />{labels && 'Call'}</a>
      {whatsapp
        ? <a href={`https://wa.me/${whatsapp}`} target="_blank" rel="noopener noreferrer" className={cls} aria-label={`WhatsApp ${who}`} title={`WhatsApp ${dial}`}><MessageCircle size={16} aria-hidden />{labels && 'WhatsApp'}</a>
        : <button type="button" disabled className={cls} aria-label={`WhatsApp ${who}. ${noWhatsApp}`} title={noWhatsApp}><MessageCircle size={16} aria-hidden />{labels && 'WhatsApp'}</button>}
      <button type="button" onClick={copy} className={cls} aria-label={`Copy the number of ${who}`} title={`Copy ${dial}`}><Copy size={16} aria-hidden />{labels && (labels === 'short' ? 'Copy' : 'Copy number')}</button>
    </div>
  );
}

/** Asks how the call went once the person is back from the dialer, on whichever page they are. */
export function CallOutcomePrompt() {
  const me = useMe();
  const [call, setCall] = useState<PendingCall | null>(null);
  useEffect(() => watchCalls(me.id, setCall), [me.id]);
  return call && <CallOutcomeForm key={call.id} call={call} onClose={() => { endCall(call.id); setCall(null); }} />;
}

function CallOutcomeForm({ call, onClose }: { call: PendingCall; onClose: () => void }) {
  const [outcome, setOutcome] = useState<CallOutcome | null>(null);
  const [body, setBody] = useState('');
  const save = useAction(() => api.post(`/leads/${call.lead}/interactions`, { kind: 'CALL', outcome, body, requestId: call.id }), { done: 'Call saved', quiet: true, onDone: onClose });
  return (
    <FormDialog title="How did the call go?" dismiss="I didn't call" submit="Save" onClose={onClose} onSubmit={() => { if (outcome) save.mutate(); }} busy={save.isPending} disabled={!outcome}>
      <p className="text-muted">{call.name}</p>
      <div role="radiogroup" aria-label="Call outcome" className="grid grid-cols-2 gap-2">{CALL_OUTCOMES.map((o) => (
        <button key={o} type="button" role="radio" aria-checked={outcome === o} onClick={() => setOutcome(o)} className={cx('btn', outcome === o && 'border-primary bg-hover')}>{CALL_OUTCOME_LABEL[o]}</button>
      ))}</div>
      {outcome && <Field label="Note (optional)">{(p) => <textarea {...p} className="input" rows={3} maxLength={5000} value={body} onChange={(e) => setBody(e.target.value)} placeholder="What was discussed, or what to do next" />}</Field>}
      {save.error && <p role="alert" className="font-medium text-urgent-text">{save.error.message}</p>}
    </FormDialog>
  );
}
